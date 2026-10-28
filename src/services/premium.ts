import { count, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { decks, users } from '../db/schema'
import { AppError } from '../lib/errors'

// Gói Premium (F16), mô hình freemium:
// - Miễn phí: tạo tối đa FREE_DECK_LIMIT bộ từ, học / ôn flashcard không giới hạn.
// - Premium: AI (F6), trắc nghiệm (F11), thêm bộ từ thư viện (F12), biểu đồ (F9), không giới hạn bộ từ.
// - Tài khoản mới được dùng thử Premium TRIAL_SECONDS giây *thời gian sử dụng* (không phải 10 phút
//   đồng hồ kể từ lúc đăng ký): frontend gửi heartbeat khi đang mở app, mỗi lần gọi tính năng
//   Premium cũng được tính.

export const TRIAL_SECONDS = 600
export const FREE_DECK_LIMIT = 3
export const PREMIUM_PRICE_VND = 99_000
export const PREMIUM_DAYS_PER_MONTH = 30

/** Hai nhịp cách nhau quá khoảng này thì coi là đã rời app: không tính khoảng nghỉ */
const MAX_BEAT_GAP_SECONDS = 120
/** Mỗi nhịp tính tối đa chừng này giây (frontend gửi mỗi 30 giây) */
const MAX_SECONDS_PER_BEAT = 60

export const isPremiumSql = sql<boolean>`coalesce(${users.premiumUntil} > now(), false)`
export const trialSecondsLeftSql = sql<number>`greatest(0, ${TRIAL_SECONDS} - ${users.trialUsedSeconds})::int`

export type Access = {
  isPremium: boolean
  premiumUntil: Date | null
  trialSecondsLeft: number
}

export async function getAccess(db: Db, userId: string): Promise<Access> {
  const [row] = await db
    .select({
      isPremium: isPremiumSql,
      premiumUntil: users.premiumUntil,
      trialSecondsLeft: trialSecondsLeftSql,
    })
    .from(users)
    .where(eq(users.id, userId))
  return row ?? { isPremium: false, premiumUntil: null, trialSecondsLeft: 0 }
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
      trialUsedSeconds: sql`least(${TRIAL_SECONDS}, ${users.trialUsedSeconds} + case
        when ${users.trialBeatAt} > now() - make_interval(secs => ${MAX_BEAT_GAP_SECONDS})
        then least(${MAX_SECONDS_PER_BEAT}, round(extract(epoch from now() - ${users.trialBeatAt})))::int
        else 0 end)`,
      trialBeatAt: sql`now()`,
    })
    .where(
      sql`${users.id} = ${userId}
        and not ${isPremiumSql}
        and ${users.trialUsedSeconds} < ${TRIAL_SECONDS}`,
    )
  return getAccess(db, userId)
}

export const premiumRequired = () =>
  new AppError(402, 'premium_required', 'This feature requires Memora Premium')

/** Premium hoặc còn thời gian dùng thử (đồng thời tính giờ dùng thử); không thì 402. */
export async function assertPremiumAccess(db: Db, userId: string) {
  const access = await getAccess(db, userId)
  if (access.isPremium) return
  if (access.trialSecondsLeft > 0) {
    await recordTrialUsage(db, userId)
    return
  }
  throw premiumRequired()
}

/** Gói miễn phí (hết dùng thử, chưa mua) chỉ được tạo tối đa FREE_DECK_LIMIT bộ từ. */
export async function assertCanCreateDeck(db: Db, userId: string) {
  const access = await getAccess(db, userId)
  if (access.isPremium || access.trialSecondsLeft > 0) return
  const [row] = await db.select({ n: count() }).from(decks).where(eq(decks.userId, userId))
  if ((row?.n ?? 0) >= FREE_DECK_LIMIT) {
    throw new AppError(
      402,
      'free_deck_limit',
      `The free plan allows up to ${FREE_DECK_LIMIT} decks`,
    )
  }
}
