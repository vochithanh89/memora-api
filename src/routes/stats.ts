import { Hono } from 'hono'
import type { AppEnv } from '../env'
import { requireAuth } from '../middlewares/auth'
import { getOverview } from '../services/stats'

export const statsRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/overview', async (c) => c.json(await getOverview(c.var.db, c.var.userId)))
