import { and, count, desc, eq, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { aiCache, aiGenerationLogs, users } from '../../db/schema'
import { notFound } from '../../lib/errors'
import { getSettings } from '../settings'
import { audit } from './audit'

// AI dưới góc nhìn quản trị (F18): kết quả đã cache (xóa kết quả sai để lần sau sinh lại), log
// từng lượt gọi, tổng hợp token và chi phí ước tính theo đơn giá trong cấu hình.

export const AI_TASKS = ['autofill', 'text_to_deck', 'difficulty'] as const
export type AiTaskName = (typeof AI_TASKS)[number]

export async function listAiCache(
  db: Db,
  opts: { task?: AiTaskName; q?: string; page: number; limit: number },
) {
  const conditions: SQL[] = []
  if (opts.task) conditions.push(eq(aiCache.task, opts.task))
  // Tìm trong nội dung kết quả (vd một từ trong autofill)
  if (opts.q) {
    conditions.push(
      sql`${aiCache.response}::text ilike ${`%${opts.q.replace(/[\\%_]/g, '\\$&')}%`}`,
    )
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined
  const [items, [total]] = await Promise.all([
    db
      .select({
        inputHash: aiCache.inputHash,
        task: aiCache.task,
        response: aiCache.response,
        createdAt: aiCache.createdAt,
      })
      .from(aiCache)
      .where(where)
      .orderBy(desc(aiCache.createdAt))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(aiCache).where(where),
  ])
  return { items, total: total?.n ?? 0, page: opts.page, limit: opts.limit }
}

export async function deleteAiCacheEntry(db: Db, adminId: string, inputHash: string) {
  const [entry] = await db
    .select({ task: aiCache.task, response: aiCache.response })
    .from(aiCache)
    .where(eq(aiCache.inputHash, inputHash))
  if (!entry) throw notFound('Cache entry')
  await db.transaction(async (tx) => {
    await tx.delete(aiCache).where(eq(aiCache.inputHash, inputHash))
    await audit(
      tx,
      adminId,
      'ai_cache.delete',
      { type: 'ai_cache', id: inputHash },
      {
        task: entry.task,
        // Lưu bản rút gọn để biết đã xóa gì
        preview: JSON.stringify(entry.response).slice(0, 300),
      },
    )
  })
}

export async function listAiLogs(
  db: Db,
  opts: { task?: AiTaskName; status?: 'success' | 'cached' | 'error'; page: number; limit: number },
) {
  const conditions: SQL[] = []
  if (opts.task) conditions.push(eq(aiGenerationLogs.task, opts.task))
  if (opts.status) conditions.push(eq(aiGenerationLogs.status, opts.status))
  const where = conditions.length > 0 ? and(...conditions) : undefined
  const [items, [total]] = await Promise.all([
    db
      .select({
        id: aiGenerationLogs.id,
        task: aiGenerationLogs.task,
        status: aiGenerationLogs.status,
        model: aiGenerationLogs.model,
        tokensIn: aiGenerationLogs.tokensIn,
        tokensOut: aiGenerationLogs.tokensOut,
        latencyMs: aiGenerationLogs.latencyMs,
        error: aiGenerationLogs.error,
        createdAt: aiGenerationLogs.createdAt,
        userId: aiGenerationLogs.userId,
        userEmail: users.email,
      })
      .from(aiGenerationLogs)
      .leftJoin(users, eq(users.id, aiGenerationLogs.userId))
      .where(where)
      .orderBy(desc(aiGenerationLogs.createdAt), desc(aiGenerationLogs.id))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(aiGenerationLogs).where(where),
  ])
  return { items, total: total?.n ?? 0, page: opts.page, limit: opts.limit }
}

/** Tổng hợp theo tác vụ trong `days` ngày, kèm chi phí ước tính (USD) theo đơn giá cấu hình */
export async function getAiSummary(db: Db, days: number) {
  const [rows, settings] = await Promise.all([
    db
      .select({
        task: aiGenerationLogs.task,
        calls: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} <> 'cached'))::int`,
        cached: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} = 'cached'))::int`,
        errors: sql<number>`(count(*) filter (where ${aiGenerationLogs.status} = 'error'))::int`,
        tokensIn: sql<number>`coalesce(sum(${aiGenerationLogs.tokensIn}), 0)::int`,
        tokensOut: sql<number>`coalesce(sum(${aiGenerationLogs.tokensOut}), 0)::int`,
        avgLatencyMs: sql<
          number | null
        >`round(avg(${aiGenerationLogs.latencyMs}) filter (where ${aiGenerationLogs.status} = 'success'))::int`,
      })
      .from(aiGenerationLogs)
      .where(sql`${aiGenerationLogs.createdAt} >= now() - make_interval(days => ${days})`)
      .groupBy(aiGenerationLogs.task),
    getSettings(db),
  ])
  const priced = settings.aiInputPricePerMillion > 0 || settings.aiOutputPricePerMillion > 0
  const cost = (tokensIn: number, tokensOut: number) =>
    priced
      ? (tokensIn / 1e6) * settings.aiInputPricePerMillion +
        (tokensOut / 1e6) * settings.aiOutputPricePerMillion
      : null
  const tasks = AI_TASKS.map((task) => {
    const row = rows.find((r) => r.task === task)
    const base = row ?? {
      task,
      calls: 0,
      cached: 0,
      errors: 0,
      tokensIn: 0,
      tokensOut: 0,
      avgLatencyMs: null,
    }
    return { ...base, costUsd: cost(base.tokensIn, base.tokensOut) }
  })
  const totalIn = tasks.reduce((n, t) => n + t.tokensIn, 0)
  const totalOut = tasks.reduce((n, t) => n + t.tokensOut, 0)
  return {
    days,
    tasks,
    total: {
      calls: tasks.reduce((n, t) => n + t.calls, 0),
      errors: tasks.reduce((n, t) => n + t.errors, 0),
      tokensIn: totalIn,
      tokensOut: totalOut,
      costUsd: cost(totalIn, totalOut),
    },
    pricing: {
      inputPerMillion: settings.aiInputPricePerMillion,
      outputPerMillion: settings.aiOutputPricePerMillion,
    },
  }
}
