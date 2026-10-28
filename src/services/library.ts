import { and, asc, eq, ilike, or, sql, type SQL } from 'drizzle-orm'
import type { Db } from '../db/client'
import { decks, learnerProfiles, libraryCards, libraryDecks, users } from '../db/schema'
import { notFound } from '../lib/errors'
import { isUuid } from '../lib/ids'
import { LEVELS, type Interest, type LearningGoal } from '../lib/schemas'
import { getDeckWithProgress, refreshDeckCardCount } from './decks'

const SAMPLE_WORDS = 4

const libraryDeckColumns = {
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

export async function listLibrary(
  db: Db,
  userId: string,
  opts: { level?: string; age?: string; q?: string },
) {
  // Bộ admin ẩn (F18) không hiện với người dùng
  const conditions: SQL[] = [eq(libraryDecks.isPublished, true)]
  if (opts.level) conditions.push(eq(libraryDecks.level, opts.level))
  // Bộ phù hợp nhóm tuổi (F15)
  if (opts.age) conditions.push(sql`${opts.age} = any(${libraryDecks.ageGroups})`)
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

/** Mục đích học → chủ đề liên quan, cộng thêm vào chủ đề người học đã chọn khi gợi ý. */
const GOAL_INTERESTS: Record<LearningGoal, Interest[]> = {
  communication: ['daily_life', 'relationships'],
  work: ['work_business'],
  exam: ['education'],
  study: ['education', 'science_tech'],
  travel: ['travel', 'food'],
  entertainment: ['culture_entertainment', 'idioms'],
}

/**
 * Gợi ý bộ từ chưa thêm, dựa trên trình độ và khảo sát ban đầu (nếu có).
 * Điểm càng nhỏ càng ưu tiên:
 * - Trình độ: đúng trình độ 0, cao hơn một bậc 1, thấp hơn một bậc 2, xa hơn thì tăng dần.
 * - Chủ đề: trùng ít nhất một chủ đề quan tâm thì trừ 1.5 (trùng thêm trừ thêm 0.25), nên bộ
 *   đúng chủ đề ở bậc kế tiếp vẫn đứng trước bộ không liên quan ở đúng trình độ.
 */
export async function recommendLibrary(db: Db, userId: string, limit: number) {
  const [row] = await db
    .select({
      level: users.level,
      goals: learnerProfiles.goals,
      interests: learnerProfiles.interests,
      ageGroup: learnerProfiles.ageGroup,
    })
    .from(users)
    .leftJoin(learnerProfiles, eq(learnerProfiles.userId, users.id))
    .where(eq(users.id, userId))

  const level = row?.level ?? 'A1'
  const interests = new Set<string>(row?.interests ?? [])
  for (const goal of row?.goals ?? []) {
    for (const interest of GOAL_INTERESTS[goal as LearningGoal] ?? []) interests.add(interest)
  }
  // Truyền dạng literal mảng Postgres: các mã chỉ gồm [a-z_] (đã validate khi lưu).
  const interestArray = `{${[...interests].join(',')}}`
  const levelIndex = LEVELS.indexOf(level as (typeof LEVELS)[number]) + 1
  const levelArray = `{${LEVELS.join(',')}}`

  const diff = sql`(array_position(${levelArray}::text[], ${libraryDecks.level}) - ${levelIndex})`
  const matches = sql`cardinality(array(
    select unnest(${libraryDecks.interests}) intersect select unnest(${interestArray}::text[])
  ))`
  const score = sql`(case when ${diff} = 0 then 0 when ${diff} = 1 then 1 when ${diff} = -1 then 2
    else 2 + abs(${diff}) end)
    - (case when ${matches} > 0 then 1.5 + 0.25 * least(${matches} - 1, 2) else 0 end)`

  const items = await db
    .select({
      ...libraryDeckColumns,
      sampleWords: sampleWordsSql,
      addedDeckId: sql<string | null>`null`,
    })
    .from(libraryDecks)
    .where(
      and(
        eq(libraryDecks.isPublished, true),
        sql`not exists (
          select 1 from ${decks}
          where ${decks.sourceLibraryDeckId} = "library_decks"."id" and ${decks.userId} = ${userId}
        )`,
        // Chỉ gợi ý bộ hợp nhóm tuổi khai báo trong khảo sát (F15)
        row?.ageGroup ? sql`${row.ageGroup} = any(${libraryDecks.ageGroups})` : undefined,
      ),
    )
    .orderBy(score, asc(libraryDecks.sortOrder))
    .limit(limit)
  return { items }
}

export async function getLibraryDeck(db: Db, userId: string, id: string) {
  if (!isUuid(id)) throw notFound('Library deck')
  const [deck] = await db
    .select({ ...libraryDeckColumns, addedDeckId: addedDeckIdSql(userId) })
    .from(libraryDecks)
    .where(and(eq(libraryDecks.id, id), eq(libraryDecks.isPublished, true)))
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
