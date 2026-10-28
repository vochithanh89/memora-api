import { and, count, desc, eq, gte, ilike, lt, or, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { payments, users } from '../../db/schema'
import { toCsv } from '../../lib/csv'

// Thống kê doanh thu và danh sách giao dịch (F18). Chỉ đơn `paid` mới tính doanh thu. Đơn
// `pending` quá thời hạn thanh toán của VNPay (15 phút) hiển thị là `expired`.

const PAYMENT_EXPIRY = sql`interval '15 minutes'`

const displayStatusSql = sql<'pending' | 'paid' | 'failed' | 'expired'>`case
  when ${payments.status} = 'pending' and ${payments.createdAt} < now() - ${PAYMENT_EXPIRY} then 'expired'
  else ${payments.status}::text end`

export const PAYMENT_FILTERS = ['paid', 'failed', 'pending', 'expired'] as const
export type PaymentFilter = (typeof PAYMENT_FILTERS)[number]

/** Tổng hợp doanh thu trong `days` ngày gần nhất (múi giờ `tz`) và theo từng ngày */
export async function getRevenue(db: Db, tz: string, days: number) {
  const since = sql`((now() at time zone ${tz})::date - (${days}::int - 1))::timestamp at time zone ${tz}`

  const [[summary], [conversion], timeline, expiring, [activePremium]] = await Promise.all([
    db
      .select({
        revenue: sql<number>`coalesce(sum(${payments.amount}) filter (where ${payments.status} = 'paid'), 0)::int`,
        paid: sql<number>`(count(*) filter (where ${payments.status} = 'paid'))::int`,
        failed: sql<number>`(count(*) filter (where ${payments.status} = 'failed'))::int`,
        // Hủy trên trang VNPay (mã 24) là một dạng thất bại, tách riêng để biết người dùng bỏ ngang
        cancelled: sql<number>`(count(*) filter (where ${payments.status} = 'failed' and ${payments.responseCode} = '24'))::int`,
        expired: sql<number>`(count(*) filter (where ${displayStatusSql} = 'expired'))::int`,
        payers: sql<number>`(count(distinct ${payments.userId}) filter (where ${payments.status} = 'paid'))::int`,
        // Đơn paid là lần trả tiền đầu tiên của user đó. Ghi rõ "payments"."…": trong subquery,
        // Drizzle render `${payments.userId}` thành "user_id" và sẽ bị hiểu là cột của p2.
        firstTime: sql<number>`(count(*) filter (where ${payments.status} = 'paid' and not exists (
          select 1 from payments p2
          where p2.user_id = "payments"."user_id" and p2.status = 'paid'
            and p2.paid_at < "payments"."paid_at"
        )))::int`,
      })
      .from(payments)
      .where(gte(payments.createdAt, since)),
    // User đăng ký trong kỳ đã trả tiền ít nhất một lần
    db
      .select({
        signups: sql<number>`count(*)::int`,
        converted: sql<number>`(count(*) filter (where exists (
          select 1 from payments p where p.user_id = "users"."id" and p.status = 'paid'
        )))::int`,
      })
      .from(users)
      .where(gte(users.createdAt, since)),
    db
      .execute<{ date: string; revenue: number; paid: number; failed: number }>(
        sql`
        with bounds as (select (now() at time zone ${tz})::date as today),
        calendar as (
          select generate_series(today - (${days}::int - 1), today, interval '1 day')::date as day
          from bounds
        ),
        daily as (
          select
            (coalesce(paid_at, created_at) at time zone ${tz})::date as day,
            coalesce(sum(amount) filter (where status = 'paid'), 0)::int as revenue,
            (count(*) filter (where status = 'paid'))::int as paid,
            (count(*) filter (where status = 'failed'))::int as failed
          from ${payments}
          where created_at >= ${since}
          group by 1
        )
        select to_char(c.day, 'YYYY-MM-DD') as "date",
          coalesce(d.revenue, 0) as "revenue", coalesce(d.paid, 0) as "paid",
          coalesce(d.failed, 0) as "failed"
        from calendar c left join daily d on d.day = c.day
        order by c.day
      `,
      )
      .then((r) => r.rows),
    // Premium hết hạn trong 7 ngày tới: nhắc gia hạn
    db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        premiumUntil: users.premiumUntil,
      })
      .from(users)
      .where(
        sql`${users.premiumUntil} > now() and ${users.premiumUntil} <= now() + interval '7 days'`,
      )
      .orderBy(users.premiumUntil)
      .limit(20),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(users)
      .where(sql`${users.premiumUntil} > now()`),
  ])

  const s = summary!
  return {
    days,
    summary: {
      ...s,
      renewals: s.paid - s.firstTime,
      // Doanh thu trung bình trên mỗi người trả tiền
      arppu: s.payers > 0 ? Math.round(s.revenue / s.payers) : null,
      successRate: s.paid + s.failed > 0 ? s.paid / (s.paid + s.failed) : null,
      activePremium: activePremium?.n ?? 0,
      signups: conversion!.signups,
      converted: conversion!.converted,
      conversionRate: conversion!.signups > 0 ? conversion!.converted / conversion!.signups : null,
    },
    timeline,
    expiringSoon: expiring,
  }
}

