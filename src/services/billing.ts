import { and, desc, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import type { WorkerEnv } from '../env'
import { payments, users } from '../db/schema'
import { AppError, notFound } from '../lib/errors'
import { buildPaymentUrl, verifySignature, type VnpayConfig, type VnpayParams } from '../lib/vnpay'
import { getAccess } from './premium'
import { getSettings } from './settings'

// Thanh toán gói Premium qua VNPay (F16). Giá và số ngày mỗi đơn là cấu hình runtime (F18, mặc
// định 99.000đ / 30 ngày); cả hai được chốt vào đơn lúc tạo, đổi cấu hình không ảnh hưởng đơn cũ.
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
  days: payments.days,
  status: payments.status,
  responseCode: payments.responseCode,
  bankCode: payments.bankCode,
  createdAt: payments.createdAt,
  paidAt: payments.paidAt,
}

export async function getPlan(db: Db, env: Env, userId: string) {
  const config = vnpayConfig(env)
  const [access, history, settings] = await Promise.all([
    getAccess(db, userId),
    db
      .select(paymentColumns)
      .from(payments)
      .where(and(eq(payments.userId, userId), sql`${payments.status} <> 'pending'`))
      .orderBy(desc(payments.createdAt))
      .limit(10),
    getSettings(db),
  ])
  return {
    ...access,
    price: settings.premiumPriceVnd,
    currency: 'VND',
    days: settings.premiumDays,
    trialSeconds: settings.trialMinutes * 60,
    freeDeckLimit: settings.freeDeckLimit,
    // false: chưa cấu hình VNPay → frontend khóa nút thanh toán
    paymentEnabled: config !== null,
    sandbox: config?.paymentUrl.includes('sandbox') ?? false,
    payments: history,
  }
}

/** Mã đơn gửi sang VNPay: chữ và số, duy nhất */
const newTxnRef = () => `MEM${Date.now()}${crypto.randomUUID().replace(/-/g, '').slice(0, 6)}`

export type BillingPlatform = 'web' | 'mobile'

export function resolveBillingReturnUrl(env: WorkerEnv, platform: BillingPlatform = 'web'): string {
  if (platform === 'mobile') {
    const raw = env.MOBILE_BILLING_RETURN_URL?.trim()
    if (raw) {
      try {
        const parsed = new URL(raw)
        if (parsed.protocol === 'https:' && parsed.hostname.length > 0) {
          return parsed.toString()
        }
      } catch {
        // Fall through to throw configuration error below
      }
    }
    throw new AppError(
      500,
      'mobile_billing_return_unavailable',
      'MOBILE_BILLING_RETURN_URL must be configured as an absolute HTTPS URL',
    )
  }

  const webBase = (env.WEB_APP_URL?.trim() || env.APP_URL).replace(/\/+$/, '')
  return `${webBase}/billing/return`
}

export async function createCheckout(
  db: Db,
  env: WorkerEnv,
  userId: string,
  opts: { ipAddr: string; platform?: BillingPlatform },
): Promise<{ paymentUrl: string; txnRef: string }> {
  const config = vnpayConfig(env)
  if (!config) throw paymentUnavailable()

  const returnUrl = resolveBillingReturnUrl(env, opts.platform ?? 'web')
  const { premiumPriceVnd: amount, premiumDays: days } = await getSettings(db)
  const txnRef = newTxnRef()
  await db.insert(payments).values({ userId, txnRef, amount, days, months: 1 })
  const paymentUrl = await buildPaymentUrl(config, {
    txnRef,
    amount,
    orderInfo: `Thanh toan Memora Premium ${days} ngay ${txnRef}`,
    returnUrl,
    ipAddr: opts.ipAddr,
  })
  return { paymentUrl, txnRef }
}

export async function getPaymentStatus(db: Db, userId: string, txnRef: string) {
  const [row] = await db
    .select(paymentColumns)
    .from(payments)
    .where(and(eq(payments.txnRef, txnRef), eq(payments.userId, userId)))
  if (!row) throw notFound('Payment')
  return { payment: row, access: await getAccess(db, userId) }
}

/** Mã phản hồi IPN theo tài liệu VNPay */
export type IpnResult = { RspCode: '00' | '01' | '02' | '04' | '97' | '99'; Message: string }

type ConfirmResult = {
  ipn: IpnResult
  // userId null: user đã bị admin xóa (giao dịch vẫn được giữ)
  payment: { id: string; userId: string | null; status: string } | null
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
      days: payments.days,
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
    if (updated?.status === 'paid' && payment.userId) {
      // Còn Premium thì cộng nối tiếp, hết rồi thì tính từ bây giờ
      await tx
        .update(users)
        .set({
          premiumUntil: sql`greatest(coalesce(${users.premiumUntil}, now()), now())
            + make_interval(days => ${payment.days})`,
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
