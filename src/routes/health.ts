import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import type { AppEnv } from '../env'

export const healthRoutes = new Hono<AppEnv>()
  .get('/', (c) => c.json({ status: 'ok', env: c.env.APP_ENV }))
  .get('/db', async (c) => {
    const { rows } = await c.var.db.execute<{ now: Date }>(sql`select now() as now`)
    return c.json({ status: 'ok', dbTime: rows[0]?.now })
  })
