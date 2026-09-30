import { and, eq, ne, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { cards, decks, studyProgress } from '../db/schema'
import { AppError } from '../lib/errors'
import { getOwnedDeck } from './decks'

export type QuizDirection = 'word_to_meaning' | 'meaning_to_word'

const OPTION_COUNT = 4
/** Số thẻ tối đa lấy làm đáp án nhiễu (đủ để chọn ngẫu nhiên, không tải cả deck lớn) */
const DISTRACTOR_POOL = 200

type QuizCard = {
  id: string
  word: string
  meaning: string
  ipa: string | null
  partOfSpeech: string | null
}

const quizCardColumns = {
  id: cards.id,
  word: cards.word,
  meaning: cards.meaning,
  ipa: cards.ipa,
  partOfSpeech: cards.partOfSpeech,
}

/** Fisher–Yates, trả mảng mới */
function shuffle<T>(items: readonly T[]): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[result[i], result[j]] = [result[j]!, result[i]!]
  }
  return result
}

const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Tạo bài trắc nghiệm 4 đáp án cho một deck.
 * - Câu hỏi: ưu tiên thẻ "chưa nhớ", rồi thẻ đến hạn, rồi thẻ chưa học, cuối cùng thẻ đã nhớ;
 *   trong mỗi nhóm chọn ngẫu nhiên.
 * - Đáp án nhiễu: lấy từ các thẻ khác trong deck; deck ít hơn 4 thẻ thì lấy thêm từ deck khác
 *   của user. Đáp án trùng nội dung (không phân biệt hoa thường) bị loại.
 * - Trả luôn đáp án đúng: đây là tự luyện, không phải thi có chấm điểm.
 */
export async function buildQuiz(
  db: Db,
  userId: string,
  deckId: string,
  opts: { count: number; direction: QuizDirection },
) {
  const deck = await getOwnedDeck(db, userId, deckId)
  if (deck.cardCount < 2) {
    throw new AppError(400, 'quiz_not_enough_cards', 'A quiz needs at least 2 cards in the deck')
  }

  const priority = sql`case
    when ${studyProgress.cardId} is not null and ${studyProgress.streak} = 0 then 0
    when ${studyProgress.dueAt} <= now() then 1
    when ${studyProgress.cardId} is null then 2
    else 3
  end`
  const questionCards = await db
    .select(quizCardColumns)
    .from(cards)
    .leftJoin(
      studyProgress,
      and(eq(studyProgress.cardId, cards.id), eq(studyProgress.userId, userId)),
    )
    .where(eq(cards.deckId, deckId))
    .orderBy(priority, sql`random()`)
    .limit(opts.count)

  let pool = await db
    .select(quizCardColumns)
    .from(cards)
    .where(eq(cards.deckId, deckId))
    .orderBy(sql`random()`)
    .limit(DISTRACTOR_POOL)
  if (pool.length < OPTION_COUNT) {
    const others = await db
      .select(quizCardColumns)
      .from(cards)
      .innerJoin(decks, eq(decks.id, cards.deckId))
      .where(and(eq(decks.userId, userId), ne(cards.deckId, deckId)))
      .orderBy(sql`random()`)
      .limit(DISTRACTOR_POOL)
    pool = [...pool, ...others]
  }

  const promptOf = (card: QuizCard) =>
    opts.direction === 'word_to_meaning' ? card.word : card.meaning
  const answerOf = (card: QuizCard) =>
    opts.direction === 'word_to_meaning' ? card.meaning : card.word

  const questions = shuffle(questionCards).map((card) => {
    const correct = answerOf(card)
    const seen = new Set([normalize(correct)])
    const distractors: string[] = []
    for (const other of shuffle(pool)) {
      if (distractors.length === OPTION_COUNT - 1) break
      const text = answerOf(other)
      if (other.id === card.id || seen.has(normalize(text))) continue
      seen.add(normalize(text))
      distractors.push(text)
    }
    const options = shuffle([correct, ...distractors])
    return {
      cardId: card.id,
      prompt: promptOf(card),
      options,
      answerIndex: options.indexOf(correct),
      word: card.word,
      meaning: card.meaning,
      ipa: card.ipa,
      partOfSpeech: card.partOfSpeech,
    }
  })

  return {
    deck: { id: deck.id, title: deck.title, language: deck.language },
    direction: opts.direction,
    questions,
  }
}
