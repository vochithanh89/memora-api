import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../env'
import { getAccessToken } from '../lib/cookies'
import { AppError } from '../lib/errors'
import { verifyAccessToken } from '../lib/tokens'

export const unauthorized = () => new AppError(401, 'unauthorized', 'Authentication required')

/** Đọc access token từ cookie, gán `c.var.userId`. Thiếu / hết hạn / sai chữ ký → 401. */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const token = getAccessToken(c)
  const userId = token ? await verifyAccessToken(token, c.env.JWT_SECRET) : null
  if (!userId) throw unauthorized()
  c.set('userId', userId)
  await next()
})
