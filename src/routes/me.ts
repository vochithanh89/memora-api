import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { getRefreshToken } from '../lib/cookies'
import {
  AGE_GROUPS,
  DAILY_MINUTES,
  INTERESTS,
  LEARNING_GOALS,
  LEVELS,
  levelSchema,
  nameSchema,
  passwordSchema,
  timezoneSchema,
} from '../lib/schemas'
import { validate } from '../lib/validate'
import { requireAuth, unauthorized } from '../middlewares/auth'
import { changePassword } from '../services/auth'
import {
  getLearnerProfile,
  saveLearnerProfile,
  skipLearnerProfile,
} from '../services/learner-profile'
import { recordTrialUsage } from '../services/premium'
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
  // Mobile không dùng cookie nên có thể gửi refreshToken hiện tại để giữ phiên này sau khi đổi mật khẩu.
  refreshToken: z.string().min(1).max(200).optional(),
})

/** Danh sách mã không trùng, ít nhất 1 phần tử */
const codeList = <T extends readonly [string, ...string[]]>(codes: T) =>
  z
    .array(z.enum(codes))
    .min(1, 'Choose at least one')
    .max(codes.length)
    .refine((list) => new Set(list).size === list.length, 'Duplicate values')

const learnerProfileBody = z
  .object({
    level: levelSchema,
    targetLevel: levelSchema,
    goals: codeList(LEARNING_GOALS),
    interests: codeList(INTERESTS),
    dailyMinutes: z.literal(DAILY_MINUTES),
    ageGroup: z.enum(AGE_GROUPS).nullable().optional(),
  })
  .refine((body) => LEVELS.indexOf(body.targetLevel) >= LEVELS.indexOf(body.level), {
    message: 'Target level must not be below the current level',
    path: ['targetLevel'],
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
  .get('/learning-profile', async (c) => {
    return c.json({ profile: await getLearnerProfile(c.var.db, c.var.userId) })
  })
  .put('/learning-profile', validate('json', learnerProfileBody), async (c) => {
    return c.json(await saveLearnerProfile(c.var.db, c.var.userId, c.req.valid('json')))
  })
  .post('/learning-profile/skip', async (c) => {
    await skipLearnerProfile(c.var.db, c.var.userId)
    return c.body(null, 204)
  })
  // Frontend gửi mỗi 30 giây khi đang mở app trong lúc dùng thử Premium (F16)
  .post('/trial/heartbeat', async (c) => {
    return c.json(await recordTrialUsage(c.var.db, c.var.userId))
  })
  .post('/password', validate('json', passwordBody), async (c) => {
    const body = c.req.valid('json')
    await changePassword(c.var.db, c.var.userId, {
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
      // Giữ phiên hiện tại, đăng xuất mọi thiết bị khác
      keepRefreshToken: getRefreshToken(c) ?? body.refreshToken,
    })
    return c.body(null, 204)
  })
