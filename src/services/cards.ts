import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { cards, decks, studyProgress, wordDifficulty } from '../db/schema'
import { parseCsv } from '../lib/csv'
import { AppError, notFound } from '../lib/errors'
import { isUuid } from '../lib/ids'
import { cardInputSchema, type CardInput } from '../lib/schemas'
import { getOwnedDeck, refreshDeckCardCount } from './decks'
import { difficultyColumns, difficultyJoin } from './difficulty'

export type CardStatus = 'new' | 'learning' | 'mastered'

export type CardWithStatus = {
  id: string
  deckId: string
  word: string
  meaning: string
  ipa: string | null
  partOfSpeech: string | null
  example: string | null
  createdAt: Date
  updatedAt: Date
  status: CardStatus
  dueAt: Date | null
  /** Khả năng nhớ ước tính lúc này (0–1); null khi chưa học */
  recallProbability: number | null
  /** Độ khó 1–10 do AI chấm (F17); null khi chưa chấm */
  difficulty: number | null
  /** Cấp độ CEFR của từ do AI chấm (F17); null khi chưa chấm */
  wordLevel: string | null
}

export const cardColumns = {
  id: cards.id,
  deckId: cards.deckId,
  word: cards.word,
  meaning: cards.meaning,
  ipa: cards.ipa,
  partOfSpeech: cards.partOfSpeech,
  example: cards.example,
  createdAt: cards.createdAt,
  updatedAt: cards.updatedAt,
}

/** Khóa chống trùng từ trong một deck: bỏ khoảng trắng thừa, không phân biệt hoa thường. */
export const normalizeWord = (word: string) => word.trim().replace(/\s+/g, ' ').toLowerCase()

export function cardStatus(streak: number | null): CardStatus {
  if (streak === null) return 'new'
  return streak >= 1 ? 'mastered' : 'learning'
}

/**
 * Khả năng nhớ ước tính lúc này (0–1) của thẻ, theo đường cong quên dạng mũ. `null` khi chưa học.
 * - Có half-life (HLR, F7): `p = 2^(−Δ/h)`.
 * - Chưa có (SM-2): coi lúc đến hạn là còn nhớ 90%, `p = 0,9^(Δ/I)` với `I` = khoảng ôn
 *   (thẻ học lại trong ngày dùng `I` = 10 phút). Cùng công thức quy đổi SM-2 trong docs/hlr.md mục 7.
 * Δ tính bằng ngày từ lần ôn gần nhất. Cần join `study_progress` của user.
 * Số mũ bị chặn ở 1000: Postgres báo lỗi underflow thay vì trả 0 khi kết quả quá nhỏ.
 */
export const recallProbabilitySql = sql<number | null>`(
  case
    when ${studyProgress.lastReviewedAt} is null then null
    when ${studyProgress.halfLife} > 0 then power(
      2, -least(
        extract(epoch from now() - ${studyProgress.lastReviewedAt}) / 86400 / ${studyProgress.halfLife},
        1000
      )
    )
    else power(
      0.9,
      least(
        extract(epoch from now() - ${studyProgress.lastReviewedAt}) / 86400
          / greatest(${studyProgress.intervalDays}, 10.0 / 1440),
        1000
      )
    )
  end
)::float8`

const duplicateCard = (word: string) =>
  new AppError(409, 'card_duplicate', `"${word}" already exists in this deck`)

/** Toàn bộ thẻ của deck kèm trạng thái học của user (deck tối đa vài nghìn thẻ). */
export async function listCards(db: Db, userId: string, deckId: string): Promise<CardWithStatus[]> {
  await getOwnedDeck(db, userId, deckId)
  const rows = await db
    .select({
      ...cardColumns,
      streak: studyProgress.streak,
      dueAt: studyProgress.dueAt,
      recallProbability: recallProbabilitySql,
      ...difficultyColumns,
    })
    .from(cards)
    .leftJoin(
      studyProgress,
      and(eq(studyProgress.cardId, cards.id), eq(studyProgress.userId, userId)),
    )
    .leftJoin(wordDifficulty, difficultyJoin)
    .where(eq(cards.deckId, deckId))
    .orderBy(asc(cards.createdAt), asc(cards.id))
  return rows.map(({ streak, ...card }) => ({ ...card, status: cardStatus(streak) }))
}

