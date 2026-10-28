import { and, asc, count, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import type { Db, Executor } from '../../db/client'
import { libraryCards, libraryDecks, wordDifficulty } from '../../db/schema'
import { AppError, notFound } from '../../lib/errors'
import { isUuid } from '../../lib/ids'
import {
  AGE_GROUPS,
  cardInputSchema,
  deckLanguageSchema,
  deckTitleSchema,
  INTERESTS,
  levelSchema,
  type CardInput,
} from '../../lib/schemas'
import { normalizeWord } from '../cards'
import { audit } from './audit'

// Quản lý thư viện bộ từ mẫu (F18, đợt 2). Từ F18 thư viện được sửa trực tiếp trong DB;
// `data/library` chỉ là dữ liệu khởi tạo (seed chỉ thêm bộ chưa có). Deck người dùng đã sao chép
// không bị ảnh hưởng khi sửa / ẩn / xóa bộ gốc.

const codeList = <T extends readonly [string, ...string[]]>(codes: T) =>
  z
    .array(z.enum(codes))
    .min(1, 'Choose at least one')
    .refine((list) => new Set(list).size === list.length, 'Duplicate values')

export const libraryDeckInputSchema = z.object({
  slug: z
    .string()
    .trim()
    .min(3)
    .max(80)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, digits and dashes'),
  title: deckTitleSchema,
  description: z.string().trim().min(1, 'Required').max(500),
  level: levelSchema,
  topic: z.string().trim().min(1, 'Required').max(80),
  interests: codeList(INTERESTS),
  ageGroups: codeList(AGE_GROUPS),
  language: deckLanguageSchema.default('en'),
  isPublished: z.boolean().default(true),
})
export type LibraryDeckInput = z.infer<typeof libraryDeckInputSchema>

export const libraryDeckPatchSchema = libraryDeckInputSchema
  .partial()
  .extend({ sortOrder: z.number().int().min(0).max(100_000).optional() })
  .refine((patch) => Object.keys(patch).length > 0, 'Nothing to update')

export const libraryCardInputSchema = cardInputSchema

const addCountSql = sql<number>`(
  select count(*)::int from decks where decks.source_library_deck_id = "library_decks"."id"
)`

const adminDeckColumns = {
  id: libraryDecks.id,
  slug: libraryDecks.slug,
  title: libraryDecks.title,
  description: libraryDecks.description,
  level: libraryDecks.level,
  topic: libraryDecks.topic,
  interests: libraryDecks.interests,
  ageGroups: libraryDecks.ageGroups,
  language: libraryDecks.language,
  cardCount: libraryDecks.cardCount,
  sortOrder: libraryDecks.sortOrder,
  isPublished: libraryDecks.isPublished,
  updatedAt: libraryDecks.updatedAt,
  // Số người đã thêm bộ này vào bộ từ của mình
  addCount: addCountSql,
}

export async function listLibraryAdmin(
  db: Db,
  opts: {
    q?: string
    level?: string
    published?: boolean
    sort: 'order' | 'adds' | 'updated'
    page: number
    limit: number
  },
) {
  const conditions: SQL[] = []
  if (opts.q) {
    const pattern = `%${opts.q.replace(/[\\%_]/g, '\\$&')}%`
    conditions.push(
      or(
        ilike(libraryDecks.title, pattern),
        ilike(libraryDecks.slug, pattern),
        ilike(libraryDecks.topic, pattern),
      )!,
    )
  }
  if (opts.level) conditions.push(eq(libraryDecks.level, opts.level))
  if (opts.published !== undefined) conditions.push(eq(libraryDecks.isPublished, opts.published))
  const where = conditions.length > 0 ? and(...conditions) : undefined
  const orderBy = {
    order: [
      sql`array_position(array['A1','A2','B1','B2','C1','C2'], ${libraryDecks.level})`,
      asc(libraryDecks.sortOrder),
    ],
    adds: [sql`${addCountSql} desc`],
    updated: [desc(libraryDecks.updatedAt)],
  }[opts.sort]

  const [items, [total]] = await Promise.all([
    db
      .select(adminDeckColumns)
      .from(libraryDecks)
      .where(where)
      .orderBy(...orderBy, asc(libraryDecks.id))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(libraryDecks).where(where),
  ])
  return { items, total: total?.n ?? 0, page: opts.page, limit: opts.limit }
}

async function getAdminDeck(db: Executor, id: string) {
  if (!isUuid(id)) throw notFound('Library deck')
  const [deck] = await db.select(adminDeckColumns).from(libraryDecks).where(eq(libraryDecks.id, id))
  if (!deck) throw notFound('Library deck')
  return deck
}

/** word_normalized của thẻ thư viện, tính giống normalizeWord() */
const normalizedWordSql = sql`lower(regexp_replace(trim(${libraryCards.word}), '\\s+', ' ', 'g'))`

export async function getLibraryDeckAdmin(db: Db, id: string) {
  const deck = await getAdminDeck(db, id)
  const cardRows = await db
    .select({
      id: libraryCards.id,
      position: libraryCards.position,
      word: libraryCards.word,
      meaning: libraryCards.meaning,
      ipa: libraryCards.ipa,
      partOfSpeech: libraryCards.partOfSpeech,
      example: libraryCards.example,
      difficulty: wordDifficulty.score,
      wordLevel: wordDifficulty.cefrLevel,
    })
    .from(libraryCards)
    .leftJoin(
      wordDifficulty,
      and(eq(wordDifficulty.word, normalizedWordSql), eq(wordDifficulty.language, 'en')),
    )
    .where(eq(libraryCards.libraryDeckId, id))
    .orderBy(asc(libraryCards.position), asc(libraryCards.id))
  return { deck, cards: cardRows }
}

const slugTaken = () => new AppError(409, 'slug_taken', 'This slug is already used')

export async function createLibraryDeck(db: Db, adminId: string, input: LibraryDeckInput) {
  const id = await db.transaction(async (tx) => {
    const [max] = await tx
      .select({ n: sql<number>`coalesce(max(${libraryDecks.sortOrder}), -1)::int` })
      .from(libraryDecks)
    const [row] = await tx
      .insert(libraryDecks)
      .values({ ...input, sortOrder: (max?.n ?? -1) + 1 })
      .onConflictDoNothing({ target: libraryDecks.slug })
      .returning({ id: libraryDecks.id })
    if (!row) throw slugTaken()
    await audit(
      tx,
      adminId,
      'library.create',
      { type: 'library_deck', id: row.id },
      {
        slug: input.slug,
        title: input.title,
      },
    )
    return row.id
  })
  return getAdminDeck(db, id)
}

export async function updateLibraryDeck(
  db: Db,
  adminId: string,
  id: string,
  patch: z.infer<typeof libraryDeckPatchSchema>,
) {
  const before = await getAdminDeck(db, id)
  await db.transaction(async (tx) => {
    if (patch.slug && patch.slug !== before.slug) {
      const [other] = await tx
        .select({ id: libraryDecks.id })
        .from(libraryDecks)
        .where(eq(libraryDecks.slug, patch.slug))
      if (other) throw slugTaken()
    }
    await tx
      .update(libraryDecks)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(libraryDecks.id, id))
    // Chỉ ghi các trường thật sự thay đổi
    const changes = Object.fromEntries(
      Object.entries(patch)
        .filter(
          ([key, value]) =>
            JSON.stringify(before[key as keyof typeof before]) !== JSON.stringify(value),
        )
        .map(([key, value]) => [key, { before: before[key as keyof typeof before], after: value }]),
    )
    await audit(tx, adminId, 'library.update', { type: 'library_deck', id }, changes)
  })
  return getAdminDeck(db, id)
}

