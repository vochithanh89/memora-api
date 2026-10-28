import { and, asc, count, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../../db/client'
import {
  aiGenerationLogs,
  decks,
  payments,
  placementResults,
  reviewLogs,
  studyProgress,
  users,
} from '../../db/schema'
import { AppError, notFound } from '../../lib/errors'
import { isUuid } from '../../lib/ids'
import { isBootstrapAdmin } from '../../middlewares/auth'
import { revokeAllSessions } from '../auth'
import { getLearnerProfile } from '../learner-profile'
import { isPremiumSql, trialSecondsLeftSql } from '../premium'
import { trialSecondsSql } from '../settings'
import { audit, listAuditLogs } from './audit'

// Quản lý người dùng (F18). Mọi thao tác ghi dữ liệu chạy trong transaction cùng với `audit()`.
// Không bao giờ trả `passwordHash`.

export const USER_PLANS = ['premium', 'trial', 'free'] as const
export type UserPlan = (typeof USER_PLANS)[number]

const planSql = sql<UserPlan>`case
  when ${isPremiumSql} then 'premium'
  when ${users.trialUsedSeconds} < ${trialSecondsSql} then 'trial'
  else 'free' end`

const adminUserColumns = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: users.role,
  level: users.level,
  timezone: users.timezone,
  emailVerified: sql<boolean>`${users.emailVerifiedAt} is not null`,
  lockedAt: users.lockedAt,
  lockedReason: users.lockedReason,
  plan: planSql,
  premiumUntil: users.premiumUntil,
  trialSecondsLeft: trialSecondsLeftSql,
  createdAt: users.createdAt,
  // Ghi rõ "users"."id": trong subquery Drizzle không kèm tên bảng (xem publicUserColumns)
  deckCount: sql<number>`(select count(*)::int from decks where decks.user_id = "users"."id")`,
  lastReviewAt: sql<Date | null>`(select max(reviewed_at) from review_logs where review_logs.user_id = "users"."id")`,
}

export type AdminUserSort = 'created_desc' | 'created_asc' | 'email' | 'last_active'

export async function listUsers(
  db: Db,
  opts: {
    q?: string
    plan?: UserPlan
    verified?: boolean
    locked?: boolean
    role?: 'user' | 'admin'
    sort: AdminUserSort
    page: number
    limit: number
  },
) {
  const conditions: SQL[] = []
  if (opts.q) {
    const pattern = `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`
    conditions.push(or(ilike(users.email, pattern), ilike(users.name, pattern))!)
  }
  if (opts.plan) conditions.push(sql`${planSql} = ${opts.plan}`)
  if (opts.verified !== undefined) {
    conditions.push(sql`(${users.emailVerifiedAt} is not null) = ${opts.verified}`)
  }
  if (opts.locked !== undefined)
    conditions.push(sql`(${users.lockedAt} is not null) = ${opts.locked}`)
  if (opts.role) conditions.push(eq(users.role, opts.role))
  const where = conditions.length > 0 ? and(...conditions) : undefined

  const orderBy = {
    created_desc: [desc(users.createdAt)],
    created_asc: [asc(users.createdAt)],
    email: [asc(users.email)],
    last_active: [sql`${adminUserColumns.lastReviewAt} desc nulls last`, desc(users.createdAt)],
  }[opts.sort]

  const [items, [total]] = await Promise.all([
    db
      .select(adminUserColumns)
      .from(users)
      .where(where)
      .orderBy(...orderBy, asc(users.id))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(users).where(where),
  ])
  return { items, total: total?.n ?? 0, page: opts.page, limit: opts.limit }
}

async function getAdminUser(db: Db, userId: string) {
  if (!isUuid(userId)) throw notFound('User')
  const [user] = await db.select(adminUserColumns).from(users).where(eq(users.id, userId))
  if (!user) throw notFound('User')
  return user
}

