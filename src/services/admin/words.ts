import { and, asc, count, desc, eq, ilike, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { cards, reviewLogs, wordDifficulty } from '../../db/schema'
import { notFound } from '../../lib/errors'
import type { Level } from '../../lib/schemas'
import { normalizeWord } from '../cards'
import { rescoreWord } from '../difficulty'
import { audit } from './audit'

// Độ khó của từ (F17) dưới góc nhìn quản trị (F18, đợt 2): tìm, sửa tay, chấm lại, và thống kê
// từ hay bị quên. `word_difficulty` dùng chung cho mọi người học (khóa: từ đã chuẩn hóa + ngôn ngữ).

const LANGUAGE = 'en'

const wordColumns = {
  word: wordDifficulty.word,
  score: wordDifficulty.score,
  cefrLevel: wordDifficulty.cefrLevel,
  source: wordDifficulty.source,
  model: wordDifficulty.model,
  updatedAt: wordDifficulty.updatedAt,
  // Số thẻ (của mọi người học) đang dùng từ này
  cardCount: sql<number>`(select count(*)::int from cards where cards.word_normalized = "word_difficulty"."word")`,
}

export type WordSort = 'word' | 'score_desc' | 'score_asc' | 'updated'

export async function listWords(
  db: Db,
  opts: {
    q?: string
    level?: Level
    source?: 'ai' | 'manual'
    sort: WordSort
    page: number
    limit: number
  },
) {
  const conditions: SQL[] = [eq(wordDifficulty.language, LANGUAGE)]
  if (opts.q) {
    conditions.push(ilike(wordDifficulty.word, `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`))
  }
  if (opts.level) conditions.push(eq(wordDifficulty.cefrLevel, opts.level))
  if (opts.source) conditions.push(eq(wordDifficulty.source, opts.source))
  const where = and(...conditions)
  const orderBy = {
    word: [asc(wordDifficulty.word)],
    score_desc: [desc(wordDifficulty.score), asc(wordDifficulty.word)],
    score_asc: [asc(wordDifficulty.score), asc(wordDifficulty.word)],
    updated: [desc(wordDifficulty.updatedAt), asc(wordDifficulty.word)],
  }[opts.sort]

  const [items, [total], distribution] = await Promise.all([
    db
      .select(wordColumns)
      .from(wordDifficulty)
      .where(where)
      .orderBy(...orderBy)
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(wordDifficulty).where(where),
    // Phân bố điểm 1–10 của toàn bộ từ (không theo bộ lọc)
    db
      .select({ score: wordDifficulty.score, count: sql<number>`count(*)::int` })
      .from(wordDifficulty)
      .where(eq(wordDifficulty.language, LANGUAGE))
      .groupBy(wordDifficulty.score)
      .orderBy(wordDifficulty.score),
  ])
  return { items, total: total?.n ?? 0, page: opts.page, limit: opts.limit, distribution }
}

async function getWord(db: Db, word: string) {
  const [row] = await db
    .select(wordColumns)
    .from(wordDifficulty)
    .where(and(eq(wordDifficulty.word, word), eq(wordDifficulty.language, LANGUAGE)))
  return row ?? null
}

/** Sửa tay điểm / trình độ của một từ (thêm mới nếu AI chưa chấm). AI không chấm đè. */
export async function setWordDifficulty(
  db: Db,
  adminId: string,
  input: { word: string; score: number; cefrLevel: Level | null },
) {
  const word = normalizeWord(input.word)
  const before = await getWord(db, word)
  const values = {
    score: input.score,
    cefrLevel: input.cefrLevel,
    source: 'manual' as const,
    model: 'manual',
    updatedAt: new Date(),
  }
  await db.transaction(async (tx) => {
    await tx
      .insert(wordDifficulty)
      .values({ word, language: LANGUAGE, ...values })
      .onConflictDoUpdate({
        target: [wordDifficulty.word, wordDifficulty.language],
        set: values,
      })
    await audit(
      tx,
      adminId,
      'word.update',
      { type: 'word', id: word },
      {
        before: before && {
          score: before.score,
          cefrLevel: before.cefrLevel,
          source: before.source,
        },
        after: { score: input.score, cefrLevel: input.cefrLevel },
      },
    )
  })
  return (await getWord(db, word))!
}

/** Xóa điểm cũ rồi để AI chấm lại ngay (đồng bộ, một từ) */
export async function rescoreWordAdmin(db: Db, env: Env, adminId: string, rawWord: string) {
  const word = normalizeWord(rawWord)
  const before = await getWord(db, word)
  if (!before) throw notFound('Word')
  await rescoreWord(db, env, adminId, word)
  const after = await getWord(db, word)
  await audit(
    db,
    adminId,
    'word.rescore',
    { type: 'word', id: word },
    {
      before: { score: before.score, cefrLevel: before.cefrLevel, source: before.source },
      after: after && { score: after.score, cefrLevel: after.cefrLevel },
    },
  )
  return { word: after, scored: after !== null }
}

/**
 * Từ hay bị quên nhất trong `days` ngày: tỉ lệ lượt ôn "chưa nhớ" trên mọi người học, chỉ tính
 * lượt ôn không phải lần đầu (lần đầu chưa biết từ thì "quên" là đương nhiên), tối thiểu `minReviews`.
 */
export async function getForgottenWords(
  db: Db,
  opts: { days: number; minReviews: number; limit: number },
) {
  const rows = await db
    .select({
      word: cards.wordNormalized,
      reviews: sql<number>`count(*)::int`,
      lapses: sql<number>`(count(*) filter (where not ${reviewLogs.recalled}))::int`,
      learners: sql<number>`count(distinct ${reviewLogs.userId})::int`,
      score: sql<number | null>`max(${wordDifficulty.score})`,
      cefrLevel: sql<string | null>`max(${wordDifficulty.cefrLevel})`,
    })
    .from(reviewLogs)
    .innerJoin(cards, eq(cards.id, reviewLogs.cardId))
    .leftJoin(
      wordDifficulty,
      and(eq(wordDifficulty.word, cards.wordNormalized), eq(wordDifficulty.language, LANGUAGE)),
    )
    .where(
      and(
        sql`${reviewLogs.reviewedAt} >= now() - make_interval(days => ${opts.days})`,
        sql`${reviewLogs.deltaDays} is not null`,
      ),
    )
    .groupBy(cards.wordNormalized)
    .having(sql`count(*) >= ${opts.minReviews}`)
    .orderBy(
      sql`(count(*) filter (where not ${reviewLogs.recalled}))::float / count(*) desc`,
      desc(sql`count(*)`),
    )
    .limit(opts.limit)
  return { items: rows.map((r) => ({ ...r, lapseRate: r.lapses / r.reviews })) }
}
