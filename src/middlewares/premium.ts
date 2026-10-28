import { createMiddleware } from 'hono/factory'
import type { AppEnv } from '../env'
import { assertPremiumAccess } from '../services/premium'

/**
 * Tính năng Premium (F16): dùng sau `requireAuth`. Hết dùng thử và chưa mua → 402 `premium_required`.
 * Admin (F18) luôn được dùng (vd AI điền thẻ khi soạn thư viện) và không bị tính giờ dùng thử.
 */
export const requirePremium = createMiddleware<AppEnv>(async (c, next) => {
  if (c.var.userRole !== 'admin') await assertPremiumAccess(c.var.db, c.var.userId)
  await next()
})
