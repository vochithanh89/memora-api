import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { aiGenerationLogs, studyProgress, wordDifficulty } from '../src/db/schema'
import { initialState } from '../src/srs/sm2'
import { difficultyItems, geminiJson, isDifficultyCall, mockGemini } from './fakes'
import { addCards, createDeck, registerClient, review, testDb } from './helpers'

type CardRow = { id: string; word: string; difficulty: number | null; wordLevel: string | null }

const uniqueWord = (base: string) => `${base}${crypto.randomUUID().slice(0, 6)}`

describe('initialState (F17)', () => {
  it('maps difficulty to the starting ease factor', () => {
    expect(initialState(null).easeFactor).toBe(2.5)
    expect(initialState(5).easeFactor).toBe(2.5)
    expect(initialState(1).easeFactor).toBe(2.9)
    expect(initialState(10).easeFactor).toBe(2.0)
    expect(initialState(8).easeFactor).toBe(2.2)
  })
})

describe('word difficulty scored by AI', () => {
  it('scores new cards in the background and returns difficulty with the cards', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    const easy = uniqueWord('easy')
    const hard = uniqueWord('hard')
    mockGemini((call) =>
      isDifficultyCall(call)
        ? geminiJson({
            items: difficultyItems(call, 0, '').map((item) =>
              item.word.startsWith('hard')
                ? { ...item, score: 9, level: 'C1' }
                : { ...item, score: 2, level: 'A1' },
            ),
          })
        : new Response('unexpected', { status: 500 }),
    )
    await addCards(client, deck.id, [easy, hard])

    // Chấm chạy sau khi response đã gửi: chờ cho tới khi thẻ có độ khó
    const cards = await vi.waitFor(
      async () => {
        const res = await client.request(`/v1/decks/${deck.id}/cards`)
        const list = ((await res.json()) as { cards: CardRow[] }).cards
        if (list.some((c) => c.difficulty === null)) throw new Error('not scored yet')
        return list
      },
      { timeout: 10_000, interval: 200 },
    )
    const by = Object.fromEntries(cards.map((c) => [c.word, c]))
    expect(by[easy]).toMatchObject({ difficulty: 2, wordLevel: 'A1' })
    expect(by[hard]).toMatchObject({ difficulty: 9, wordLevel: 'C1' })

    // Một lần gọi cho cả lô; không tính vào lượt AI của người dùng
    const quota = (await (await client.request('/v1/ai/quota')).json()) as { used: number }
    expect(quota.used).toBe(0)
    const { db, close } = testDb()
    try {
      const logs = await db
        .select({ task: aiGenerationLogs.task, status: aiGenerationLogs.status })
        .from(aiGenerationLogs)
        .where(eq(aiGenerationLogs.userId, user.id))
      expect(logs).toEqual([{ task: 'difficulty', status: 'success' }])
    } finally {
      await close()
    }
  })

  it('starts hard words with a lower ease factor', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    const word = uniqueWord('ephemeral')
    const { db, close } = testDb()
    try {
      // Độ khó đã có sẵn (vd từ người học khác) → không cần chờ chấm
      await db
        .insert(wordDifficulty)
        .values({ word, language: 'en', score: 10, cefrLevel: 'C2', model: 'test' })
      const [card] = await addCards(client, deck.id, [word])
      await review(client, card!.id, true, { responseMs: 1500 })
      const [progress] = await db
        .select({ easeFactor: studyProgress.easeFactor })
        .from(studyProgress)
        .where(and(eq(studyProgress.userId, user.id), eq(studyProgress.cardId, card!.id)))
      // EF₀ = 2,0 (độ khó 10), nhớ nhanh (điểm 5) → +0,1
      expect(progress!.easeFactor).toBeCloseTo(2.1, 5)
    } finally {
      await close()
    }
  })
})
