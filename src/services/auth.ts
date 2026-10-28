import { and, eq, gt, isNull, ne } from 'drizzle-orm'
import type { Db, Executor } from '../db/client'
import { refreshTokens, users } from '../db/schema'
import { AppError } from '../lib/errors'
import { hashPassword, verifyPassword } from '../lib/password'
import { generateToken, REFRESH_TOKEN_TTL_SECONDS, sha256Hex, signAccessToken } from '../lib/tokens'
import { publicUserColumns, type PublicUser } from './users'

/**
 * Hai request refresh gần như đồng thời (vd hai tab) dùng cùng một token là chuyện bình thường.
 * Trong khoảng này, token vừa bị rotate không bị coi là bị đánh cắp.
 */
const REUSE_GRACE_MS = 10_000

export type SessionTokens = { accessToken: string; refreshToken: string }

const invalidCredentials = () =>
  new AppError(401, 'invalid_credentials', 'Email or password is incorrect')

// Hash giả để thời gian phản hồi khi email không tồn tại giống khi sai mật khẩu.
let dummyHash: Promise<string> | undefined

/** Chia nhóm A/B một lần lúc tạo tài khoản theo bit ngẫu nhiên của uuid v4, không đổi về sau. */
export const abGroupFor = (userId: string) =>
  parseInt(userId.slice(-2), 16) % 2 === 0 ? ('sm2' as const) : ('adaptive' as const)

/** Tạo tài khoản chưa xác thực email. Chưa cấp phiên đăng nhập cho tới khi xác thực. */
export async function registerUser(
  db: Db,
  input: { email: string; password: string; name: string; timezone?: string },
): Promise<PublicUser> {
  const id = crypto.randomUUID()
  const [user] = await db
    .insert(users)
    .values({
      id,
      email: input.email,
      name: input.name,
      passwordHash: await hashPassword(input.password),
      ...(input.timezone ? { timezone: input.timezone } : {}),
      abGroup: abGroupFor(id),
    })
    .onConflictDoNothing({ target: users.email })
    .returning(publicUserColumns)

  if (!user) throw new AppError(409, 'email_taken', 'Email is already registered')
  return user
}

export const accountLocked = () =>
  new AppError(403, 'account_locked', 'This account has been locked by an administrator')

export async function authenticate(db: Db, email: string, password: string): Promise<PublicUser> {
  const [row] = await db
    .select({
      ...publicUserColumns,
      passwordHash: users.passwordHash,
      emailVerifiedAt: users.emailVerifiedAt,
    })
    .from(users)
    .where(eq(users.email, email))

  // Không có user hoặc tài khoản chỉ đăng nhập bằng Google: vẫn băm một lần để thời gian
  // phản hồi giống trường hợp sai mật khẩu (không lộ email nào đã đăng ký).
  if (!row?.passwordHash) {
    dummyHash ??= hashPassword(crypto.randomUUID())
    await verifyPassword(password, await dummyHash)
    throw invalidCredentials()
  }
  if (!(await verifyPassword(password, row.passwordHash))) throw invalidCredentials()
  // Chỉ báo sau khi mật khẩu đúng, để không lộ trạng thái tài khoản cho người không biết mật khẩu.
  if (!row.emailVerifiedAt) {
    throw new AppError(403, 'email_not_verified', 'Please verify your email before logging in')
  }

  const { passwordHash: _, emailVerifiedAt: __, ...user } = row
  return user
}

export async function issueSession(
  db: Db,
  userId: string,
  jwtSecret: string,
): Promise<SessionTokens> {
  // Mọi đường tạo phiên (đăng nhập, xác thực email, Google, refresh) đều qua đây (F18).
  // Chỉ chạy sau khi đã kiểm tra mật khẩu / token, nên không lộ trạng thái khóa cho người lạ.
  const [owner] = await db
    .select({ lockedAt: users.lockedAt })
    .from(users)
    .where(eq(users.id, userId))
  if (owner?.lockedAt) throw accountLocked()
  const refreshToken = generateToken()
  await db.insert(refreshTokens).values({
    userId,
    tokenHash: await sha256Hex(refreshToken),
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000),
  })
  return { accessToken: await signAccessToken(userId, jwtSecret), refreshToken }
}

export type RotateResult =
  | { status: 'rotated'; tokens: SessionTokens }
  // Token vừa được rotate bởi một request song song: trình duyệt đã nhận cookie mới từ request đó.
  | { status: 'grace' }
  | { status: 'invalid' }

/**
 * Đổi refresh token cũ lấy cặp token mới. Nếu token đã bị rotate từ trước (quá thời gian grace)
 * mà vẫn được dùng lại → coi như bị đánh cắp, thu hồi toàn bộ phiên của user.
 */
export async function rotateRefreshToken(
  db: Db,
  refreshToken: string,
  jwtSecret: string,
): Promise<RotateResult> {
  const tokenHash = await sha256Hex(refreshToken)
  const now = new Date()

  // Thu hồi có điều kiện trong một câu lệnh để hai request song song không cùng rotate được.
  const [rotated] = await db
    .update(refreshTokens)
    .set({ revokedAt: now, rotatedAt: now })
    .where(
      and(
        eq(refreshTokens.tokenHash, tokenHash),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, now),
      ),
    )
    .returning({ userId: refreshTokens.userId })

  if (rotated) {
    return { status: 'rotated', tokens: await issueSession(db, rotated.userId, jwtSecret) }
  }

  const [existing] = await db
    .select({ userId: refreshTokens.userId, rotatedAt: refreshTokens.rotatedAt })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, tokenHash))

  // Token bị thu hồi vì lý do khác (logout, đổi mật khẩu) hoặc hết hạn: chỉ từ chối.
  if (!existing?.rotatedAt) return { status: 'invalid' }

  if (now.getTime() - existing.rotatedAt.getTime() < REUSE_GRACE_MS) return { status: 'grace' }
  await revokeAllSessions(db, existing.userId)
  return { status: 'invalid' }
}

export async function revokeRefreshToken(db: Db, refreshToken: string) {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.tokenHash, await sha256Hex(refreshToken)),
        isNull(refreshTokens.revokedAt),
      ),
    )
}

/** Thu hồi mọi refresh token còn hiệu lực của user, trừ token `keepRefreshToken` (phiên hiện tại). */
export async function revokeAllSessions(db: Executor, userId: string, keepRefreshToken?: string) {
  const keepHash = keepRefreshToken ? await sha256Hex(keepRefreshToken) : undefined
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.userId, userId),
        isNull(refreshTokens.revokedAt),
        keepHash ? ne(refreshTokens.tokenHash, keepHash) : undefined,
      ),
    )
}

export async function changePassword(
  db: Db,
  userId: string,
  input: { currentPassword?: string; newPassword: string; keepRefreshToken?: string },
) {
  const [row] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
  if (!row) throw new AppError(404, 'not_found', 'User not found')

  // Tài khoản tạo bằng Google chưa có mật khẩu: được đặt mật khẩu đầu tiên không cần mật khẩu cũ.
  // 400 thay vì 401: 401 làm frontend hiểu nhầm là hết phiên và gọi refresh.
  if (row.passwordHash && !(await verifyPassword(input.currentPassword ?? '', row.passwordHash))) {
    throw new AppError(400, 'invalid_current_password', 'Current password is incorrect')
  }

  await db
    .update(users)
    .set({ passwordHash: await hashPassword(input.newPassword) })
    .where(eq(users.id, userId))
  await revokeAllSessions(db, userId, input.keepRefreshToken)
}
