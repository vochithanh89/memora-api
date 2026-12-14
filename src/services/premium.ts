import { count, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { decks, learnerProfiles, users } from '../db/schema'
import { AppError } from '../lib/errors'
import { getSettings, trialSecondsSql } from './settings'

// Gói Premium (F16), mô hình freemium:
// - Miễn phí: tạo tối đa `freeDeckLimit` bộ từ, học / ôn flashcard không giới hạn.
// - Premium: AI (F6), trắc nghiệm (F11), thêm bộ từ thư viện (F12), biểu đồ (F9), không giới hạn bộ từ.
// - Tài khoản mới được dùng thử Premium `trialMinutes` phút *thời gian sử dụng* (không phải tính
//   từ lúc đăng ký): frontend gửi heartbeat khi đang mở app, mỗi lần gọi tính năng Premium cũng
//   được tính.
// Giá, số ngày, thời gian dùng thử, giới hạn bộ từ là cấu hình runtime (src/services/settings.ts, F18).
// Đổi thời gian dùng thử áp dụng cho mọi tài khoản (số giây đã dùng được giữ nguyên).

/** Hai nhịp cách nhau quá khoảng này thì coi là đã rời app: không tính khoảng nghỉ */
const MAX_BEAT_GAP_SECONDS = 120
/** Mỗi nhịp tính tối đa chừng này giây (frontend gửi mỗi 30 giây) */
const MAX_SECONDS_PER_BEAT = 60

export const isPremiumSql = sql<boolean>`coalesce(${users.premiumUntil} > now(), false)`
export const trialSecondsLeftSql = sql<number>`greatest(0, ${trialSecondsSql} - ${users.trialUsedSeconds})::int`
export const hasOnboardedSql = sql<boolean>`exists (
  select 1 from ${learnerProfiles} where ${learnerProfiles.userId} = ${users.id}
)`

export type Access = {
  isPremium: boolean
  premiumUntil: Date | null
  trialSecondsLeft: number
}

type AccessState = Access & {
  hasOnboarded: boolean
}

async function getAccessState(db: Db, userId: string): Promise<AccessState> {
  const [row] = await db
    .select({
      isPremium: isPremiumSql,
      premiumUntil: users.premiumUntil,
      trialSecondsLeft: trialSecondsLeftSql,
      hasOnboarded: hasOnboardedSql,
    })
    .from(users)
    .where(eq(users.id, userId))
  return (
    row ?? {
      isPremium: false,
      premiumUntil: null,
      trialSecondsLeft: 0,
      hasOnboarded: false,
    }
  )
}

export async function getAccess(db: Db, userId: string): Promise<Access> {
  const { isPremium, premiumUntil, trialSecondsLeft } = await getAccessState(db, userId)
  return { isPremium, premiumUntil, trialSecondsLeft }
}

/**
 * Cộng thời gian dùng thử kể từ nhịp trước (nếu nhịp trước còn gần) rồi ghi nhịp mới.
 * Một câu UPDATE nên hai tab gửi cùng lúc cũng không bị cộng đôi quá nhiều; user Premium hoặc
 * đã hết thời gian dùng thử thì không đổi gì.
 */
export async function recordTrialUsage(db: Db, userId: string): Promise<Access> {
  await db
    .update(users)
    .set({
      trialUsedSeconds: sql`least(${trialSecondsSql}, ${users.trialUsedSeconds} + case
        when ${users.trialBeatAt} > now() - make_interval(secs => ${MAX_BEAT_GAP_SECONDS})
        then least(${MAX_SECONDS_PER_BEAT}, round(extract(epoch from now() - ${users.trialBeatAt})))::int
        else 0 end)`,
      trialBeatAt: sql`now()`,
    })
    .where(
      sql`${users.id} = ${userId}
        and not ${isPremiumSql}
        and ${hasOnboardedSql}
        and ${users.trialUsedSeconds} < ${trialSecondsSql}`,
    )
  return getAccess(db, userId)
}

export const premiumRequired = () =>
  new AppError(402, 'premium_required', 'This feature requires Memora Premium')

/** Premium hoặc đã onboarding & còn thời gian dùng thử (đồng thời tính giờ dùng thử); không thì 402. */
export async function assertPremiumAccess(db: Db, userId: string) {
  const access = await getAccessState(db, userId)
  if (access.isPremium) return
  if (access.hasOnboarded && access.trialSecondsLeft > 0) {
    await recordTrialUsage(db, userId)
    return
  }
  throw premiumRequired()
}

/** Gói miễn phí (hoặc chưa onboarding, chưa mua) chỉ được tạo tối đa `freeDeckLimit` bộ từ. */
export async function assertCanCreateDeck(db: Db, userId: string) {
  const access = await getAccessState(db, userId)
  if (access.isPremium || (access.hasOnboarded && access.trialSecondsLeft > 0)) return
  const [row] = await db.select({ n: count() }).from(decks).where(eq(decks.userId, userId))
  const { freeDeckLimit } = await getSettings(db)
  if ((row?.n ?? 0) >= freeDeckLimit) {
    throw new AppError(402, 'free_deck_limit', `The free plan allows up to ${freeDeckLimit} decks`)
  }
}