/**
 * Thêm một hoặc nhiều thẻ. Từ đã có trong deck (hoặc lặp lại trong chính danh sách gửi lên)
 * được bỏ qua và trả về trong `duplicates`, không làm hỏng cả lô.
 */
export async function createCards(db: Db, userId: string, deckId: string, inputs: CardInput[]) {
  await getOwnedDeck(db, userId, deckId)

  const seen = new Set<string>()
  const duplicates: string[] = []
  const values = []
  // Các thẻ trong cùng một INSERT có chung now(); gán created_at tăng dần 1ms để giữ đúng
  // thứ tự người dùng nhập (danh sách thẻ và thẻ mới trong phiên học sắp xếp theo cột này).
  const base = Date.now()
  for (const input of inputs) {
    const wordNormalized = normalizeWord(input.word)
    if (seen.has(wordNormalized)) {
      duplicates.push(input.word)
      continue
    }
    seen.add(wordNormalized)
    values.push({
      deckId,
      wordNormalized,
      ...input,
      word: input.word.trim(),
      createdAt: new Date(base + values.length),
    })
  }

  const created =
    values.length === 0
      ? []
      : await db
          .insert(cards)
          .values(values)
          .onConflictDoNothing({ target: [cards.deckId, cards.wordNormalized] })
          .returning(cardColumns)

  const createdWords = new Set(created.map((c) => normalizeWord(c.word)))
  for (const v of values) if (!createdWords.has(v.wordNormalized)) duplicates.push(v.word)

  if (created.length > 0) await refreshDeckCardCount(db, deckId)
  return {
    created: created.map((c) => ({ ...c, status: 'new' as const, dueAt: null })),
    duplicates,
  }
}

/** Lấy thẻ kèm kiểm tra quyền sở hữu qua deck. */
async function getOwnedCard(db: Db, userId: string, cardId: string) {
  if (!isUuid(cardId)) throw notFound('Card')
  const [card] = await db
    .select(cardColumns)
    .from(cards)
    .innerJoin(decks, eq(decks.id, cards.deckId))
    .where(and(eq(cards.id, cardId), eq(decks.userId, userId)))
  if (!card) throw notFound('Card')
  return card
}

export async function updateCard(
  db: Db,
  userId: string,
  cardId: string,
  patch: Partial<CardInput>,
): Promise<CardWithStatus> {
  const card = await getOwnedCard(db, userId, cardId)

  const set: Partial<typeof cards.$inferInsert> = { ...patch }
  if (patch.word !== undefined) {
    set.word = patch.word.trim()
    set.wordNormalized = normalizeWord(patch.word)
    const [clash] = await db
      .select({ id: cards.id })
      .from(cards)
      .where(and(eq(cards.deckId, card.deckId), eq(cards.wordNormalized, set.wordNormalized)))
    if (clash && clash.id !== cardId) throw duplicateCard(set.word)
  }

  await db.update(cards).set(set).where(eq(cards.id, cardId))
  await refreshDeckCardCount(db, card.deckId)
  const [updated] = (await listCardsByIds(db, userId, [cardId])) ?? []
  return updated!
}

export async function deleteCard(db: Db, userId: string, cardId: string) {
  const card = await getOwnedCard(db, userId, cardId)
  await db.delete(cards).where(eq(cards.id, cardId))
  await refreshDeckCardCount(db, card.deckId)
}

