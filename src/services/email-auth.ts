import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { users } from '../db/schema'
import { resetPasswordMessage, verifyEmailMessage } from '../emails/templates'
import type { WorkerEnv } from '../env'
import { sendEmail } from '../lib/email'
import { AppError } from '../lib/errors'
import { hashPassword } from '../lib/password'
import { revokeAllSessions } from './auth'
import { consumeEmailToken, issueEmailToken } from './email-tokens'
import { publicUserColumns, type PublicUser } from './users'

export type AuthPlatform = 'web' | 'mobile'
export type VerificationPlatform = AuthPlatform

const invalidToken = () => new AppError(400, 'invalid_token', 'This link is invalid or has expired')

function appendTokenQuery(base: string, token: string): string {
  const separator = base.includes('?') ? '&' : '?'
  return `${base}${separator}token=${encodeURIComponent(token)}`
}

export function resolveVerificationBaseUrl(env: WorkerEnv, platform: AuthPlatform): string {
  if (platform === 'mobile') {
    const mobileBase = env.MOBILE_APP_URL?.trim().replace(/\/+$/, '')
    if (!mobileBase) {
      throw new AppError(
        500,
        'mobile_verification_unavailable',
        'MOBILE_APP_URL is not configured',
      )
    }
    return mobileBase
  }
  return (env.WEB_APP_URL?.trim() || env.APP_URL).replace(/\/+$/, '')
}

export function buildVerificationUrl(
  env: WorkerEnv,
  token: string,
  platform: AuthPlatform = 'web',
): string {
  const base = resolveVerificationBaseUrl(env, platform)
  return appendTokenQuery(platform === 'mobile' ? base : `${base}/verify-email`, token)
}

export function resolvePasswordResetBaseUrl(env: WorkerEnv, platform: AuthPlatform): string {
  if (platform === 'mobile') {
    const mobileBase = env.MOBILE_PASSWORD_RESET_URL?.trim().replace(/\/+$/, '')
    if (!mobileBase) {
      throw new AppError(
        500,
        'mobile_password_reset_unavailable',
        'MOBILE_PASSWORD_RESET_URL is not configured',
      )
    }
    return mobileBase
  }
  return (env.WEB_APP_URL?.trim() || env.APP_URL).replace(/\/+$/, '')
}

export function buildPasswordResetUrl(
  env: WorkerEnv,
  token: string,
  platform: AuthPlatform = 'web',
): string {
  const base = resolvePasswordResetBaseUrl(env, platform)
  return appendTokenQuery(platform === 'mobile' ? base : `${base}/reset-password`, token)
}

/** Gửi (lại) email xác thực nếu user tồn tại và chưa xác thực. Im lặng trong mọi trường hợp khác. */
export async function sendVerificationEmail(
  db: Db,
  env: WorkerEnv,
  email: string,
  platform: AuthPlatform = 'web',
) {
  resolveVerificationBaseUrl(env, platform)

  const [user] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.emailVerifiedAt)))
  if (!user) return

  const token = await issueEmailToken(db, user.id, 'verify_email')
  if (!token) return
  const url = buildVerificationUrl(env, token, platform)
  await sendEmail(env, verifyEmailMessage(user.email, user.name, url))
}

/** Xác thực email bằng token trong link. Trả về user để cấp phiên đăng nhập ngay. */
export async function verifyEmail(db: Db, token: string): Promise<PublicUser> {
  const userId = await consumeEmailToken(db, token, 'verify_email')
  if (!userId) throw invalidToken()

  const [user] = await db
    .update(users)
    .set({ emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())` })
    .where(eq(users.id, userId))
    .returning(publicUserColumns)
  if (!user) throw invalidToken()
  return user
}

/** Gửi email đặt lại mật khẩu. Không báo email có tồn tại hay không. */
export async function requestPasswordReset(
  db: Db,
  env: WorkerEnv,
  email: string,
  platform: AuthPlatform = 'web',
) {
  resolvePasswordResetBaseUrl(env, platform)

  const [user] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.email, email))
  if (!user) return

  const token = await issueEmailToken(db, user.id, 'reset_password')
  if (!token) return
  const url = buildPasswordResetUrl(env, token, platform)
  await sendEmail(env, resetPasswordMessage(user.email, user.name, url))
}

/**
 * Đặt mật khẩu mới bằng token trong email. Người dùng đã chứng minh sở hữu hộp thư nên
 * email cũng được coi là đã xác thực. Mọi phiên đăng nhập cũ bị thu hồi.
 */
export async function resetPassword(db: Db, token: string, password: string) {
  const userId = await consumeEmailToken(db, token, 'reset_password')
  if (!userId) throw invalidToken()

  await db
    .update(users)
    .set({
      passwordHash: await hashPassword(password),
      emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())`,
    })
    .where(eq(users.id, userId))
  await revokeAllSessions(db, userId)
}
