import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Db } from '../db/client'
import { users } from '../db/schema'
import type { AppEnv } from '../env'
import { validate } from '../lib/validate'
import { requireAdmin, requireAuth } from '../middlewares/auth'
import { adminContentRoutes } from './admin-content'
import { adminSystemRoutes } from './admin-system'
import { AUDIT_TARGET_TYPES, listAuditLogs } from '../services/admin/audit'
import { getAdminOverview, getAdminTimeline } from '../services/admin/overview'
import {
  exportPaymentsCsv,
  getRevenue,
  listPayments,
  PAYMENT_FILTERS,
} from '../services/admin/revenue'
import {
  deleteUser,
  getUserDetail,
  grantPremium,
  grantTrial,
  listUsers,
  lockUser,
  logoutEverywhere,
  revokePremium,
  setUserRole,
  unlockUser,
  USER_PLANS,
  verifyUserEmail,
} from '../services/admin/users'

// Quản trị (F18). Mọi route cần đăng nhập + quyền admin. Mốc ngày / tháng theo múi giờ của admin.

const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}
const boolParam = z.enum(['true', 'false']).transform((v) => v === 'true')
const daysQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) })
const dateParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
const reason = z.string().trim().min(3, 'Reason is too short').max(500)

const userListQuery = z.object({
  ...page,
  q: z.string().trim().max(120).optional(),
  plan: z.enum(USER_PLANS).optional(),
  verified: boolParam.optional(),
  locked: boolParam.optional(),
  role: z.enum(['user', 'admin']).optional(),
  sort: z.enum(['created_desc', 'created_asc', 'email', 'last_active']).default('created_desc'),
})

const paymentQuery = z.object({
  status: z.enum(PAYMENT_FILTERS).optional(),
  q: z.string().trim().max(120).optional(),
  from: dateParam.optional(),
  to: dateParam.optional(),
})

const auditQuery = z.object({
  ...page,
  targetType: z.enum(AUDIT_TARGET_TYPES).optional(),
  targetId: z.string().max(100).optional(),
})

async function adminTimezone(db: Db, adminId: string) {
  const [row] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, adminId))
  return row?.timezone ?? 'Asia/Ho_Chi_Minh'
}

export const adminRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireAdmin)
  // --- Tổng quan ---
  .get('/overview', async (c) => {
    const tz = await adminTimezone(c.var.db, c.var.userId)
    return c.json(await getAdminOverview(c.var.db, tz))
  })
  .get('/overview/timeline', validate('query', daysQuery), async (c) => {
    const tz = await adminTimezone(c.var.db, c.var.userId)
    return c.json(await getAdminTimeline(c.var.db, tz, c.req.valid('query').days))
  })
  // --- Người dùng ---
  .get('/users', validate('query', userListQuery), async (c) => {
    return c.json(await listUsers(c.var.db, c.req.valid('query')))
  })
  .get('/users/:id', async (c) => c.json(await getUserDetail(c.var.db, c.req.param('id'))))
  .post(
    '/users/:id/premium',
    validate('json', z.object({ days: z.number().int().min(1).max(3650), reason })),
    async (c) => {
      const actor = { adminId: c.var.userId, env: c.env }
      const user = await grantPremium(c.var.db, actor, c.req.param('id'), c.req.valid('json'))
      return c.json({ user })
    },
  )
  .post('/users/:id/premium/revoke', validate('json', z.object({ reason })), async (c) => {
    const actor = { adminId: c.var.userId, env: c.env }
    const user = await revokePremium(c.var.db, actor, c.req.param('id'), c.req.valid('json').reason)
    return c.json({ user })
  })
  .post(
    '/users/:id/trial',
    // Đặt thời gian dùng thử còn lại; tối đa 1 ngày
    validate('json', z.object({ minutes: z.number().int().min(0).max(1440), reason })),
    async (c) => {
      const actor = { adminId: c.var.userId, env: c.env }
      const user = await grantTrial(c.var.db, actor, c.req.param('id'), c.req.valid('json'))
      return c.json({ user })
    },
  )
  .post('/users/:id/lock', validate('json', z.object({ reason })), async (c) => {
    const actor = { adminId: c.var.userId, env: c.env }
    const user = await lockUser(c.var.db, actor, c.req.param('id'), c.req.valid('json').reason)
    return c.json({ user })
  })
  .post('/users/:id/unlock', async (c) => {
    const actor = { adminId: c.var.userId, env: c.env }
    return c.json({ user: await unlockUser(c.var.db, actor, c.req.param('id')) })
  })
  .post('/users/:id/logout-all', async (c) => {
    const actor = { adminId: c.var.userId, env: c.env }
    return c.json({ user: await logoutEverywhere(c.var.db, actor, c.req.param('id')) })
  })
  .post('/users/:id/verify-email', async (c) => {
    const actor = { adminId: c.var.userId, env: c.env }
    return c.json({ user: await verifyUserEmail(c.var.db, actor, c.req.param('id')) })
  })
  .patch(
    '/users/:id/role',
    validate('json', z.object({ role: z.enum(['user', 'admin']) })),
    async (c) => {
      const actor = { adminId: c.var.userId, env: c.env }
      const user = await setUserRole(c.var.db, actor, c.req.param('id'), c.req.valid('json').role)
      return c.json({ user })
    },
  )
  .delete(
    '/users/:id',
    validate('json', z.object({ confirmEmail: z.string().max(320) })),
    async (c) => {
      const actor = { adminId: c.var.userId, env: c.env }
      await deleteUser(c.var.db, actor, c.req.param('id'), c.req.valid('json').confirmEmail)
      return c.body(null, 204)
    },
  )
  // --- Doanh thu ---
  .get('/revenue', validate('query', daysQuery), async (c) => {
    const tz = await adminTimezone(c.var.db, c.var.userId)
    return c.json(await getRevenue(c.var.db, tz, c.req.valid('query').days))
  })
  .get('/payments', validate('query', paymentQuery.extend(page)), async (c) => {
    const tz = await adminTimezone(c.var.db, c.var.userId)
    return c.json(await listPayments(c.var.db, tz, c.req.valid('query')))
  })
  .get('/payments/export', validate('query', paymentQuery), async (c) => {
    const tz = await adminTimezone(c.var.db, c.var.userId)
    const csv = await exportPaymentsCsv(c.var.db, tz, c.req.valid('query'))
    const date = new Date().toISOString().slice(0, 10)
    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="memora-payments-${date}.csv"`,
      'Cache-Control': 'no-store',
    })
  })
  // --- Nhật ký quản trị ---
  .get('/audit-logs', validate('query', auditQuery), async (c) => {
    const { targetType, targetId, ...rest } = c.req.valid('query')
    // Có cả loại và id: nhật ký của một đối tượng; chỉ có loại: mọi đối tượng loại đó
    const target = targetType && targetId ? { type: targetType, id: targetId } : undefined
    return c.json(
      await listAuditLogs(c.var.db, {
        ...rest,
        target,
        targetType: target ? undefined : targetType,
      }),
    )
  })
  // Đợt 2–3: dùng chung middleware ở trên (gắn riêng ở /admin thì requireAuth chạy hai lần)
  .route('/', adminContentRoutes)
  .route('/', adminSystemRoutes)
