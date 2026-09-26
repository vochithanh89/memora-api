import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { getRefreshToken } from '../lib/cookies'
import { levelSchema, nameSchema, passwordSchema, timezoneSchema } from '../lib/schemas'
import { validate } from '../lib/validate'
import { requireAuth, unauthorized } from '../middlewares/auth'
import { changePassword } from '../services/auth'
import { getUserById, updateProfile } from '../services/users'

const profilePatch = z
  .object({
    name: nameSchema,
    timezone: timezoneSchema,
    level: levelSchema.nullable(),
    dailyNewLimit: z.number().int().min(1).max(200),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'Nothing to update')

const passwordBody = z.object({
  // Không bắt buộc khi tài khoản chưa có mật khẩu (tạo bằng Google); service tự kiểm tra.
  currentPassword: z.string().max(128).optional(),
  newPassword: passwordSchema,
})

export const meRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', async (c) => {
    const user = await getUserById(c.var.db, c.var.userId)
    // Token còn hạn nhưng user đã bị xóa
    if (!user) throw unauthorized()
    return c.json({ user })
  })
  .patch('/', validate('json', profilePatch), async (c) => {
    const user = await updateProfile(c.var.db, c.var.userId, c.req.valid('json'))
    if (!user) throw unauthorized()
    return c.json({ user })
  })
  .post('/password', validate('json', passwordBody), async (c) => {
    await changePassword(c.var.db, c.var.userId, {
      ...c.req.valid('json'),
      // Giữ phiên hiện tại, đăng xuất mọi thiết bị khác
      keepRefreshToken: getRefreshToken(c),
    })
    return c.body(null, 204)
  })
