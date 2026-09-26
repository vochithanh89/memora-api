import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import type { AppEnv } from '../env'

export const healthRoutes = new Hono<AppEnv>()
  .get('/', (c) => c.json({ status: 'ok', env: c.env.APP_ENV }))
  .get('/db', async (c) => {
    const [row] = await c.var.db.execute<{ now: string }>(sql`select now() as now`)
    return c.json({ status: 'ok', dbTime: row?.now })
  })
