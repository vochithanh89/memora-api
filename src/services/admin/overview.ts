import { sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { aiGenerationLogs, payments, reviewLogs, users } from '../../db/schema'
import { trialSecondsSql } from '../settings'

// Số liệu toàn hệ thống cho trang Tổng quan của admin (F18). Mốc "hôm nay" / "tháng này" theo
// múi giờ của admin đang xem. Mọi số liệu tính bằng SQL aggregate.

/** 0 giờ ngày đầu tháng hiện tại (múi giờ `tz`), dạng timestamptz */
const startOfMonthSql = (tz: string, monthsAgo = 0) =>
  sql`(date_trunc('month', now() at time zone ${tz}) - make_interval(months => ${monthsAgo})) at time zone ${tz}`
const startOfDaySql = (tz: string) =>
  sql`date_trunc('day', now() at time zone ${tz}) at time zone ${tz}`

export async function getAdminOverview(db: Db, tz: string) {
  const [[u], [active], [revenue], [ai], placement] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)::int`,
        new7: sql<number>`(count(*) filter (where ${users.createdAt} >= now() - interval '7 days'))::int`,
        new30: sql<number>`(count(*) filter (where ${users.createdAt} >= now() - interval '30 days'))::int`,
        verified: sql<number>`(count(*) filter (where ${users.emailVerifiedAt} is not null))::int`,
        locked: sql<number>`(count(*) filter (where ${users.lockedAt} is not null))::int`,
        premium: sql<number>`(count(*) filter (where ${users.premiumUntil} > now()))::int`,
        // Chưa có Premium, còn thời gian dùng thử
        trial: sql<number>`(count(*) filter (where coalesce(${users.premiumUntil} <= now(), true) and ${users.trialUsedSeconds} < ${trialSecondsSql}))::int`,
      })
      .from(users),
    // Người học có ít nhất một lượt ôn trong 24 giờ / 7 ngày / 30 ngày qua
    db
      .select({
        day: sql<number>`(count(distinct ${reviewLogs.userId}) filter (where ${reviewLogs.reviewedAt} >= now() - interval '1 day'))::int`,
        week: sql<number>`(count(distinct ${reviewLogs.userId}) filter (where ${reviewLogs.reviewedAt} >= now() - interval '7 days'))::int`,
        month: sql<number>`count(distinct ${reviewLogs.userId})::int`,
      })
      .from(reviewLogs)
      .where(sql`${reviewLogs.reviewedAt} >= now() - interval '30 days'`),
    db
      .select({
        thisMonth: sql<number>`coalesce(sum(${payments.amount}) filter (where ${payments.paidAt} >= ${startOfMonthSql(tz)}), 0)::int`,
        lastMonth: sql<number>`coalesce(sum(${payments.amount}) filter (where ${payments.paidAt} >= ${startOfMonthSql(tz, 1)} and ${payments.paidAt} < ${startOfMonthSql(tz)}), 0)::int`,
        total: sql<number>`coalesce(sum(${payments.amount}), 0)::bigint`,
        paidThisMonth: sql<number>`(count(*) filter (where ${payments.paidAt} >= ${startOfMonthSql(tz)}))::int`,
      })
      .from(payments)
      .where(sql`${payments.status} = 'paid'`),
    db
      .select({
        calls: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} <> 'cached'))::int`,
        cached: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} = 'cached'))::int`,
        errors: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} = 'error'))::int`,
        tokens: sql<number>`coalesce(sum(coalesce(${aiGenerationLogs.tokensIn}, 0) + coalesce(${aiGenerationLogs.tokensOut}, 0)), 0)::int`,
      })
      .from(aiGenerationLogs)
      .where(sql`${aiGenerationLogs.createdAt} >= ${startOfDaySql(tz)}`),
    // Phân bố trình độ theo lần kiểm tra trình độ gần nhất của mỗi người (F14)
    db
      .execute<{ level: string; count: number }>(
        sql`select level, count(*)::int as count from (
          select distinct on (user_id) level from placement_results
          order by user_id, created_at desc
        ) latest group by level order by level`,
      )
      .then((r) => r.rows),
  ])

  return {
    users: u!,
    activeLearners: active!,
    // `total` là bigint → pg trả chuỗi
    revenue: { ...revenue!, total: Number(revenue!.total) },
    aiToday: ai!,
    placement,
  }
}

/**
 * Theo từng ngày (múi giờ `tz`) trong `days` ngày gần nhất, kể cả ngày trống: số đăng ký mới,
 * số người học có ôn, doanh thu.
 */
export async function getAdminTimeline(db: Db, tz: string, days: number) {
  const { rows } = await db.execute<{
    date: string
    signups: number
    activeLearners: number
    revenue: number
  }>(sql`
    with bounds as (
      select (now() at time zone ${tz})::date as today
    ),
    calendar as (
      select generate_series(today - (${days}::int - 1), today, interval '1 day')::date as day
      from bounds
    ),
    since as (
      select ((select today from bounds) - (${days}::int - 1))::timestamp at time zone ${tz} as at
    ),
    signups as (
      select (created_at at time zone ${tz})::date as day, count(*)::int as n
      from ${users} where created_at >= (select at from since) group by 1
    ),
    learners as (
      select (reviewed_at at time zone ${tz})::date as day, count(distinct user_id)::int as n
      from ${reviewLogs} where reviewed_at >= (select at from since) group by 1
    ),
    revenue as (
      select (paid_at at time zone ${tz})::date as day, sum(amount)::int as n
      from ${payments} where status = 'paid' and paid_at >= (select at from since) group by 1
    )
    select
      to_char(c.day, 'YYYY-MM-DD') as "date",
      coalesce(s.n, 0) as "signups",
      coalesce(l.n, 0) as "activeLearners",
      coalesce(r.n, 0) as "revenue"
    from calendar c
    left join signups s on s.day = c.day
    left join learners l on l.day = c.day
    left join revenue r on r.day = c.day
    order by c.day
  `)
  return { days: rows }
}
