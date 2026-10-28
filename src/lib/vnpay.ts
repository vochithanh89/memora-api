// Cổng thanh toán VNPay (API v2.1.0): tạo URL thanh toán và kiểm tra chữ ký của dữ liệu VNPay
// gửi về (IPN / return URL). Chữ ký = HMAC-SHA512(hash secret, chuỗi query đã sắp xếp theo key).
// Tài liệu: https://sandbox.vnpayment.vn/apis/docs/thanh-toan-pay/pay.html

export type VnpayConfig = {
  tmnCode: string
  hashSecret: string
  /** sandbox: https://sandbox.vnpayment.vn/paymentv2/vpcpay.html */
  paymentUrl: string
}

export type VnpayParams = Record<string, string>

/**
 * Chuỗi dữ liệu để ký: các tham số `vnp_*` (trừ chữ ký) sắp xếp theo key, key và value được
 * encode như `urlencode` của PHP (khoảng trắng → `+`), giống code mẫu của VNPay.
 */
export function signData(params: VnpayParams): string {
  const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, '+')
  return Object.keys(params)
    .filter((key) => key.startsWith('vnp_') && !key.startsWith('vnp_SecureHash'))
    .filter((key) => params[key] !== undefined && params[key] !== '')
    .sort()
    .map((key) => `${encode(key)}=${encode(params[key]!)}`)
    .join('&')
}

export async function hmacSha512(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** `yyyyMMddHHmmss` theo giờ Việt Nam (GMT+7), định dạng VNPay yêu cầu */
export function vnpayDate(date: Date): string {
  const local = new Date(date.getTime() + 7 * 60 * 60 * 1000)
  return local.toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

export type PaymentRequest = {
  txnRef: string
  /** VND */
  amount: number
  /** Không dấu, không ký tự đặc biệt (VNPay yêu cầu) */
  orderInfo: string
  returnUrl: string
  ipAddr: string
  now?: Date
}

/** URL chuyển người dùng sang trang thanh toán của VNPay (hết hạn sau 15 phút). */
export async function buildPaymentUrl(config: VnpayConfig, req: PaymentRequest): Promise<string> {
  const now = req.now ?? new Date()
  const params: VnpayParams = {
    vnp_Version: '2.1.0',
    vnp_Command: 'pay',
    vnp_TmnCode: config.tmnCode,
    // VNPay nhận số tiền × 100 (không có phần thập phân)
    vnp_Amount: String(req.amount * 100),
    vnp_CurrCode: 'VND',
    vnp_TxnRef: req.txnRef,
    vnp_OrderInfo: req.orderInfo,
    vnp_OrderType: 'other',
    vnp_Locale: 'vn',
    vnp_ReturnUrl: req.returnUrl,
    vnp_IpAddr: req.ipAddr,
    vnp_CreateDate: vnpayDate(now),
    vnp_ExpireDate: vnpayDate(new Date(now.getTime() + 15 * 60 * 1000)),
  }
  const data = signData(params)
  return `${config.paymentUrl}?${data}&vnp_SecureHash=${await hmacSha512(config.hashSecret, data)}`
}

/** Chữ ký `vnp_SecureHash` trong dữ liệu VNPay gửi về có hợp lệ không */
export async function verifySignature(hashSecret: string, params: VnpayParams): Promise<boolean> {
  const received = params.vnp_SecureHash?.toLowerCase()
  if (!received) return false
  const expected = await hmacSha512(hashSecret, signData(params))
  // So sánh không dừng sớm (tránh lộ thông tin qua thời gian phản hồi)
  if (received.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= received.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}
