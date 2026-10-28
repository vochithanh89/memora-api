import { and, asc, eq, gte, isNull, lte, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { cards, decks, reviewLogs, studyProgress, users, wordDifficulty } from '../db/schema'
import { notFound } from '../lib/errors'
import { isUuid } from '../lib/ids'
import { dueDate, gradeFromReview, initialState, nextSm2 } from '../srs/sm2'
import { cardColumns, cardStatus, recallProbabilitySql, type CardStatus } from './cards'
import { difficultyJoin } from './difficulty'
import { getOwnedDeck } from './decks'

const DAY_MS = 24 * 60 * 60 * 1000

/** Đầu ngày hôm nay theo múi giờ của user (dùng cho giới hạn thẻ mới / thống kê theo ngày). */
export const startOfTodaySql = (timezone: string) =>
  sql`(date_trunc('day', now() at time zone ${timezone}) at time zone ${timezone})`

async function getUserSettings(db: Db, userId: string) {
  const [user] = await db
    .select({ timezone: users.timezone, dailyNewLimit: users.dailyNewLimit })
    .from(users)
    .where(eq(users.id, userId))
  if (!user) throw notFound('User')
  return user
}

/** Số thẻ mới (ôn lần đầu) user đã học hôm nay, tính trên mọi deck. */
async function newCardsIntroducedToday(db: Db, userId: string, timezone: string) {
  const [row] = await db
    .select({ count: sql<number>`cast(count(*) as int)` })
    .from(reviewLogs)
    .where(
      and(
        eq(reviewLogs.userId, userId),
        isNull(reviewLogs.deltaDays),
        gte(reviewLogs.reviewedAt, startOfTodaySql(timezone)),
      ),
    )
  return row?.count ?? 0
}

export type StudyCard = {
  id: string
  deckId: string
  word: string
  meaning: string
  ipa: string | null
  partOfSpeech: string | null
  example: string | null
  status: CardStatus
  /** Khả năng nhớ ước tính lúc này (0–1); null với thẻ mới */
  recallProbability: number | null
}

type CardRowWithStreak = Omit<StudyCard, 'status'> & {
  createdAt: Date
  updatedAt: Date
  streak: number | null
}

const toStudyCard = ({ createdAt: _, updatedAt: __, streak, ...card }: CardRowWithStreak) => ({
  ...card,
  status: cardStatus(streak),
})

/**
 * Hàng đợi của một phiên học theo deck.
 * - `due`: thẻ đến hạn trước (theo `due_at`), sau đó thẻ mới trong giới hạn `daily_new_limit`
 *   còn lại của hôm nay.
 * - `all`: học tự do toàn bộ thẻ của deck, không theo lịch (kết quả vẫn được ghi nhận).
 */
export async function getStudyQueue(
  db: Db,
  userId: string,
  deckId: string,
  mode: 'due' | 'all',
  limit: number,
) {
  const deck = await getOwnedDeck(db, userId, deckId)
  const { timezone, dailyNewLimit } = await getUserSettings(db, userId)
  const withProgress = {
    ...cardColumns,
    streak: studyProgress.streak,
    recallProbability: recallProbabilitySql,
  }
  const progressJoin = and(eq(studyProgress.cardId, cards.id), eq(studyProgress.userId, userId))
  const deckInfo = { id: deck.id, title: deck.title, language: deck.language }

  if (mode === 'all') {
    const rows = await db
      .select(withProgress)
      .from(cards)
      .leftJoin(studyProgress, progressJoin)
      .where(eq(cards.deckId, deckId))
      .orderBy(asc(cards.createdAt))
      .limit(limit)
    return { deck: deckInfo, cards: rows.map(toStudyCard), newRemaining: null }
  }

  const due = await db
    .select(withProgress)
    .from(cards)
    .innerJoin(studyProgress, progressJoin)
    .where(and(eq(cards.deckId, deckId), lte(studyProgress.dueAt, sql`now()`)))
    .orderBy(asc(studyProgress.dueAt))
    .limit(limit)

  const newRemaining = Math.max(
    0,
    dailyNewLimit - (await newCardsIntroducedToday(db, userId, timezone)),
  )
  const newLimit = Math.min(newRemaining, limit - due.length)
  const fresh =
    newLimit > 0
      ? await db
          .select(withProgress)
          .from(cards)
          .leftJoin(studyProgress, progressJoin)
          .where(and(eq(cards.deckId, deckId), isNull(studyProgress.cardId)))
          .orderBy(asc(cards.createdAt), asc(cards.id))
          .limit(newLimit)
      : []

  return { deck: deckInfo, cards: [...due, ...fresh].map(toStudyCard), newRemaining }
}

export type ReviewInput = {
  cardId: string
  recalled: boolean
  responseMs: number
  clientReviewId: string
  source: 'flashcard' | 'quiz'
}

/**
 * Ghi một lượt ôn: thêm `review_logs` và cập nhật `study_progress` trong một transaction.
 * Gửi lại cùng `clientReviewId` (double click / retry) không bị ghi hai lần.
 */
export async function submitReview(db: Db, userId: string, input: ReviewInput) {
  if (!isUuid(input.cardId)) throw notFound('Card')
  const [owned] = await db
    .select({ id: cards.id, timezone: users.timezone, difficulty: wordDifficulty.score })
    .from(cards)
    .innerJoin(decks, eq(decks.id, cards.deckId))
    .innerJoin(users, eq(users.id, decks.userId))
    .leftJoin(wordDifficulty, difficultyJoin)
    .where(and(eq(cards.id, input.cardId), eq(decks.userId, userId)))
  if (!owned) throw notFound('Card')

  return db.transaction(async (tx) => {
    const [prev] = await tx
      .select()
      .from(studyProgress)
      .where(and(eq(studyProgress.userId, userId), eq(studyProgress.cardId, input.cardId)))
      .for('update')

    const now = new Date()
    const next = nextSm2(
      // Lần ôn đầu: hệ số dễ ban đầu theo độ khó của từ (F17)
      prev ?? initialState(owned.difficulty),
      gradeFromReview(input.recalled, input.responseMs),
    )
    const dueAt = dueDate(next, now, owned.timezone)

    const [log] = await tx
      .insert(reviewLogs)
      .values({
        clientReviewId: input.clientReviewId,
        userId,
        cardId: input.cardId,
        reviewedAt: now,
        recalled: input.recalled,
        responseMs: input.responseMs,
        // null = lần ôn đầu tiên của thẻ (dùng để đếm thẻ mới trong ngày)
        deltaDays: prev?.lastReviewedAt
          ? (now.getTime() - prev.lastReviewedAt.getTime()) / DAY_MS
          : null,
        algorithm: 'sm2',
        // SM-2 không dự đoán xác suất nhớ; F7 (HLR) sẽ ghi giá trị này
        predictedP: null,
        modelVersion: null,
        source: input.source,
      })
      .onConflictDoNothing({ target: reviewLogs.clientReviewId })
      .returning({ id: reviewLogs.id })

    if (!log) {
      // Lượt ôn này đã được ghi trước đó: trả trạng thái hiện tại, không cập nhật lần nữa
      return { duplicate: true, progress: prev ? summarize(prev) : null }
    }

    const values = {
      ...next,
      reviewCount: (prev?.reviewCount ?? 0) + 1,
      lapseCount: (prev?.lapseCount ?? 0) + (input.recalled ? 0 : 1),
      streak: input.recalled ? (prev?.streak ?? 0) + 1 : 0,
      lastReviewedAt: now,
      dueAt,
    }
    const [saved] = await tx
      .insert(studyProgress)
      .values({ userId, cardId: input.cardId, ...values })
      .onConflictDoUpdate({ target: [studyProgress.userId, studyProgress.cardId], set: values })
      .returning()

    return { duplicate: false, progress: summarize(saved!) }
  })
}

function summarize(p: typeof studyProgress.$inferSelect) {
  return {
    cardId: p.cardId,
    status: cardStatus(p.streak),
    dueAt: p.dueAt,
    intervalDays: p.intervalDays,
    streak: p.streak,
    reviewCount: p.reviewCount,
  }
}

/** Thẻ đến hạn ôn trên mọi deck (trang "Ôn tập hôm nay"). */
export async function listDueCards(db: Db, userId: string, limit: number) {
  const rows = await db
    .select({
      ...cardColumns,
      streak: studyProgress.streak,
      recallProbability: recallProbabilitySql,
      deckTitle: decks.title,
      deckLanguage: decks.language,
    })
    .from(studyProgress)
    .innerJoin(cards, eq(cards.id, studyProgress.cardId))
    .innerJoin(decks, eq(decks.id, cards.deckId))
    .where(and(eq(studyProgress.userId, userId), lte(studyProgress.dueAt, sql`now()`)))
    .orderBy(asc(studyProgress.dueAt))
    .limit(limit)
  return rows.map(({ deckTitle, deckLanguage, ...card }) => ({
    ...toStudyCard(card),
    deckTitle,
    deckLanguage,
  }))
}

export async function countDueCards(db: Db, userId: string) {
  const [row] = await db
    .select({ count: sql<number>`cast(count(*) as int)` })
    .from(studyProgress)
    .where(and(eq(studyProgress.userId, userId), lte(studyProgress.dueAt, sql`now()`)))
  return row?.count ?? 0
}
