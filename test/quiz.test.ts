import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { reviewLogs } from '../src/db/schema'
import { addCards, createDeck, registerOnboardedClient, review, testDb, type TestClient } from './helpers'

type Question = {
  cardId: string
  prompt: string
  options: string[]
  answerIndex: number
  word: string
  meaning: string
}
type Quiz = { deck: { id: string }; direction: string; questions: Question[] }

const getQuiz = async (client: TestClient, deckId: string, query = '') => {
  const res = await client.request(`/v1/decks/${deckId}/quiz${query}`)
  return { res, body: res.status === 200 ? ((await res.json()) as Quiz) : null }
}

const WORDS = ['apple', 'book', 'cat', 'dog', 'egg', 'fish']

describe('GET /v1/decks/:id/quiz', () => {
  it('builds 4-option questions with the correct answer index', async () => {
    const { client } = await registerOnboardedClient()
    const deck = await createDeck(client)
    await addCards(client, deck.id, WORDS)

    const { res, body } = await getQuiz(client, deck.id, '?count=5')
    expect(res.status).toBe(200)
    expect(body!.direction).toBe('word_to_meaning')
    expect(body!.questions).toHaveLength(5)
    for (const q of body!.questions) {
      expect(q.options).toHaveLength(4)
      expect(new Set(q.options).size).toBe(4)
      expect(q.prompt).toBe(q.word)
      expect(q.options[q.answerIndex]).toBe(q.meaning)
    }
    // Mỗi thẻ chỉ hỏi một lần
    expect(new Set(body!.questions.map((q) => q.cardId)).size).toBe(5)
  })

  it('asks for the word when the direction is meaning_to_word', async () => {
    const { client } = await registerOnboardedClient()
    const deck = await createDeck(client)
    await addCards(client, deck.id, WORDS)

    const { body } = await getQuiz(client, deck.id, '?direction=meaning_to_word')
    // count mặc định 10 nhưng deck chỉ có 6 thẻ
    expect(body!.questions).toHaveLength(6)
    for (const q of body!.questions) {
      expect(q.prompt).toBe(q.meaning)
      expect(q.options[q.answerIndex]).toBe(q.word)
    }
  })

  it('puts "not remembered" cards first', async () => {
    const { client } = await registerOnboardedClient()
    const deck = await createDeck(client)
    const cards = await addCards(client, deck.id, WORDS)
    const forgotten = cards.find((c) => c.word === 'dog')!
    await review(client, forgotten.id, false)

    const { body } = await getQuiz(client, deck.id, '?count=1')
    expect(body!.questions[0]!.cardId).toBe(forgotten.id)
  })

  it('borrows distractors from other decks when the deck is small', async () => {
    const { client } = await registerOnboardedClient()
    const small = await createDeck(client, { title: 'Small' })
    await addCards(client, small.id, ['sun', 'moon'])

    // Chỉ có 2 thẻ trong toàn bộ tài khoản → 2 đáp án
    const alone = await getQuiz(client, small.id)
    expect(alone.body!.questions[0]!.options).toHaveLength(2)

    const other = await createDeck(client, { title: 'Other' })
    await addCards(client, other.id, ['star', 'sky', 'cloud'])
    const { body } = await getQuiz(client, small.id)
    expect(body!.questions).toHaveLength(2)
    for (const q of body!.questions) {
      expect(q.options).toHaveLength(4)
      expect(q.options[q.answerIndex]).toBe(q.meaning)
    }
  })

  it('needs at least 2 cards', async () => {
    const { client } = await registerOnboardedClient()
    const deck = await createDeck(client)
    await addCards(client, deck.id, ['lonely'])
    const { res } = await getQuiz(client, deck.id)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'quiz_not_enough_cards',
    )
  })

  it("returns 404 for another user's deck and validates the query", async () => {
    const owner = await registerOnboardedClient()
    const deck = await createDeck(owner.client)
    await addCards(owner.client, deck.id, WORDS)
    const { client: stranger } = await registerOnboardedClient()
    expect((await getQuiz(stranger, deck.id)).res.status).toBe(404)
    expect((await getQuiz(owner.client, deck.id, '?count=0')).res.status).toBe(400)
    expect((await getQuiz(owner.client, deck.id, '?direction=sideways')).res.status).toBe(400)
  })

  it('records quiz answers as reviews with source = quiz', async () => {
    const { client, user } = await registerOnboardedClient()
    const deck = await createDeck(client)
    await addCards(client, deck.id, WORDS)
    const { body } = await getQuiz(client, deck.id, '?count=1')
    const cardId = body!.questions[0]!.cardId

    const res = await review(client, cardId, true, { source: 'quiz' })
    expect(res.status).toBe(201)

    const { db, close } = testDb()
    try {
      const [log] = await db
        .select({ source: reviewLogs.source })
        .from(reviewLogs)
        .where(and(eq(reviewLogs.userId, user.id), eq(reviewLogs.cardId, cardId)))
      expect(log?.source).toBe('quiz')
    } finally {
      await close()
    }
  })
})
