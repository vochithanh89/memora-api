import { and, asc, desc, eq, ilike, sql, type SQL } from 'drizzle-orm'
import type { Db, Executor } from '../db/client'
import { cards, decks, studyProgress } from '../db/schema'
import { notFound } from '../lib/errors'
import { isUuid } from '../lib/ids'
import { assertCanCreateDeck } from './premium'

export type DeckProgress = {
  /** Chưa học lần nào */
  new: number
  /** Lần ôn gần nhất chưa nhớ */
  learning: number
  /** Lần ôn gần nhất đã nhớ */
  mastered: number
  /** Đến hạn ôn (đã học, `due_at <= now`) */
  due: number
}

export type DeckWithProgress = {
  id: string
  title: string
  description: string | null
  language: string
  cardCount: number
  createdAt: Date
  updatedAt: Date
  progress: DeckProgress
}

const deckColumns = {
  id: decks.id,
  title: decks.title,
  description: decks.description,
  language: decks.language,
  cardCount: decks.cardCount,
  createdAt: decks.createdAt,
  updatedAt: decks.updatedAt,
}

/** Tổng hợp tiến độ của `userId` theo từng deck (một subquery, gom bằng SQL). */
function progressSubquery(db: Executor, userId: string) {
  return db
    .select({
      deckId: cards.deckId,
      started: sql<number>`cast(count(*) as int)`.as('started'),
      learning: sql<number>`cast(count(*) filter (where ${studyProgress.streak} = 0) as int)`.as(
        'learning',
      ),
      mastered: sql<number>`cast(count(*) filter (where ${studyProgress.streak} >= 1) as int)`.as(
        'mastered',
      ),
      due: sql<number>`cast(count(*) filter (where ${studyProgress.dueAt} <= now()) as int)`.as(
        'due',
      ),
    })
    .from(studyProgress)
    .innerJoin(cards, eq(cards.id, studyProgress.cardId))
    .where(eq(studyProgress.userId, userId))
    .groupBy(cards.deckId)
    .as('progress')
}

function selectDecksWithProgress(db: Executor, userId: string) {
  const progress = progressSubquery(db, userId)
  return db
    .select({
      ...deckColumns,
      started: sql<number>`coalesce(${progress.started}, 0)`,
      learning: sql<number>`coalesce(${progress.learning}, 0)`,
      mastered: sql<number>`coalesce(${progress.mastered}, 0)`,
      due: sql<number>`coalesce(${progress.due}, 0)`,
    })
    .from(decks)
    .leftJoin(progress, eq(progress.deckId, decks.id))
}

type DeckRow = Awaited<ReturnType<typeof selectDecksWithProgress>>[number]

function toDeck({ started, learning, mastered, due, ...deck }: DeckRow): DeckWithProgress {
  return {
    ...deck,
    progress: {
      new: Math.max(0, deck.cardCount - Number(started)),
      learning: Number(learning),
      mastered: Number(mastered),
      due: Number(due),
    },
  }
}

export type DeckSort = 'updated' | 'created' | 'title'

export async function listDecks(
  db: Db,
  userId: string,
  opts: { page: number; limit: number; q?: string; sort: DeckSort },
) {
  const conditions: SQL[] = [eq(decks.userId, userId)]
  // Escape ký tự đại diện của LIKE để tìm đúng chuỗi người dùng gõ
  if (opts.q) conditions.push(ilike(decks.title, `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`))
  const where = and(...conditions)

  const orderBy =
    opts.sort === 'title'
      ? [asc(decks.title)]
      : opts.sort === 'created'
        ? [desc(decks.createdAt)]
        : [desc(decks.updatedAt)]

  const [rows, [total]] = await Promise.all([
    selectDecksWithProgress(db, userId)
      .where(where)
      .orderBy(...orderBy, asc(decks.id))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db
      .select({ count: sql<number>`cast(count(*) as int)` })
      .from(decks)
      .where(where),
  ])

  return { items: rows.map(toDeck), total: total?.count ?? 0, page: opts.page, limit: opts.limit }
}

/**
 * Lấy deck của `userId`. Không tồn tại hoặc thuộc user khác → 404 (không phân biệt, để không
 * lộ việc deck có tồn tại). Mọi thao tác trên deck / card đều phải đi qua hàm này.
 */
export async function getOwnedDeck(db: Executor, userId: string, deckId: string) {
  if (!isUuid(deckId)) throw notFound('Deck')
  const [deck] = await db
    .select(deckColumns)
    .from(decks)
    .where(and(eq(decks.id, deckId), eq(decks.userId, userId)))
  if (!deck) throw notFound('Deck')
  return deck
}

export async function getDeckWithProgress(
  db: Db,
  userId: string,
  deckId: string,
): Promise<DeckWithProgress> {
  if (!isUuid(deckId)) throw notFound('Deck')
  const [row] = await selectDecksWithProgress(db, userId).where(
    and(eq(decks.id, deckId), eq(decks.userId, userId)),
  )
  if (!row) throw notFound('Deck')
  return toDeck(row)
}

export type DeckInput = { title: string; description: string | null; language?: string }

export async function createDeck(db: Db, userId: string, input: DeckInput) {
  await assertCanCreateDeck(db, userId)
  const [deck] = await db
    .insert(decks)
    .values({ userId, ...input })
    .returning({ id: decks.id })
  return getDeckWithProgress(db, userId, deck!.id)
}

export async function updateDeck(
  db: Db,
  userId: string,
  deckId: string,
  patch: Partial<DeckInput>,
) {
  await getOwnedDeck(db, userId, deckId)
  await db.update(decks).set(patch).where(eq(decks.id, deckId))
  return getDeckWithProgress(db, userId, deckId)
}

/** Xóa deck; card, tiến độ và lịch sử ôn bị xóa theo (ON DELETE CASCADE). */
export async function deleteDeck(db: Db, userId: string, deckId: string) {
  await getOwnedDeck(db, userId, deckId)
  await db.delete(decks).where(eq(decks.id, deckId))
}

/** Đồng bộ lại `card_count` và đánh dấu deck vừa được sửa (sắp xếp theo `updated`). */
export async function refreshDeckCardCount(db: Executor, deckId: string) {
  await db
    .update(decks)
    .set({
      cardCount: sql`(select cast(count(*) as int) from ${cards} where ${cards.deckId} = ${deckId})`,
      updatedAt: new Date(),
    })
    .where(eq(decks.id, deckId))
}