/** Toàn bộ thông tin một user cho trang chi tiết của admin */
export async function getUserDetail(db: Db, userId: string) {
  const user = await getAdminUser(db, userId)
  const [profile, placement, userDecks, [activity], paymentRows, [ai], auditLogs] =
    await Promise.all([
      getLearnerProfile(db, userId),
      db
        .select({
          level: placementResults.level,
          correct: placementResults.correct,
          total: placementResults.total,
          createdAt: placementResults.createdAt,
        })
        .from(placementResults)
        .where(eq(placementResults.userId, userId))
        .orderBy(desc(placementResults.createdAt))
        .limit(5),
      db
        .select({
          id: decks.id,
          title: decks.title,
          cardCount: decks.cardCount,
          fromLibrary: sql<boolean>`${decks.sourceLibraryDeckId} is not null`,
          createdAt: decks.createdAt,
        })
        .from(decks)
        .where(eq(decks.userId, userId))
        .orderBy(desc(decks.updatedAt)),
      db
        .select({
          totalReviews: sql<number>`count(*)::int`,
          reviews30: sql<number>`(count(*) filter (where ${reviewLogs.reviewedAt} >= now() - interval '30 days'))::int`,
          activeDays30: sql<number>`(count(distinct date_trunc('day', ${reviewLogs.reviewedAt})) filter (where ${reviewLogs.reviewedAt} >= now() - interval '30 days'))::int`,
          mastered: sql<number>`(select count(*)::int from ${studyProgress} where ${studyProgress.userId} = ${userId} and ${studyProgress.streak} >= 1)`,
        })
        .from(reviewLogs)
        .where(eq(reviewLogs.userId, userId)),
      db
        .select({
          id: payments.id,
          txnRef: payments.txnRef,
          amount: payments.amount,
          status: payments.status,
          responseCode: payments.responseCode,
          createdAt: payments.createdAt,
          paidAt: payments.paidAt,
        })
        .from(payments)
        .where(eq(payments.userId, userId))
        .orderBy(desc(payments.createdAt))
        .limit(20),
      db
        .select({
          total: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} = 'success'))::int`,
          last30: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} = 'success' and ${aiGenerationLogs.createdAt} >= now() - interval '30 days'))::int`,
        })
        .from(aiGenerationLogs)
        .where(eq(aiGenerationLogs.userId, userId)),
      listAuditLogs(db, { target: { type: 'user', id: userId }, page: 1, limit: 20 }),
    ])

  return {
    user,
    profile,
    placement,
    decks: userDecks,
    activity: activity!,
    payments: paymentRows,
    ai: ai!,
    auditLogs: auditLogs.items,
  }
}

// --- Thao tác ---

type Actor = { adminId: string; env: Env }

const target = (userId: string) => ({ type: 'user', id: userId }) as const

/** Không thao tác lên chính mình / admin mặc định (khóa, gỡ quyền, xóa) */
async function guardTarget(db: Db, actor: Actor, userId: string, action: string) {
  const user = await getAdminUser(db, userId)
  if (userId === actor.adminId) {
    throw new AppError(400, 'cannot_modify_self', `Cannot ${action} your own account`)
  }
  if (isBootstrapAdmin(actor.env, user.email)) {
    throw new AppError(400, 'cannot_modify_owner', `Cannot ${action} the default administrator`)
  }
  return user
}

/** Cấp / gia hạn Premium `days` ngày: còn hạn thì cộng nối tiếp, hết hạn thì tính từ bây giờ */
export async function grantPremium(
  db: Db,
  actor: Actor,
  userId: string,
  input: { days: number; reason: string },
) {
  const before = await getAdminUser(db, userId)
  await db.transaction(async (tx) => {
    const [after] = await tx
      .update(users)
      .set({
        premiumUntil: sql`greatest(coalesce(${users.premiumUntil}, now()), now()) + make_interval(days => ${input.days})`,
      })
      .where(eq(users.id, userId))
      .returning({ premiumUntil: users.premiumUntil })
    await audit(tx, actor.adminId, 'user.premium.grant', target(userId), {
      days: input.days,
      reason: input.reason,
      before: before.premiumUntil,
      after: after?.premiumUntil,
    })
  })
  return getAdminUser(db, userId)
}