type PaymentQuery = {
  status?: PaymentFilter
  q?: string
  /** YYYY-MM-DD theo múi giờ `tz`, tính cả hai đầu */
  from?: string
  to?: string
}

function paymentConditions(tz: string, opts: PaymentQuery) {
  const conditions: SQL[] = []
  if (opts.status) conditions.push(sql`${displayStatusSql} = ${opts.status}`)
  if (opts.q) {
    const pattern = `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`
    conditions.push(or(ilike(users.email, pattern), ilike(payments.txnRef, pattern))!)
  }
  if (opts.from)
    conditions.push(gte(payments.createdAt, sql`${opts.from}::date::timestamp at time zone ${tz}`))
  if (opts.to) {
    conditions.push(
      lt(payments.createdAt, sql`(${opts.to}::date + 1)::timestamp at time zone ${tz}`),
    )
  }
  return conditions.length > 0 ? and(...conditions) : undefined
}

const paymentListColumns = {
  id: payments.id,
  txnRef: payments.txnRef,
  amount: payments.amount,
  months: payments.months,
  status: displayStatusSql,
  responseCode: payments.responseCode,
  transactionNo: payments.transactionNo,
  bankCode: payments.bankCode,
  createdAt: payments.createdAt,
  paidAt: payments.paidAt,
  userId: payments.userId,
  // null: user đã bị xóa
  userEmail: users.email,
  userName: users.name,
}

export async function listPayments(
  db: Db,
  tz: string,
  opts: PaymentQuery & { page: number; limit: number },
) {
  const where = paymentConditions(tz, opts)
  const [items, [total]] = await Promise.all([
    db
      .select(paymentListColumns)
      .from(payments)
      .leftJoin(users, eq(users.id, payments.userId))
      .where(where)
      .orderBy(desc(payments.createdAt))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db
      .select({ n: count() })
      .from(payments)
      .leftJoin(users, eq(users.id, payments.userId))
      .where(where),
  ])
  return { items, total: total?.n ?? 0, page: opts.page, limit: opts.limit }
}

/** Tối đa số dòng mỗi lần xuất CSV */
export const EXPORT_MAX_ROWS = 10_000

export async function exportPaymentsCsv(db: Db, tz: string, opts: PaymentQuery) {
  const rows = await db
    .select(paymentListColumns)
    .from(payments)
    .leftJoin(users, eq(users.id, payments.userId))
    .where(paymentConditions(tz, opts))
    .orderBy(desc(payments.createdAt))
    .limit(EXPORT_MAX_ROWS)

  const time = (d: Date | null) =>
    d
      ? new Intl.DateTimeFormat('sv-SE', {
          timeZone: tz,
          dateStyle: 'short',
          timeStyle: 'medium',
        }).format(d)
      : ''
  return toCsv([
    [
      'txn_ref',
      'created_at',
      'paid_at',
      'status',
      'amount_vnd',
      'months',
      'response_code',
      'transaction_no',
      'bank_code',
      'user_email',
      'user_name',
    ],
    ...rows.map((p) => [
      p.txnRef,
      time(p.createdAt),
      time(p.paidAt),
      p.status,
      p.amount,
      p.months,
      p.responseCode,
      p.transactionNo,
      p.bankCode,
      p.userEmail,
      p.userName,
    ]),
  ])
}
