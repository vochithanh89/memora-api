import { and, eq, gte, lte, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { decks, reviewLogs, studyProgress, users } from '../db/schema'
import { notFound } from '../lib/errors'
import { startOfTodaySql } from './study'

/**
 * Số ngày học liên tiếp tính tới hôm nay (hoặc hôm qua, nếu hôm nay chưa học).
 * `days` là các ngày có học (YYYY-MM-DD theo múi giờ user), sắp xếp giảm dần.
 */
export function computeStreak(days: string[], today: string): number {
  if (days.length === 0) return 0
  const toTime = (d: string) => Date.parse(`${d}T00:00:00Z`)
  const DAY = 24 * 60 * 60 * 1000
  const gap = (toTime(today) - toTime(days[0]!)) / DAY
  if (gap > 1) return 0

  let streak = 1
  for (let i = 1; i < days.length; i++) {
    if ((toTime(days[i - 1]!) - toTime(days[i]!)) / DAY !== 1) break
    streak++
  }
  return streak
}

/** Số liệu tổng quan cho dashboard (tiến độ cơ bản — yêu cầu bắt buộc của đề tài). */
export async function getOverview(db: Db, userId: string) {
  const [user] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
  if (!user) throw notFound('User')
  const tz = user.timezone
  const localDate = (column: typeof reviewLogs.reviewedAt) =>
    sql<string>`to_char(${column} at time zone ${tz}, 'YYYY-MM-DD')`

  const [[cardsRow], [progressRow], [reviewsRow], dayRows, [todayRow]] = await Promise.all([
    db
      .select({
        totalCards: sql<number>`cast(coalesce(sum(${decks.cardCount}), 0) as int)`,
        deckCount: sql<number>`cast(count(*) as int)`,
      })
      .from(decks)
      .where(eq(decks.userId, userId)),
    db
      .select({
        learned: sql<number>`cast(count(*) as int)`,
        mastered: sql<number>`cast(count(*) filter (where ${studyProgress.streak} >= 1) as int)`,
        due: sql<number>`cast(count(*) filter (where ${studyProgress.dueAt} <= now()) as int)`,
      })
      .from(studyProgress)
      .where(eq(studyProgress.userId, userId)),
    db
      .select({
        total: sql<number>`cast(count(*) as int)`,
        recalled: sql<number>`cast(count(*) filter (where ${reviewLogs.recalled}) as int)`,
        today: sql<number>`cast(count(*) filter (where ${reviewLogs.reviewedAt} >= ${startOfTodaySql(tz)}) as int)`,
      })
      .from(reviewLogs)
      .where(eq(reviewLogs.userId, userId)),
    db
      .selectDistinct({ day: localDate(reviewLogs.reviewedAt) })
      .from(reviewLogs)
      .where(
        and(
          eq(reviewLogs.userId, userId),
          gte(reviewLogs.reviewedAt, sql`now() - interval '400 days'`),
          lte(reviewLogs.reviewedAt, sql`now()`),
        ),
      )
      .orderBy(sql`1 desc`),
    db
      .execute<{ today: string }>(
        sql`select to_char(now() at time zone ${tz}, 'YYYY-MM-DD') as today`,
      )
      .then((r) => r.rows),
  ])

  const totalCards = cardsRow?.totalCards ?? 0
  const learned = progressRow?.learned ?? 0
  const totalReviews = reviewsRow?.total ?? 0
  return {
    deckCount: cardsRow?.deckCount ?? 0,
    totalCards,
    learned,
    mastered: progressRow?.mastered ?? 0,
    new: Math.max(0, totalCards - learned),
    due: progressRow?.due ?? 0,
    totalReviews,
    reviewsToday: reviewsRow?.today ?? 0,
    // Tỉ lệ lượt ôn trả lời "đã nhớ" trên tổng số lượt ôn; null khi chưa ôn lần nào
    accuracy: totalReviews > 0 ? (reviewsRow?.recalled ?? 0) / totalReviews : null,
    streakDays: computeStreak(
      dayRows.map((r) => r.day),
      todayRow?.today ?? new Date().toISOString().slice(0, 10),
    ),
  }
}

async function userTimezone(db: Db, userId: string) {
  const [user] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
  if (!user) throw notFound('User')
  return user.timezone
}

/**
 * Lượt ôn theo từng ngày (múi giờ của user) trong `days` ngày gần nhất, kể cả hôm nay. Ngày không
 * học vẫn có dòng với giá trị 0, để biểu đồ không bị hụt ngày.
 */
export async function getTimeline(db: Db, userId: string, days: number) {
  const tz = await userTimezone(db, userId)
  const { rows } = await db.execute<{
    date: string
    reviews: number
    recalled: number
    newCards: number
  }>(sql`
    with bounds as (
      select (now() at time zone ${tz})::date as today
    ),
    calendar as (
      select generate_series(today - (${days}::int - 1), today, interval '1 day')::date as day
      from bounds
    )
    select
      to_char(c.day, 'YYYY-MM-DD') as "date",
      count(r.id)::int as "reviews",
      count(r.id) filter (where r.recalled)::int as "recalled",
      count(r.id) filter (where r.delta_days is null)::int as "newCards"
    from calendar c
    left join ${reviewLogs} r
      on r.user_id = ${userId}
      -- Lọc theo khoảng thời gian trước để dùng được index (user_id, reviewed_at)
      and r.reviewed_at >= ((select today from bounds) - (${days}::int - 1))::timestamp at time zone ${tz}
      and (r.reviewed_at at time zone ${tz})::date = c.day
    group by c.day
    order by c.day
  `)
  return { days: rows }
}

/** Nhóm theo khoảng cách từ lần ôn trước (ngày): [từ, tới) */
export const FORGETTING_BUCKETS = [
  { label: 'Trong ngày', from: 0, to: 1 },
  { label: '1 ngày', from: 1, to: 2 },
  { label: '2–3 ngày', from: 2, to: 4 },
  { label: '4–7 ngày', from: 4, to: 8 },
  { label: '1–2 tuần', from: 8, to: 15 },
  { label: '2–4 tuần', from: 15, to: 31 },
  { label: 'Trên 1 tháng', from: 31, to: null },
] as const

/**
 * Đường cong quên thực tế: tỉ lệ nhớ đúng theo khoảng cách từ lần ôn trước. Chỉ tính lượt ôn
 * flashcard không phải lần đầu (trắc nghiệm có 25% đoán trúng nên bỏ ra), trong `days` ngày gần nhất.
 */
export async function getForgettingCurve(db: Db, userId: string, days: number) {
  const bucketCase = sql.join(
    FORGETTING_BUCKETS.map((b, i) =>
      b.to === null
        ? sql`when ${reviewLogs.deltaDays} >= ${b.from} then ${i}`
        : sql`when ${reviewLogs.deltaDays} < ${b.to} then ${i}`,
    ),
    sql` `,
  )
  const { rows } = await db.execute<{ bucket: number; reviews: number; recalled: number }>(sql`
    select (case ${bucketCase} end)::int as "bucket",
      count(*)::int as "reviews",
      count(*) filter (where ${reviewLogs.recalled})::int as "recalled"
    from ${reviewLogs}
    where ${reviewLogs.userId} = ${userId}
      and ${reviewLogs.deltaDays} is not null
      and ${reviewLogs.source} = 'flashcard'
      and ${reviewLogs.reviewedAt} >= now() - make_interval(days => ${days}::int)
    group by 1
  `)
  const byBucket = new Map(rows.map((r) => [r.bucket, r]))
  return {
    buckets: FORGETTING_BUCKETS.map((b, i) => {
      const row = byBucket.get(i)
      const reviews = row?.reviews ?? 0
      return {
        label: b.label,
        fromDays: b.from,
        toDays: b.to,
        reviews,
        // null khi nhóm chưa có lượt ôn nào (khác với tỉ lệ 0%)
        recallRate: reviews > 0 ? (row?.recalled ?? 0) / reviews : null,
      }
    }),
  }
}
