import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import type { AppEnv } from '../env'

// Cấu hình đặt trên Cloudflare (không nằm trong wrangler.jsonc). Thiếu thì app chạy sai
// (không ký được token, link trong email hỏng…). Google / LLM không bắt buộc nên không kiểm tra.
export const REQUIRED_CONFIG = ['JWT_SECRET', 'APP_URL', 'EMAIL_FROM', 'RESEND_API_KEY'] as const

export const healthRoutes = new Hono<AppEnv>()
  // Chỉ trả tên biến còn thiếu, không bao giờ trả giá trị. CI gọi sau khi deploy.
  .get('/', (c) => {
    const missing =
      c.env.APP_ENV === 'development' ? [] : REQUIRED_CONFIG.filter((key) => !c.env[key])
    if (missing.length > 0) {
      return c.json({ status: 'misconfigured', env: c.env.APP_ENV, missing }, 503)
    }
    return c.json({ status: 'ok', env: c.env.APP_ENV })
  })
  .get('/db', async (c) => {
    const { rows } = await c.var.db.execute<{ now: Date }>(sql`select now() as now`)
    return c.json({ status: 'ok', dbTime: rows[0]?.now })
  })
