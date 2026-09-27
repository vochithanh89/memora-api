import { and, eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { reviewLogs, studyProgress } from '../src/db/schema'
import { startOfLocalDay } from '../src/srs/time'
import { addCards, createDeck, registerClient, review, testDb, type TestClient } from './helpers'

type StudyResponse = {
  deck: { id: string; title: string; language: string }
  cards: { id: string; word: string; status: string }[]
  newRemaining: number | null
}
type Progress = { new: number; learning: number; mastered: number; due: number }

const getJson = async <T>(client: TestClient, path: string) =>
  (await (await client.request(path)).json()) as T

const deckProgress = async (client: TestClient, deckId: string) =>
  (await getJson<{ deck: { progress: Progress } }>(client, `/v1/decks/${deckId}`)).deck.progress

/** Dời lịch ôn của user về quá khứ để thẻ đến hạn ngay. */
async function makeDue(userId: string) {
  const { db, close } = testDb()
  try {
    await db
      .update(studyProgress)
      .set({ dueAt: sql`now() - interval '1 minute'` })
      .where(eq(studyProgress.userId, userId))
  } finally {
    await close()
  }
}

describe('study queue', () => {
  it('serves new cards up to the daily new-card limit across decks', async () => {
    const { client } = await registerClient()
    await client.request('/v1/me', { method: 'PATCH', json: { dailyNewLimit: 3 } })
    const deck = await createDeck(client)
    const cards = await addCards(client, deck.id, ['a', 'b', 'c', 'd', 'e'])

    const first = await getJson<StudyResponse>(client, `/v1/decks/${deck.id}/study`)
    expect(first.cards.map((c) => c.word)).toEqual(['a', 'b', 'c'])
    expect(first.newRemaining).toBe(3)

    // Học 2 thẻ mới ở deck khác cũng trừ vào giới hạn trong ngày
    const other = await createDeck(client, { title: 'Other' })
    const [x, y] = await addCards(client, other.id, ['x', 'y'])
    await review(client, x!.id, true)
    await review(client, y!.id, true)
    const second = await getJson<StudyResponse>(client, `/v1/decks/${deck.id}/study`)
    expect(second.newRemaining).toBe(1)
    expect(second.cards).toHaveLength(1)

    // Chế độ "học tất cả" bỏ qua lịch và giới hạn
    const all = await getJson<StudyResponse>(client, `/v1/decks/${deck.id}/study?mode=all`)
    expect(all.cards).toHaveLength(cards.length)
  })

  it('puts due cards before new cards', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    const [a] = await addCards(client, deck.id, ['a', 'b'])
    await review(client, a!.id, true)
    await makeDue(user.id)

    const queue = await getJson<StudyResponse>(client, `/v1/decks/${deck.id}/study`)
    expect(queue.cards.map((c) => [c.word, c.status])).toEqual([
      ['a', 'mastered'],
      ['b', 'new'],
    ])
  })
})

