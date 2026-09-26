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