/** Xóa bộ khỏi thư viện: thẻ bị xóa theo, deck người dùng đã sao chép vẫn giữ (mất liên kết nguồn) */
export async function deleteLibraryDeck(db: Db, adminId: string, id: string) {
  const deck = await getAdminDeck(db, id)
  await db.transaction(async (tx) => {
    await audit(
      tx,
      adminId,
      'library.delete',
      { type: 'library_deck', id },
      {
        slug: deck.slug,
        title: deck.title,
        cardCount: deck.cardCount,
        addCount: deck.addCount,
      },
    )
    await tx.delete(libraryDecks).where(eq(libraryDecks.id, id))
  })
}

async function refreshLibraryCardCount(tx: Executor, deckId: string) {
  await tx
    .update(libraryDecks)
    .set({
      cardCount: sql`(select count(*)::int from library_cards where library_deck_id = ${deckId})`,
      updatedAt: new Date(),
    })
    .where(eq(libraryDecks.id, deckId))
}

const cardDuplicate = () => new AppError(409, 'card_duplicate', 'This word is already in the deck')

/** Từ (đã chuẩn hóa) đã có trong bộ chưa, bỏ qua thẻ `exceptId` (khi sửa) */
async function assertNoDuplicate(tx: Executor, deckId: string, word: string, exceptId?: string) {
  const [dup] = await tx
    .select({ id: libraryCards.id })
    .from(libraryCards)
    .where(
      and(
        eq(libraryCards.libraryDeckId, deckId),
        sql`${normalizedWordSql} = ${normalizeWord(word)}`,
        exceptId ? sql`${libraryCards.id} <> ${exceptId}` : undefined,
      ),
    )
  if (dup) throw cardDuplicate()
}

