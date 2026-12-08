import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { AppError } from '../lib/errors'
import { emailSchema } from '../lib/schemas'
import { ACCESS_TOKEN_TTL_SECONDS } from '../lib/tokens'
import { validate } from '../lib/validate'
import { authRateLimit } from '../middlewares/rate-limit'
import { authenticate, issueSession, revokeRefreshToken, rotateRefreshToken } from '../services/auth'

const loginBody = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
})

const refreshBody = z.object({
  refreshToken: z.string().min(1).max(200),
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
  .post('/refresh', validate('json', refreshBody), async (c) => {
    const { refreshToken } = c.req.valid('json')
    const result = await rotateRefreshToken(c.var.db, refreshToken, c.env.JWT_SECRET)
    if (result.status !== 'rotated') {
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
