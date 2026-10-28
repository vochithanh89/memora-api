import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import { requirePremium } from '../middlewares/premium'
import { getForgettingCurve, getOverview, getTimeline } from '../services/stats'

// Khoảng thời gian của biểu đồ (F9): 7 / 30 / 90 ngày, mặc định 30
const rangeQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
})

export const statsRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/overview', async (c) => c.json(await getOverview(c.var.db, c.var.userId)))
  // Biểu đồ là tính năng Premium (F16); số liệu tổng quan thì miễn phí
  .get('/timeline', requirePremium, validate('query', rangeQuery), async (c) => {
    return c.json(await getTimeline(c.var.db, c.var.userId, c.req.valid('query').days))
  })
  .get('/forgetting-curve', requirePremium, validate('query', rangeQuery), async (c) => {
    return c.json(await getForgettingCurve(c.var.db, c.var.userId, c.req.valid('query').days))
  })
