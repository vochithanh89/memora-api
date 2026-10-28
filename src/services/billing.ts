import { and, desc, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { payments, users } from '../db/schema'
import { AppError, notFound } from '../lib/errors'
import { buildPaymentUrl, verifySignature, type VnpayConfig, type VnpayParams } from '../lib/vnpay'
import {
  FREE_DECK_LIMIT,
  getAccess,
  PREMIUM_DAYS_PER_MONTH,
  PREMIUM_PRICE_VND,
  TRIAL_SECONDS,
} from './premium'

// Thanh toán gói Premium qua VNPay (F16). Một đơn = 1 tháng (30 ngày) Premium, 99.000đ.
// Đơn được xác nhận bởi IPN (VNPay gọi server → server) và cả return URL (trình duyệt quay về):
// cả hai cùng đi qua confirmVnpayPayment(), cập nhật có điều kiện `status = 'pending'` nên
// chỉ cộng Premium đúng một lần. Khi dev, VNPay không gọi được IPN về localhost → nhờ return URL.

export function vnpayConfig(env: Env): VnpayConfig | null {
  if (!env.VNPAY_TMN_CODE || !env.VNPAY_HASH_SECRET || !env.VNPAY_PAYMENT_URL) return null
  return {
    tmnCode: env.VNPAY_TMN_CODE,
    hashSecret: env.VNPAY_HASH_SECRET,
    paymentUrl: env.VNPAY_PAYMENT_URL,
  }
}

const paymentUnavailable = () =>
  new AppError(503, 'payment_unavailable', 'Online payment is not configured')

const paymentColumns = {
  id: payments.id,
  txnRef: payments.txnRef,
  amount: payments.amount,
  months: payments.months,
  status: payments.status,
  responseCode: payments.responseCode,
  bankCode: payments.bankCode,
  createdAt: payments.createdAt,
  paidAt: payments.paidAt,
}

export async function getPlan(db: Db, env: Env, userId: string) {
  const config = vnpayConfig(env)
  const [access, history] = await Promise.all([
    getAccess(db, userId),
    db
      .select(paymentColumns)
      .from(payments)
      .where(and(eq(payments.userId, userId), sql`${payments.status} <> 'pending'`))
      .orderBy(desc(payments.createdAt))
      .limit(10),
  ])
  return {
    ...access,
    price: PREMIUM_PRICE_VND,
    currency: 'VND',
    days: PREMIUM_DAYS_PER_MONTH,
    trialSeconds: TRIAL_SECONDS,
    freeDeckLimit: FREE_DECK_LIMIT,
    // false: chưa cấu hình VNPay → frontend khóa nút thanh toán
    paymentEnabled: config !== null,
    sandbox: config?.paymentUrl.includes('sandbox') ?? false,
    payments: history,
  }
}

/** Mã đơn gửi sang VNPay: chữ và số, duy nhất */
const newTxnRef = () => `MEM${Date.now()}${crypto.randomUUID().replace(/-/g, '').slice(0, 6)}`

export async function createCheckout(
  db: Db,
  env: Env,
  userId: string,
  opts: { ipAddr: string },
): Promise<{ paymentUrl: string; txnRef: string }> {
  const config = vnpayConfig(env)
  if (!config) throw paymentUnavailable()

  const txnRef = newTxnRef()
  await db.insert(payments).values({ userId, txnRef, amount: PREMIUM_PRICE_VND, months: 1 })
  const paymentUrl = await buildPaymentUrl(config, {
    txnRef,
    amount: PREMIUM_PRICE_VND,
    orderInfo: `Thanh toan Memora Premium 1 thang ${txnRef}`,
    returnUrl: `${env.APP_URL}/billing/return`,
    ipAddr: opts.ipAddr,
  })
  return { paymentUrl, txnRef }
}

/** Mã phản hồi IPN theo tài liệu VNPay */
export type IpnResult = { RspCode: '00' | '01' | '02' | '04' | '97' | '99'; Message: string }

type ConfirmResult = {
  ipn: IpnResult
  payment: { id: string; userId: string; status: string } | null
}

/**
 * Xác nhận kết quả thanh toán VNPay gửi về. Kiểm tra theo thứ tự VNPay hướng dẫn: chữ ký → đơn
 * tồn tại → số tiền → đơn chưa xác nhận. Thành công thì cộng Premium cho user trong cùng transaction.
 */
export async function confirmVnpayPayment(
  db: Db,
  env: Env,
  params: VnpayParams,
): Promise<ConfirmResult> {
  const config = vnpayConfig(env)
  if (!config) return { ipn: { RspCode: '99', Message: 'Not configured' }, payment: null }
  if (!(await verifySignature(config.hashSecret, params))) {
    return { ipn: { RspCode: '97', Message: 'Invalid signature' }, payment: null }
  }

  const [payment] = await db
    .select({
      id: payments.id,
      userId: payments.userId,
      status: payments.status,
      amount: payments.amount,
      months: payments.months,
    })
    .from(payments)
    .where(eq(payments.txnRef, params.vnp_TxnRef ?? ''))
  if (!payment) return { ipn: { RspCode: '01', Message: 'Order not found' }, payment: null }
  if (Number(params.vnp_Amount) !== payment.amount * 100) {
    return { ipn: { RspCode: '04', Message: 'Invalid amount' }, payment }
  }
  if (payment.status !== 'pending') {
    return { ipn: { RspCode: '02', Message: 'Order already confirmed' }, payment }
  }

  const success = params.vnp_ResponseCode === '00' && params.vnp_TransactionStatus === '00'
  const status = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(payments)
      .set({
        status: success ? 'paid' : 'failed',
        responseCode: params.vnp_ResponseCode ?? null,
        transactionNo: params.vnp_TransactionNo ?? null,
        bankCode: params.vnp_BankCode ?? null,
        payDate: params.vnp_PayDate ?? null,
        paidAt: success ? new Date() : null,
      })
      // IPN và return URL có thể tới cùng lúc: chỉ một bên cập nhật được
      .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')))
      .returning({ status: payments.status })
    if (updated?.status === 'paid') {
      // Còn Premium thì cộng nối tiếp, hết rồi thì tính từ bây giờ
      await tx
        .update(users)
        .set({
          premiumUntil: sql`greatest(coalesce(${users.premiumUntil}, now()), now())
            + make_interval(days => ${PREMIUM_DAYS_PER_MONTH * payment.months})`,
        })
        .where(eq(users.id, payment.userId))
    }
    return updated?.status ?? null
  })
  if (!status) return { ipn: { RspCode: '02', Message: 'Order already confirmed' }, payment }
  return { ipn: { RspCode: '00', Message: 'Confirm Success' }, payment: { ...payment, status } }
}

/**
 * Trình duyệt quay về từ VNPay (`/billing/return` của frontend gọi tới đây): xác nhận đơn nếu IPN
 * chưa tới, rồi trả trạng thái đơn của chính user.
 */
export async function handleVnpayReturn(db: Db, env: Env, userId: string, params: VnpayParams) {
  const { ipn, payment } = await confirmVnpayPayment(db, env, params)
  if (!payment || payment.userId !== userId || ipn.RspCode === '97') throw notFound('Payment')
  const [row] = await db.select(paymentColumns).from(payments).where(eq(payments.id, payment.id))
  return { payment: row!, access: await getAccess(db, userId) }
}
