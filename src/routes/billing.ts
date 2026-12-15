import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import {
  confirmVnpayPayment,
  createCheckout,
  getPaymentStatus,
  getPlan,
  handleVnpayReturn,
} from '../services/billing'

/** Tham số query giữ nguyên như VNPay gửi (URLSearchParams giải mã `+` thành khoảng trắng). */
const queryParams = (url: string) => Object.fromEntries(new URL(url).searchParams)

/** Deep link của app di động (scheme cố định lúc build app). */
const MOBILE_BILLING_DEEP_LINK = 'memora://billing/return'

const checkoutBodySchema = z.object({
  platform: z.enum(['web', 'mobile']).default('web'),
})

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function buildMobileRedirectTarget(rawUrl: string): string {
  const incoming = new URL(rawUrl).searchParams
  const forwarded = new URLSearchParams()
  for (const [key, value] of incoming.entries()) {
    if (key.startsWith('vnp_')) {
      forwarded.append(key, value)
    }
  }
  const query = forwarded.toString()
  return query.length > 0 ? `${MOBILE_BILLING_DEEP_LINK}?${query}` : MOBILE_BILLING_DEEP_LINK
}

const authed = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/plan', async (c) => c.json(await getPlan(c.var.db, c.env, c.var.userId)))
  // Web gọi không có body (validator coi là `{}`) → platform 'web'.
  .post('/checkout', validate('json', checkoutBodySchema), async (c) => {
    const { platform } = c.req.valid('json')
    const ipAddr = c.req.header('cf-connecting-ip') ?? '127.0.0.1'
    return c.json(await createCheckout(c.var.db, c.env, c.var.userId, { ipAddr, platform }), 201)
  })
  .get('/payments/:txnRef', async (c) => {
    return c.json(await getPaymentStatus(c.var.db, c.var.userId, c.req.param('txnRef')))
  })
  .get('/vnpay/return', async (c) => {
    return c.json(await handleVnpayReturn(c.var.db, c.env, c.var.userId, queryParams(c.req.url)))
  })

export const billingRoutes = new Hono<AppEnv>()
  // VNPay gọi server → server (khai báo URL này trong trang quản trị merchant). Không cần đăng
  // nhập; luôn trả 200 với `{ RspCode, Message }` theo đặc tả IPN.
  .get('/vnpay/ipn', async (c) => {
    try {
      const { ipn } = await confirmVnpayPayment(c.var.db, c.env, queryParams(c.req.url))
      return c.json(ipn)
    } catch (err) {
      console.error('VNPay IPN failed', err)
      return c.json({ RspCode: '99', Message: 'Unknown error' })
    }
  })
  .get('/vnpay/mobile-redirect', (c) => {
    const targetUrl = buildMobileRedirectTarget(c.req.url)
    const safeHref = escapeHtml(targetUrl)
    const html = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Quay lại MEMORA</title>
</head>
<body style="font-family: system-ui, sans-serif; padding: 24px; text-align: center;">
  <h2>Đang quay lại ứng dụng MEMORA...</h2>
  <p>Nếu ứng dụng không tự động mở, hãy nhấn nút bên dưới hoặc mở lại MEMORA để kiểm tra trạng thái giao dịch.</p>
  <p><a href="${safeHref}" style="display:inline-block;padding:12px 20px;background:#2563EB;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Mở MEMORA</a></p>
</body>
</html>`
    return c.html(html, 302, { Location: targetUrl })
  })
  .route('/', authed)
