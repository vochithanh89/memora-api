import { sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { adminEmails } from '../../middlewares/auth'
import { REQUIRED_CONFIG } from '../../routes/health'
import { vnpayConfig } from '../billing'

// Trạng thái hệ thống cho trang quản trị (F18, đợt 3). Chỉ trả tên biến còn thiếu và cờ đã cấu
// hình hay chưa, không bao giờ trả giá trị của secret.

export async function getSystemStatus(db: Db, env: Env) {
  const started = Date.now()
  let database: { ok: boolean; latencyMs: number; version: string | null; error?: string }
  try {
    const { rows } = await db.execute<{ version: string }>(sql`select version() as version`)
    database = {
      ok: true,
      latencyMs: Date.now() - started,
      version: rows[0]?.version.split(',')[0] ?? null,
    }
  } catch (err) {
    database = {
      ok: false,
      latencyMs: Date.now() - started,
      version: null,
      error: err instanceof Error ? err.message : 'unknown',
    }
  }

  // Số dòng ước tính của các bảng chính (pg_class.reltuples: nhanh, không quét bảng)
  const { rows: tables } = database.ok
    ? await db.execute<{ table: string; rows: number }>(sql`
        select relname as "table", greatest(reltuples, 0)::bigint::int as "rows"
        from pg_class
        where relkind = 'r' and relnamespace = 'public'::regnamespace
          and relname in ('users', 'decks', 'cards', 'review_logs', 'study_progress',
            'library_decks', 'library_cards', 'word_difficulty', 'ai_cache',
            'ai_generation_logs', 'payments', 'admin_audit_logs')
        order by relname
      `)
    : { rows: [] }

  const vnpay = vnpayConfig(env)
  return {
    env: env.APP_ENV,
    database,
    config: {
      // Thiếu thì app chạy sai (không ký được token, link trong email hỏng…)
      missing: REQUIRED_CONFIG.filter((key) => !env[key]),
    },
    integrations: {
      gemini: { configured: !!env.LLM_API_KEY, model: env.LLM_MODEL },
      resend: { configured: !!env.RESEND_API_KEY, from: env.EMAIL_FROM || null },
      google: { configured: !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET },
      vnpay: {
        configured: vnpay !== null,
        sandbox: vnpay?.paymentUrl.includes('sandbox') ?? false,
      },
    },
    appUrl: env.APP_URL || null,
    adminEmails: adminEmails(env),
    tables,
  }
}
