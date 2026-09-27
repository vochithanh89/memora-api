import { and, asc, eq, ilike, or, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../db/client'
import { decks, libraryCards, libraryDecks } from '../db/schema'
import { notFound } from '../lib/errors'
import { isUuid } from '../lib/ids'
import { getDeckWithProgress, refreshDeckCardCount } from './decks'

const SAMPLE_WORDS = 4

const libraryDeckColumns = {
  id: libraryDecks.id,
  slug: libraryDecks.slug,
  title: libraryDecks.title,
  description: libraryDecks.description,
  level: libraryDecks.level,
  topic: libraryDecks.topic,
  language: libraryDecks.language,
  cardCount: libraryDecks.cardCount,
}

/**
 * Deck của `userId` đã sao chép từ bộ thư viện này (null nếu chưa thêm).
 * Ghi rõ "library_decks"."id": trong select một bảng, Drizzle bỏ tên bảng khỏi cột.
 */
const addedDeckIdSql = (userId: string) =>
  sql<string | null>`(
    select ${decks.id} from ${decks}
    where ${decks.sourceLibraryDeckId} = "library_decks"."id" and ${decks.userId} = ${userId}
    order by ${decks.createdAt} limit 1
  )`

/** Vài từ đầu tiên của bộ, hiển thị ở thẻ xem nhanh. */
const sampleWordsSql = sql<string[]>`array(
  select ${libraryCards.word} from ${libraryCards}
  where ${libraryCards.libraryDeckId} = "library_decks"."id"
  order by ${libraryCards.position} limit ${SAMPLE_WORDS}
)`

export async function listLibrary(db: Db, userId: string, opts: { level?: string; q?: string }) {
  const conditions: SQL[] = []
  if (opts.level) conditions.push(eq(libraryDecks.level, opts.level))
  if (opts.q) {
    const pattern = `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`
    conditions.push(or(ilike(libraryDecks.title, pattern), ilike(libraryDecks.topic, pattern))!)
  }

  const items = await db
    .select({
      ...libraryDeckColumns,
      sampleWords: sampleWordsSql,
      addedDeckId: addedDeckIdSql(userId),
    })
    .from(libraryDecks)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(libraryDecks.sortOrder))
  return { items }
}

export async function getLibraryDeck(db: Db, userId: string, id: string) {
  if (!isUuid(id)) throw notFound('Library deck')
  const [deck] = await db
    .select({ ...libraryDeckColumns, addedDeckId: addedDeckIdSql(userId) })
    .from(libraryDecks)
    .where(eq(libraryDecks.id, id))
  if (!deck) throw notFound('Library deck')

  const cards = await db
    .select({
      id: libraryCards.id,
      word: libraryCards.word,
      meaning: libraryCards.meaning,
      ipa: libraryCards.ipa,
      partOfSpeech: libraryCards.partOfSpeech,
      example: libraryCards.example,
    })
    .from(libraryCards)
    .where(eq(libraryCards.libraryDeckId, id))
    .orderBy(asc(libraryCards.position))
  return { deck, cards }
}

/**
 * Sao chép bộ thư viện thành deck riêng của user để học và chỉnh sửa. Đã thêm rồi thì trả về
 * deck cũ (không tạo bản trùng).
 */
export async function addLibraryDeck(db: Db, userId: string, id: string) {
  const { deck: source } = await getLibraryDeck(db, userId, id)
  if (source.addedDeckId) {
    return { deck: await getDeckWithProgress(db, userId, source.addedDeckId), alreadyAdded: true }
  }

  const deckId = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(decks)
      .values({
        userId,
        title: source.title,
        description: source.description,
        language: source.language,
        sourceLibraryDeckId: source.id,
      })
      .returning({ id: decks.id })

    // Chép thẻ bằng một câu INSERT … SELECT. word_normalized tính giống normalizeWord();
    // created_at tăng theo position để giữ đúng thứ tự của bộ mẫu.
    await tx.execute(sql`
      insert into cards (deck_id, word, word_normalized, meaning, ipa, part_of_speech, example, created_at, updated_at)
      select ${created!.id}, word, lower(regexp_replace(trim(word), '\\s+', ' ', 'g')), meaning, ipa,
             part_of_speech, example, now() + position * interval '1 millisecond', now()
      from library_cards
      where library_deck_id = ${source.id}
    `)
    await refreshDeckCardCount(tx, created!.id)
    return created!.id
  })

  return { deck: await getDeckWithProgress(db, userId, deckId), alreadyAdded: false }
}
