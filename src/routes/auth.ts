import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { clearAuthCookies, getRefreshToken, setAuthCookies } from '../lib/cookies'
import { AppError } from '../lib/errors'
import { emailSchema, nameSchema, passwordSchema, timezoneSchema } from '../lib/schemas'
import { validate } from '../lib/validate'
import { authRateLimit, emailRateLimit } from '../middlewares/rate-limit'
import {
  authenticate,
  issueSession,
  registerUser,
  revokeRefreshToken,
  rotateRefreshToken,
} from '../services/auth'
import {
  requestPasswordReset,
  resetPassword,
  resolvePasswordResetBaseUrl,
  resolveVerificationBaseUrl,
  sendVerificationEmail,
  verifyEmail,
} from '../services/email-auth'
import { googleRoutes } from './google'
import { mobileAuthRoutes } from './mobile-auth'

const platformSchema = z.enum(['web', 'mobile']).default('web')

const registerBody = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: nameSchema,
  timezone: timezoneSchema.optional(),
  platform: platformSchema,
})

const loginBody = z.object({
  email: emailSchema,
  // Không áp quy tắc độ dài tối thiểu khi đăng nhập, chỉ chặn input quá dài.
  password: z.string().min(1).max(128),
})

const resendVerificationBody = z.object({
  email: emailSchema,
  platform: platformSchema,
})
const forgotPasswordBody = resendVerificationBody
const tokenSchema = z.string().min(1).max(200)

/**
 * Lỗi gửi email không làm hỏng request: user vẫn bấm "gửi lại" được.
 * (Nếu làm lộ lỗi ra ngoài thì cũng lộ luôn email nào có tài khoản.)
 */
async function sendSafely(task: Promise<void>, requestId: string) {
  try {
    await task
  } catch (error) {
    console.error({ requestId, message: 'Failed to send email', error })
  }
}

export const authRoutes = new Hono<AppEnv>()
  .route('/google', googleRoutes)
  .route('/mobile', mobileAuthRoutes)
  .post('/register', authRateLimit, validate('json', registerBody), async (c) => {
    const db = c.var.db
    const { platform, ...input } = c.req.valid('json')
    resolveVerificationBaseUrl(c.env, platform)
    const user = await registerUser(db, input)
    await sendSafely(sendVerificationEmail(db, c.env, user.email, platform), c.var.requestId)
    // Chưa đăng nhập: phải bấm link trong email trước.
    return c.json({ user }, 201)
  })
  .post('/login', authRateLimit, validate('json', loginBody), async (c) => {
    const { email, password } = c.req.valid('json')
    const db = c.var.db
    const user = await authenticate(db, email, password)
    setAuthCookies(c, await issueSession(db, user.id, c.env.JWT_SECRET))
    return c.json({ user })
  })
  .post('/verify-email', validate('json', z.object({ token: tokenSchema })), async (c) => {
    const db = c.var.db
    const user = await verifyEmail(db, c.req.valid('json').token)
    setAuthCookies(c, await issueSession(db, user.id, c.env.JWT_SECRET))
    return c.json({ user })
  })
  // Luôn trả 204 dù email có tồn tại / đã xác thực hay không (không lộ thông tin tài khoản).
  .post(
    '/resend-verification',
    emailRateLimit,
    validate('json', resendVerificationBody),
    async (c) => {
      const { email, platform } = c.req.valid('json')
      resolveVerificationBaseUrl(c.env, platform)
      await sendSafely(
        sendVerificationEmail(c.var.db, c.env, email, platform),
        c.var.requestId,
      )
      return c.body(null, 204)
    },
  )
  .post('/forgot-password', emailRateLimit, validate('json', forgotPasswordBody), async (c) => {
    const { email, platform } = c.req.valid('json')
    resolvePasswordResetBaseUrl(c.env, platform)
    await sendSafely(
      requestPasswordReset(c.var.db, c.env, email, platform),
      c.var.requestId,
    )
    return c.body(null, 204)
  })
  .post(
    '/reset-password',
    validate('json', z.object({ token: tokenSchema, password: passwordSchema })),
    async (c) => {
      const { token, password } = c.req.valid('json')
      await resetPassword(c.var.db, token, password)
      // Mọi phiên cũ đã bị thu hồi, kể cả phiên trên trình duyệt này.
      clearAuthCookies(c)
      return c.body(null, 204)
    },
  )
  .post('/refresh', async (c) => {
    const token = getRefreshToken(c)
    const result = token
      ? await rotateRefreshToken(c.var.db, token, c.env.JWT_SECRET)
      : ({ status: 'invalid' } as const)

    if (result.status === 'invalid') {
      clearAuthCookies(c)
      throw new AppError(401, 'invalid_refresh_token', 'Session expired, please log in again')
    }
    if (result.status === 'rotated') setAuthCookies(c, result.tokens)
    return c.body(null, 204)
  })
  .post('/logout', async (c) => {
    const token = getRefreshToken(c)
    if (token) await revokeRefreshToken(c.var.db, token)
    clearAuthCookies(c)
    return c.body(null, 204)
  })
