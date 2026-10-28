import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../env'
import { assertPremiumAccess } from '../services/premium'

/** Tính năng Premium (F16): dùng sau `requireAuth`. Hết dùng thử và chưa mua → 402 `premium_required`. */
export const requirePremium = createMiddleware<AppEnv>(async (c, next) => {
  await assertPremiumAccess(c.var.db, c.var.userId)
  await next()
})
