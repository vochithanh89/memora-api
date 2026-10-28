import { eq, inArray, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { libraryCards, libraryDecks, placementResults } from '../db/schema'
import { LEVELS, type Level } from '../lib/schemas'

// Bài kiểm tra trình độ (F14): từ vựng của thư viện bộ từ mẫu, mỗi cấp CEFR vài câu "chọn nghĩa
// đúng". Server chấm (không gửi đáp án xuống), trình độ = cấp cao nhất mà mọi cấp từ A1 tới đó đều đạt.

export const QUESTIONS_PER_LEVEL = 5
/** Số câu đúng tối thiểu để đạt một cấp */
export const PASS_MARK = 3
const OPTION_COUNT = 4

function shuffle<T>(items: readonly T[]): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[result[i], result[j]] = [result[j]!, result[i]!]
  }
  return result
}

const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase()

/** Câu hỏi: từ + 4 nghĩa (1 đúng, 3 nhiễu cùng cấp). Không kèm đáp án đúng. */
export async function buildPlacementTest(db: Db) {
  // Mỗi cấp lấy ngẫu nhiên (câu hỏi + đáp án nhiễu) từ thẻ của các bộ cùng cấp; bỏ thành ngữ dài
  const rows = await db
    .select({
      id: libraryCards.id,
      word: libraryCards.word,
      meaning: libraryCards.meaning,
      ipa: libraryCards.ipa,
      level: libraryDecks.level,
    })
    .from(libraryCards)
    .innerJoin(libraryDecks, eq(libraryDecks.id, libraryCards.libraryDeckId))
    .where(
      sql`${libraryCards.partOfSpeech} not in ('idiom', 'phrase') and ${libraryDecks.isPublished}`,
    )
    .orderBy(sql`random()`)

  const questions = LEVELS.flatMap((level) => {
    const pool = rows.filter((r) => r.level === level)
    return pool.slice(0, QUESTIONS_PER_LEVEL).map((card) => {
      const seen = new Set([normalize(card.meaning)])
      const distractors: string[] = []
      for (const other of pool) {
        if (distractors.length === OPTION_COUNT - 1) break
        if (other.id === card.id || seen.has(normalize(other.meaning))) continue
        seen.add(normalize(other.meaning))
        distractors.push(other.meaning)
      }
      return {
        id: card.id,
        word: card.word,
        ipa: card.ipa,
        level,
        options: shuffle([card.meaning, ...distractors]),
      }
    })
  })
  return { questions, perLevel: QUESTIONS_PER_LEVEL, passMark: PASS_MARK }
}

export type PlacementAnswer = { id: string; answer: string | null }

/** Trình độ từ số câu đúng theo cấp: cấp cao nhất mà mọi cấp từ A1 tới đó đều đạt (tối thiểu A1) */
export function levelFromScores(byLevel: Record<Level, [correct: number, total: number]>): Level {
  let result: Level = 'A1'
  for (const level of LEVELS) {
    const [correct, total] = byLevel[level]
    if (total === 0 || correct < Math.min(PASS_MARK, total)) break
    result = level
  }
  return result
}

/** Chấm bài, lưu kết quả. `answer = null` nghĩa là "Tôi không biết". */
export async function gradePlacementTest(db: Db, userId: string, answers: PlacementAnswer[]) {
  const ids = [...new Set(answers.map((a) => a.id))]
  const cards =
    ids.length === 0
      ? []
      : await db
          .select({ id: libraryCards.id, meaning: libraryCards.meaning, level: libraryDecks.level })
          .from(libraryCards)
          .innerJoin(libraryDecks, eq(libraryDecks.id, libraryCards.libraryDeckId))
          .where(inArray(libraryCards.id, ids))
  const byId = new Map(cards.map((c) => [c.id, c]))

  const byLevel = Object.fromEntries(LEVELS.map((l) => [l, [0, 0]])) as Record<
    Level,
    [number, number]
  >
  for (const { id, answer } of answers) {
    const card = byId.get(id)
    if (!card) continue
    const score = byLevel[card.level as Level]
    score[1]++
    if (answer !== null && normalize(answer) === normalize(card.meaning)) score[0]++
  }

  const level = levelFromScores(byLevel)
  const correct = LEVELS.reduce((n, l) => n + byLevel[l][0], 0)
  const total = LEVELS.reduce((n, l) => n + byLevel[l][1], 0)
  await db.insert(placementResults).values({ userId, level, correct, total, byLevel })
  return {
    level,
    correct,
    total,
    byLevel: LEVELS.map((l) => ({ level: l, correct: byLevel[l][0], total: byLevel[l][1] })),
  }
}
