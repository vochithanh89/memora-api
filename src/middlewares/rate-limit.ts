import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../env'
import { AppError } from '../lib/errors'

type LimiterBinding = {
  [K in keyof Env]: Env[K] extends RateLimit ? K : never
}[keyof Env]

/** Giới hạn theo IP client, cấu hình trong `ratelimits` của wrangler.jsonc. */
const rateLimitBy = (binding: LimiterBinding) =>
  createMiddleware<AppEnv>(async (c, next) => {
    // Qua Service Binding, frontend chuyển nguyên header CF-Connecting-IP của trình duyệt.
    const key = c.req.header('cf-connecting-ip') ?? 'unknown'
    const { success } = await c.env[binding].limit({ key })
    if (!success) {
      throw new AppError(429, 'rate_limited', 'Too many attempts, please try again later')
    }
    await next()
  })

/** Đăng nhập / đăng ký */
export const authRateLimit = rateLimitBy('AUTH_RATE_LIMITER')
/** Các endpoint gửi email (gửi lại xác thực, quên mật khẩu) */
export const emailRateLimit = rateLimitBy('EMAIL_RATE_LIMITER')
