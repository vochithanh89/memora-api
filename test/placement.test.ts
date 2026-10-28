import { eq, inArray } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { libraryCards, placementResults } from '../src/db/schema'
import { levelFromScores, PASS_MARK, QUESTIONS_PER_LEVEL } from '../src/services/placement'
import { registerClient, testDb, TestClient } from './helpers'

type Question = { id: string; word: string; level: string; options: string[] }
type Result = {
  level: string
  correct: number
  total: number
  byLevel: { level: string; correct: number; total: number }[]
}

describe('levelFromScores', () => {
  it('is the highest level such that every level up to it is passed', () => {
    const scores = (a: number[]) =>
      Object.fromEntries(
        ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].map((l, i) => [l, [a[i]!, 5]]),
      ) as Parameters<typeof levelFromScores>[0]
    expect(levelFromScores(scores([5, 5, 4, 2, 4, 1]))).toBe('B1') // C1 đạt nhưng B2 trượt
    expect(levelFromScores(scores([5, 5, 5, 5, 5, 5]))).toBe('C2')
    expect(levelFromScores(scores([1, 0, 0, 0, 0, 0]))).toBe('A1') // tối thiểu A1
    expect(PASS_MARK).toBe(3)
  })
})

describe('placement test API', () => {
  it('serves questions per level without revealing the answer', async () => {
    const { client } = await registerClient()
    const res = await client.request('/v1/placement-test')
    expect(res.status).toBe(200)
    const { questions } = (await res.json()) as { questions: Question[] }
    expect(questions).toHaveLength(6 * QUESTIONS_PER_LEVEL)
    for (const level of ['A1', 'A2', 'B1', 'B2', 'C1', 'C2']) {
      expect(questions.filter((q) => q.level === level)).toHaveLength(QUESTIONS_PER_LEVEL)
    }
    for (const q of questions) {
      expect(q.options).toHaveLength(4)
      expect(new Set(q.options).size).toBe(4)
      expect(q).not.toHaveProperty('answer')
      expect(q).not.toHaveProperty('meaning')
    }
  })

  it('grades on the server and stores the result', async () => {
    const { client, user } = await registerClient()
    const { questions } = (await (await client.request('/v1/placement-test')).json()) as {
      questions: Question[]
    }

    // Đáp án đúng lấy thẳng từ DB; người làm biết tới B1, từ B2 trở lên chọn "Tôi không biết"
    const { db, close } = testDb()
    try {
      const meanings = new Map(
        (
          await db
            .select({ id: libraryCards.id, meaning: libraryCards.meaning })
            .from(libraryCards)
            .where(
              inArray(
                libraryCards.id,
                questions.map((q) => q.id),
              ),
            )
        ).map((c) => [c.id, c.meaning]),
      )
      const known = new Set(['A1', 'A2', 'B1'])
      const answers = questions.map((q) => ({
        id: q.id,
        answer: known.has(q.level) ? meanings.get(q.id)! : null,
      }))

      const res = await client.request('/v1/placement-test', { json: { answers } })
      expect(res.status).toBe(200)
      const result = (await res.json()) as Result
      expect(result.level).toBe('B1')
      expect(result).toMatchObject({ correct: 15, total: 30 })
      expect(result.byLevel.find((l) => l.level === 'B2')).toEqual({
        level: 'B2',
        correct: 0,
        total: 5,
      })

      const [saved] = await db
        .select({ level: placementResults.level, correct: placementResults.correct })
        .from(placementResults)
        .where(eq(placementResults.userId, user.id))
      expect(saved).toEqual({ level: 'B1', correct: 15 })
    } finally {
      await close()
    }
  })

  it('validates input and requires authentication', async () => {
    const { client } = await registerClient()
    expect((await client.request('/v1/placement-test', { json: { answers: [] } })).status).toBe(400)
    expect(
      (
        await client.request('/v1/placement-test', {
          json: { answers: [{ id: 'x', answer: 'a' }] },
        })
      ).status,
    ).toBe(400)
    expect((await new TestClient().request('/v1/placement-test')).status).toBe(401)
  })
})
