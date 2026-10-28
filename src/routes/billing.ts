import { Hono } from 'hono'
import type { AppEnv } from '../env'
import { requireAuth } from '../middlewares/auth'
import {
  confirmVnpayPayment,
  createCheckout,
  getPlan,
  handleVnpayReturn,
} from '../services/billing'

/** Tham số query giữ nguyên như VNPay gửi (URLSearchParams giải mã `+` thành khoảng trắng). */
const queryParams = (url: string) => Object.fromEntries(new URL(url).searchParams)

const authed = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/plan', async (c) => c.json(await getPlan(c.var.db, c.env, c.var.userId)))
  .post('/checkout', async (c) => {
    const ipAddr = c.req.header('cf-connecting-ip') ?? '127.0.0.1'
    return c.json(await createCheckout(c.var.db, c.env, c.var.userId, { ipAddr }), 201)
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
  .route('/', authed)
