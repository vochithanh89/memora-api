import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { users } from '../db/schema'
import { resetPasswordMessage, verifyEmailMessage } from '../emails/templates'
import { sendEmail } from '../lib/email'
import { AppError } from '../lib/errors'
import { hashPassword } from '../lib/password'
import { revokeAllSessions } from './auth'
import { consumeEmailToken, issueEmailToken } from './email-tokens'
import { publicUserColumns, type PublicUser } from './users'

const invalidToken = () => new AppError(400, 'invalid_token', 'This link is invalid or has expired')

/** Gửi (lại) email xác thực nếu user tồn tại và chưa xác thực. Im lặng trong mọi trường hợp khác. */
export async function sendVerificationEmail(db: Db, env: Env, email: string) {
  const [user] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.emailVerifiedAt)))
  if (!user) return

  const token = await issueEmailToken(db, user.id, 'verify_email')
  if (!token) return
  const url = `${env.APP_URL}/verify-email?token=${encodeURIComponent(token)}`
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
export async function requestPasswordReset(db: Db, env: Env, email: string) {
  const [user] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.email, email))
  if (!user) return

  const token = await issueEmailToken(db, user.id, 'reset_password')
  if (!token) return
  const url = `${env.APP_URL}/reset-password?token=${encodeURIComponent(token)}`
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