/** Thu hồi Premium ngay (vd hoàn tiền thủ công) */
export async function revokePremium(db: Db, actor: Actor, userId: string, reason: string) {
  const before = await getAdminUser(db, userId)
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ premiumUntil: sql`now()` })
      .where(and(eq(users.id, userId), sql`${users.premiumUntil} > now()`))
    await audit(tx, actor.adminId, 'user.premium.revoke', target(userId), {
      reason,
      before: before.premiumUntil,
    })
  })
  return getAdminUser(db, userId)
}

/** Đặt thời gian dùng thử còn lại thành đúng `minutes` phút (có thể hơn 10 phút) */
export async function grantTrial(
  db: Db,
  actor: Actor,
  userId: string,
  input: { minutes: number; reason: string },
) {
  const before = await getAdminUser(db, userId)
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        trialUsedSeconds: sql`${trialSecondsSql} - ${input.minutes * 60}`,
        trialBeatAt: null,
      })
      .where(eq(users.id, userId))
    await audit(tx, actor.adminId, 'user.trial.grant', target(userId), {
      minutes: input.minutes,
      reason: input.reason,
      beforeSecondsLeft: before.trialSecondsLeft,
    })
  })
  return getAdminUser(db, userId)
}

/** Khóa: chặn đăng nhập, thu hồi mọi phiên; access token còn hạn bị `requireAuth` chặn ngay */
export async function lockUser(db: Db, actor: Actor, userId: string, reason: string) {
  await guardTarget(db, actor, userId, 'lock')
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ lockedAt: new Date(), lockedReason: reason })
      .where(eq(users.id, userId))
    await revokeAllSessions(tx, userId)
    await audit(tx, actor.adminId, 'user.lock', target(userId), { reason })
  })
  return getAdminUser(db, userId)
}

export async function unlockUser(db: Db, actor: Actor, userId: string) {
  const before = await getAdminUser(db, userId)
  await db.transaction(async (tx) => {
    await tx.update(users).set({ lockedAt: null, lockedReason: null }).where(eq(users.id, userId))
    await audit(tx, actor.adminId, 'user.unlock', target(userId), {
      previousReason: before.lockedReason,
    })
  })
  return getAdminUser(db, userId)
}

/** Đăng xuất khỏi mọi thiết bị (access token đang có vẫn dùng được tới khi hết hạn, ≤ 15 phút) */
export async function logoutEverywhere(db: Db, actor: Actor, userId: string) {
  await getAdminUser(db, userId)
  await db.transaction(async (tx) => {
    await revokeAllSessions(tx, userId)
    await audit(tx, actor.adminId, 'user.logout_all', target(userId))
  })
  return getAdminUser(db, userId)
}

export async function verifyUserEmail(db: Db, actor: Actor, userId: string) {
  const before = await getAdminUser(db, userId)
  if (before.emailVerified) return before
  await db.transaction(async (tx) => {
    await tx.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, userId))
    await audit(tx, actor.adminId, 'user.verify_email', target(userId))
  })
  return getAdminUser(db, userId)
}

export async function setUserRole(db: Db, actor: Actor, userId: string, role: 'user' | 'admin') {
  const before = await guardTarget(db, actor, userId, 'change the role of')
  if (before.role === role) return before
  await db.transaction(async (tx) => {
    await tx.update(users).set({ role }).where(eq(users.id, userId))
    await audit(tx, actor.adminId, 'user.role', target(userId), {
      before: before.role,
      after: role,
    })
  })
  return getAdminUser(db, userId)
}

/**
 * Xóa tài khoản: deck, thẻ, tiến độ, lịch sử ôn bị xóa theo (cascade). Giao dịch thanh toán được
 * giữ lại (mất liên kết user) để đối soát. Phải gõ đúng email để xác nhận.
 */
export async function deleteUser(db: Db, actor: Actor, userId: string, confirmEmail: string) {
  const user = await guardTarget(db, actor, userId, 'delete')
  if (confirmEmail.trim().toLowerCase() !== user.email) {
    throw new AppError(400, 'confirmation_mismatch', 'Confirmation email does not match')
  }
  await db.transaction(async (tx) => {
    await audit(tx, actor.adminId, 'user.delete', target(userId), {
      email: user.email,
      name: user.name,
      plan: user.plan,
      premiumUntil: user.premiumUntil,
    })
    await tx.delete(users).where(eq(users.id, userId))
  })
}
