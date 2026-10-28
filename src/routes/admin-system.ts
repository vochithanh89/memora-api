import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { validate } from '../lib/validate'
import { AI_TASKS, getAiSummary, listAiLogs } from '../services/admin/ai'
import { getSystemStatus } from '../services/admin/system'
import { getSettings, settingsPatchSchema, updateSettings } from '../services/settings'

// Quản lý hệ thống (F18, đợt 3): cấu hình runtime, trạng thái hệ thống, log AI.
// Gắn vào bên trong `adminRoutes` (dùng chung requireAuth + requireAdmin), không gắn riêng.

export const adminSystemRoutes = new Hono<AppEnv>()
  .get('/settings', async (c) => c.json({ settings: await getSettings(c.var.db) }))
  .patch('/settings', validate('json', settingsPatchSchema), async (c) => {
    const settings = await updateSettings(c.var.db, c.var.userId, c.req.valid('json'))
    return c.json({ settings })
  })
  .get('/system', async (c) => c.json(await getSystemStatus(c.var.db, c.env)))
  .get(
    '/ai-logs',
    validate(
      'query',
      z.object({
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(100).default(30),
        task: z.enum(AI_TASKS).optional(),
        status: z.enum(['success', 'cached', 'error']).optional(),
      }),
    ),
    async (c) => c.json(await listAiLogs(c.var.db, c.req.valid('query'))),
  )
  .get(
    '/ai-logs/summary',
    validate('query', z.object({ days: z.coerce.number().int().min(1).max(365).default(7) })),
    async (c) => c.json(await getAiSummary(c.var.db, c.req.valid('query').days)),
  )