const nullable = (card: CardInput) => ({
  word: card.word,
  meaning: card.meaning,
  ipa: card.ipa ?? null,
  partOfSpeech: card.partOfSpeech ?? null,
  example: card.example ?? null,
})

export async function addLibraryCard(db: Db, adminId: string, deckId: string, card: CardInput) {
  await getAdminDeck(db, deckId)
  return db.transaction(async (tx) => {
    await assertNoDuplicate(tx, deckId, card.word)
    const [max] = await tx
      .select({ n: sql<number>`coalesce(max(${libraryCards.position}), -1)::int` })
      .from(libraryCards)
      .where(eq(libraryCards.libraryDeckId, deckId))
    const [created] = await tx
      .insert(libraryCards)
      .values({ libraryDeckId: deckId, position: (max?.n ?? -1) + 1, ...nullable(card) })
      .returning()
    await refreshLibraryCardCount(tx, deckId)
    await audit(
      tx,
      adminId,
      'library.card.add',
      { type: 'library_deck', id: deckId },
      {
        word: card.word,
      },
    )
    return created!
  })
}

async function getCardOf(tx: Executor, deckId: string, cardId: string) {
  if (!isUuid(deckId) || !isUuid(cardId)) throw notFound('Card')
  const [card] = await tx
    .select()
    .from(libraryCards)
    .where(and(eq(libraryCards.id, cardId), eq(libraryCards.libraryDeckId, deckId)))
  if (!card) throw notFound('Card')
  return card
}

export async function updateLibraryCard(
  db: Db,
  adminId: string,
  deckId: string,
  cardId: string,
  card: CardInput,
) {
  return db.transaction(async (tx) => {
    const before = await getCardOf(tx, deckId, cardId)
    await assertNoDuplicate(tx, deckId, card.word, cardId)
    const [updated] = await tx
      .update(libraryCards)
      .set(nullable(card))
      .where(eq(libraryCards.id, cardId))
      .returning()
    await tx.update(libraryDecks).set({ updatedAt: new Date() }).where(eq(libraryDecks.id, deckId))
    await audit(
      tx,
      adminId,
      'library.card.update',
      { type: 'library_deck', id: deckId },
      {
        word: before.word,
        before: nullable(before as CardInput),
        after: nullable(card),
      },
    )
    return updated!
  })
}

export async function deleteLibraryCard(db: Db, adminId: string, deckId: string, cardId: string) {
  await db.transaction(async (tx) => {
    const card = await getCardOf(tx, deckId, cardId)
    await tx.delete(libraryCards).where(eq(libraryCards.id, cardId))
    await refreshLibraryCardCount(tx, deckId)
    await audit(
      tx,
      adminId,
      'library.card.delete',
      { type: 'library_deck', id: deckId },
      {
        word: card.word,
      },
    )
  })
}
