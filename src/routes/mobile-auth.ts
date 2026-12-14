import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { AppError } from '../lib/errors'
import { emailSchema, timezoneSchema } from '../lib/schemas'
import { ACCESS_TOKEN_TTL_SECONDS } from '../lib/tokens'
import { validate } from '../lib/validate'
import { authRateLimit } from '../middlewares/rate-limit'
import {
  authenticate,
  issueSession,
  revokeRefreshToken,
  rotateRefreshToken,
} from '../services/auth'
import { GoogleAuthError, signInWithGoogle, verifyGoogleIdToken } from '../services/google'

const loginBody = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
})

const refreshBody = z.object({
  refreshToken: z.string().min(1).max(200),
})

const googleBody = z.object({
  idToken: z.string().min(1).max(4096),
  timezone: timezoneSchema.optional(),
})

/**
 * Mobile authentication routes (`/v1/auth/mobile/*`).
 * Tái sử dụng toàn bộ business logic từ `services/auth.ts`, trả token qua JSON thay vì httpOnly cookie.
 */
export const mobileAuthRoutes = new Hono<AppEnv>()
  .post('/login', authRateLimit, validate('json', loginBody), async (c) => {
    const { email, password } = c.req.valid('json')
    const db = c.var.db
    const user = await authenticate(db, email, password)
    const tokens = await issueSession(db, user.id, c.env.JWT_SECRET)
    return c.json({
      user,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenType: 'Bearer' as const,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    })
  })
  .post('/google', authRateLimit, validate('json', googleBody), async (c) => {
    const { idToken, timezone } = c.req.valid('json')
    let profile
    try {
      profile = await verifyGoogleIdToken(c.env, idToken)
    } catch (err) {
      if (err instanceof GoogleAuthError) {
        if (err.code === 'google_email_unverified') {
          throw new AppError(403, 'google_email_unverified', err.message)
        }
        throw new AppError(401, 'invalid_google_token', err.message)
      }
      throw err
    }

    const user = await signInWithGoogle(c.var.db, profile, timezone)
    const tokens = await issueSession(c.var.db, user.id, c.env.JWT_SECRET)
    return c.json({
      user,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenType: 'Bearer' as const,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    })
  })
  .post('/refresh', validate('json', refreshBody), async (c) => {
    const { refreshToken } = c.req.valid('json')
    const result = await rotateRefreshToken(c.var.db, refreshToken, c.env.JWT_SECRET)
    // Token vừa được một request song song rotate (trong 10 giây grace). Khác web, mobile không có
    // cookie để nhận token mới từ request kia, nên không trả 401 (app sẽ tưởng hết phiên mà đăng xuất):
    // app giữ phiên, chờ request refresh đang chạy rồi dùng token nó nhận được.
    if (result.status === 'grace') {
      throw new AppError(
        409,
        'refresh_in_progress',
        'This refresh token was just rotated by another request',
      )
    }
    if (result.status === 'invalid') {
      throw new AppError(401, 'invalid_refresh_token', 'Session expired, please log in again')
    }
    return c.json({
      accessToken: result.tokens.accessToken,
      refreshToken: result.tokens.refreshToken,
      tokenType: 'Bearer' as const,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    })
  })
  .post('/logout', validate('json', refreshBody), async (c) => {
    const { refreshToken } = c.req.valid('json')
    await revokeRefreshToken(c.var.db, refreshToken)
    return c.body(null, 204)
  })