async function listCardsByIds(db: Db, userId: string, ids: string[]) {
  const rows = await db
    .select({
      ...cardColumns,
      streak: studyProgress.streak,
      dueAt: studyProgress.dueAt,
      recallProbability: recallProbabilitySql,
      ...difficultyColumns,
    })
    .from(cards)
    .leftJoin(
      studyProgress,
      and(eq(studyProgress.cardId, cards.id), eq(studyProgress.userId, userId)),
    )
    .leftJoin(wordDifficulty, difficultyJoin)
    .where(inArray(cards.id, ids))
  return rows.map(({ streak, ...card }) => ({ ...card, status: cardStatus(streak) }))
}

// --- Import CSV ---

export const IMPORT_MAX_ROWS = 2000

/** Tên cột được chấp nhận ở dòng tiêu đề (không phân biệt hoa thường). */
const HEADER_ALIASES: Record<string, keyof CardInput> = {
  word: 'word',
  term: 'word',
  từ: 'word',
  meaning: 'meaning',
  definition: 'meaning',
  nghĩa: 'meaning',
  ipa: 'ipa',
  pronunciation: 'ipa',
  'phiên âm': 'ipa',
  pos: 'partOfSpeech',
  part_of_speech: 'partOfSpeech',
  partofspeech: 'partOfSpeech',
  'loại từ': 'partOfSpeech',
  example: 'example',
  'ví dụ': 'example',
}
/** Thứ tự cột khi file không có dòng tiêu đề. */
const DEFAULT_COLUMNS: (keyof CardInput)[] = ['word', 'meaning', 'ipa', 'partOfSpeech', 'example']

export type ImportRow = {
  /** Số dòng trong file (bắt đầu từ 1, tính cả dòng tiêu đề) */
  line: number
  card: Partial<CardInput>
  error?: string
  duplicate?: boolean
}

/**
 * Đọc CSV (hoặc dữ liệu dán từ bảng tính) thành danh sách thẻ, báo lỗi theo từng dòng.
 * `dryRun` chỉ trả kết quả xem trước; ngược lại thêm các dòng hợp lệ vào deck.
 */
export async function importCards(
  db: Db,
  userId: string,
  deckId: string,
  csv: string,
  dryRun: boolean,
) {
  await getOwnedDeck(db, userId, deckId)

  const table = parseCsv(csv)
  const header = table[0]?.map((h) => HEADER_ALIASES[h.trim().toLowerCase()])
  const hasHeader = !!header?.includes('word') && !!header.includes('meaning')
  const columns = hasHeader ? header! : DEFAULT_COLUMNS
  const dataRows = hasHeader ? table.slice(1) : table

  if (dataRows.length === 0) throw new AppError(400, 'import_empty', 'No rows to import')
  if (dataRows.length > IMPORT_MAX_ROWS) {
    throw new AppError(400, 'import_too_large', `At most ${IMPORT_MAX_ROWS} rows per import`)
  }

  const existing = new Set(
    (
      await db
        .select({ wordNormalized: cards.wordNormalized })
        .from(cards)
        .where(eq(cards.deckId, deckId))
    ).map((c) => c.wordNormalized),
  )

  const seen = new Set<string>()
  const rows: ImportRow[] = dataRows.map((cells, i) => {
    const raw: Record<string, string> = {}
    columns.forEach((key, col) => {
      if (key && cells[col] !== undefined) raw[key] = cells[col]!
    })
    const line = i + 1 + (hasHeader ? 1 : 0)
    const parsed = cardInputSchema.safeParse(raw)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!
      return { line, card: raw, error: `${String(issue.path[0] ?? 'row')}: ${issue.message}` }
    }
    const key = normalizeWord(parsed.data.word)
    const duplicate = existing.has(key) || seen.has(key)
    seen.add(key)
    return { line, card: parsed.data, ...(duplicate ? { duplicate: true } : {}) }
  })

  const valid = rows.filter((r) => !r.error && !r.duplicate)
  if (dryRun) return { rows, valid: valid.length, created: 0 }

  const { created } = await createCards(
    db,
    userId,
    deckId,
    valid.map((r) => r.card as CardInput),
  )
  return { rows, valid: valid.length, created: created.length }
}