describe('POST /v1/reviews', () => {
  it('updates progress and schedules the next review with SM-2', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    const [card] = await addCards(client, deck.id, ['apple'])

    const res = await review(client, card!.id, true, { responseMs: 1500 })
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      progress: { status: string; intervalDays: number; dueAt: string }
    }
    expect(body.progress).toMatchObject({ status: 'mastered', intervalDays: 1 })
    // Ôn theo ngày: đến hạn từ 0 giờ sáng mai theo múi giờ của user (mặc định Asia/Ho_Chi_Minh)
    expect(body.progress.dueAt).toBe(
      startOfLocalDay(new Date(), 'Asia/Ho_Chi_Minh', 1).toISOString(),
    )

    // Đã ôn và chưa đến hạn → không còn trong hàng đợi
    const queue = await getJson<StudyResponse>(client, `/v1/decks/${deck.id}/study`)
    expect(queue.cards).toHaveLength(0)
  })

  it('brings forgotten cards back within minutes and tracks learning status', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    const [card] = await addCards(client, deck.id, ['apple'])

    const res = await review(client, card!.id, false)
    const body = (await res.json()) as { progress: { status: string; dueAt: string } }
    expect(body.progress.status).toBe('learning')
    expect(Date.parse(body.progress.dueAt) - Date.now()).toBeLessThan(11 * 60_000)

    await makeDue(user.id)
    expect(await getJson(client, '/v1/reviews/due/count')).toEqual({ count: 1 })
    const due = await getJson<{ cards: { id: string; deckTitle: string }[] }>(
      client,
      '/v1/reviews/due',
    )
    expect(due.cards).toEqual([expect.objectContaining({ id: card!.id, deckTitle: 'Test deck' })])
  })

  it('records every feature column the adaptive model needs', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    const [card] = await addCards(client, deck.id, ['apple'])
    await review(client, card!.id, true, { responseMs: 1200, source: 'quiz' })
    await review(client, card!.id, false, { responseMs: 4500 })

    const { db, close } = testDb()
    try {
      const logs = await db
        .select()
        .from(reviewLogs)
        .where(and(eq(reviewLogs.userId, user.id), eq(reviewLogs.cardId, card!.id)))
        .orderBy(reviewLogs.id)
      expect(logs).toHaveLength(2)
      expect(logs[0]).toMatchObject({
        recalled: true,
        responseMs: 1200,
        deltaDays: null,
        algorithm: 'sm2',
        source: 'quiz',
      })
      expect(logs[1]!.deltaDays).toBeGreaterThanOrEqual(0)
      expect(logs[1]).toMatchObject({ recalled: false, source: 'flashcard' })
    } finally {
      await close()
    }
  })

  it('ignores a retried request with the same clientReviewId', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    const [card] = await addCards(client, deck.id, ['apple'])
    const clientReviewId = crypto.randomUUID()

    expect((await review(client, card!.id, true, { clientReviewId })).status).toBe(201)
    const retry = await review(client, card!.id, true, { clientReviewId })
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({ duplicate: true })

    const { db, close } = testDb()
    try {
      const [progress] = await db
        .select({ reviewCount: studyProgress.reviewCount })
        .from(studyProgress)
        .where(eq(studyProgress.userId, user.id))
      expect(progress?.reviewCount).toBe(1)
    } finally {
      await close()
    }
  })

  it("rejects reviews of another user's card", async () => {
    const { client: owner } = await registerClient()
    const { client: other } = await registerClient()
    const deck = await createDeck(owner)
    const [card] = await addCards(owner, deck.id, ['apple'])
    expect((await review(other, card!.id, true)).status).toBe(404)
  })
})

describe('progress', () => {
  it('counts new / learning / mastered / due per deck and in the overview', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    const [a, b] = await addCards(client, deck.id, ['a', 'b', 'c', 'd'])

    expect(await deckProgress(client, deck.id)).toEqual({
      new: 4,
      learning: 0,
      mastered: 0,
      due: 0,
    })

    await review(client, a!.id, true)
    await review(client, b!.id, false)
    expect(await deckProgress(client, deck.id)).toMatchObject({ new: 2, learning: 1, mastered: 1 })

    await makeDue(user.id)
    expect((await deckProgress(client, deck.id)).due).toBe(2)

    const overview = await getJson<Record<string, unknown>>(client, '/v1/stats/overview')
    expect(overview).toMatchObject({
      deckCount: 1,
      totalCards: 4,
      learned: 2,
      mastered: 1,
      new: 2,
      due: 2,
      totalReviews: 2,
      reviewsToday: 2,
      accuracy: 0.5,
      streakDays: 1,
    })

    // Quên thẻ đã nhớ → chuyển về "chưa nhớ"
    await review(client, a!.id, false)
    expect(await deckProgress(client, deck.id)).toMatchObject({ learning: 2, mastered: 0 })
  })

  it('returns zeros and a null accuracy for a new account', async () => {
    const { client } = await registerClient()
    expect(await getJson(client, '/v1/stats/overview')).toMatchObject({
      learned: 0,
      totalReviews: 0,
      accuracy: null,
      streakDays: 0,
    })
  })
})
