import { eq } from 'drizzle-orm'
import { createMiddleware } from 'hono/factory'
import { users } from '../db/schema'
import type { AppEnv } from '../env'
import { getAccessToken } from '../lib/cookies'
import { AppError } from '../lib/errors'
import { verifyAccessToken } from '../lib/tokens'

export const unauthorized = () => new AppError(401, 'unauthorized', 'Authentication required')

/** Trích xuất token từ `Authorization: Bearer <token>`; nếu không có header thì fallback sang cookie. */
function resolveAccessToken(c: { req: { header: (name: string) => string | undefined } }): string | undefined {
  const authHeader = c.req.header('authorization')
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
    return match ? match[1] : undefined
  }
  return getAccessToken(c as Parameters<typeof getAccessToken>[0])
}

/**
 * Đọc access token từ Authorization Bearer header (Mobile) hoặc cookie (Web), gán `c.var.userId`
 * và `c.var.userRole`. Thiếu / hết hạn / sai chữ ký → 401. Còn đọc dòng `users` (theo khóa chính)
 * để tài khoản bị admin khóa (F18) bị chặn ngay, không đợi access token hết hạn.
 */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const token = resolveAccessToken(c)
  const userId = token ? await verifyAccessToken(token, c.env.JWT_SECRET) : null
  if (!userId) throw unauthorized()

  const [user] = await c.var.db
    .select({
      role: users.role,
      lockedAt: users.lockedAt,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
  if (!user || user.lockedAt) throw unauthorized()

  // Admin mặc định (ADMIN_EMAILS): tự nâng quyền khi email đã xác thực, không cần thao tác tay
  let role = user.role
  if (role !== 'admin' && user.emailVerifiedAt && isBootstrapAdmin(c.env, user.email)) {
    await c.var.db.update(users).set({ role: 'admin' }).where(eq(users.id, userId))
    role = 'admin'
  }

  c.set('userId', userId)
  c.set('userRole', role)
  await next()
})

/** Danh sách admin mặc định trong biến `ADMIN_EMAILS` (cách nhau bằng dấu phẩy) */
export const adminEmails = (env: Env) =>
  (env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)

/** Email trong `ADMIN_EMAILS` luôn là admin, không bị gỡ quyền hay khóa */
export const isBootstrapAdmin = (env: Env, email: string) => adminEmails(env).includes(email)

/** Route quản trị (F18): dùng sau `requireAuth`. Không phải admin → 403. */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (c.var.userRole !== 'admin') {
    throw new AppError(403, 'forbidden', 'Administrator access required')
  }
  await next()
})
