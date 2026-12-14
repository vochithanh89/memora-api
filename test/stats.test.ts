import { and, eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { reviewLogs, studyProgress } from '../src/db/schema'
import { FORGETTING_BUCKETS } from '../src/services/stats'
import { addCards, createDeck, registerOnboardedClient, review, testDb, type TestClient } from './helpers'

type Day = { date: string; reviews: number; recalled: number; newCards: number }
type Bucket = { label: string; reviews: number; recallRate: number | null }

const timeline = async (client: TestClient, days?: number) =>
  (
    (await (await client.request(`/v1/stats/timeline${days ? `?days=${days}` : ''}`)).json()) as {
      days: Day[]
    }
  ).days

const curve = async (client: TestClient) =>
  ((await (await client.request('/v1/stats/forgetting-curve')).json()) as { buckets: Bucket[] })
    .buckets

/** Ngày YYYY-MM-DD theo giờ Việt Nam (múi giờ mặc định của user test), lùi `back` ngày */
const vnDate = (back = 0) =>
  new Date(Date.now() + 7 * 3600_000 - back * 86_400_000).toISOString().slice(0, 10)

describe('GET /v1/stats/timeline', () => {
  it('counts reviews per local day, including days without study', async () => {
    const { client, user } = await registerOnboardedClient()
    const deck = await createDeck(client)
    const [a, b, c] = await addCards(client, deck.id, ['one', 'two', 'three'])
    await review(client, a!.id, true)
    await review(client, b!.id, true)
    await review(client, c!.id, false)

    // Chuyển một lượt ôn về 2 ngày trước
    const { db, close } = testDb()
    try {
      await db
        .update(reviewLogs)
        .set({ reviewedAt: sql`now() - interval '2 days'` })
        .where(and(eq(reviewLogs.userId, user.id), eq(reviewLogs.cardId, c!.id)))
    } finally {
      await close()
    }

    const days = await timeline(client, 7)
    expect(days).toHaveLength(7)
    expect(days.at(-1)).toEqual({ date: vnDate(0), reviews: 2, recalled: 2, newCards: 2 })
    expect(days.at(-3)).toEqual({ date: vnDate(2), reviews: 1, recalled: 0, newCards: 1 })
    expect(days.filter((d) => d.reviews === 0)).toHaveLength(5)
    // Mặc định 30 ngày
    expect(await timeline(client)).toHaveLength(30)
  })

  it('validates the range', async () => {
    const { client } = await registerOnboardedClient()
    expect((await client.request('/v1/stats/timeline?days=0')).status).toBe(400)
    expect((await client.request('/v1/stats/forgetting-curve?days=999')).status).toBe(400)
  })
})

describe('GET /v1/stats/forgetting-curve', () => {
  it('groups flashcard reviews by days since the previous review', async () => {
    const { client, user } = await registerOnboardedClient()
    const deck = await createDeck(client)
    const [card] = await addCards(client, deck.id, ['curve'])

    const { db, close } = testDb()
    try {
      const log = (deltaDays: number | null, recalled: boolean, source = 'flashcard') => ({
        clientReviewId: crypto.randomUUID(),
        userId: user.id,
        cardId: card!.id,
        recalled,
        responseMs: 2000,
        deltaDays,
        algorithm: 'sm2' as const,
        source: source as 'flashcard' | 'quiz',
      })
      await db.insert(reviewLogs).values([
        log(null, true), // lần đầu: không tính
        log(0.01, true), // trong ngày
        log(0.5, false), // trong ngày
        log(1.2, true), // 1 ngày
        log(5, true), // 4–7 ngày
        log(5, false), // 4–7 ngày
        log(6, true, 'quiz'), // trắc nghiệm: không tính
        log(45, false), // trên 1 tháng
      ])
    } finally {
      await close()
    }

    const buckets = await curve(client)
    expect(buckets.map((b) => b.label)).toEqual(FORGETTING_BUCKETS.map((b) => b.label))
    const by = Object.fromEntries(buckets.map((b) => [b.label, b]))
    expect(by['Trong ngày']).toMatchObject({ reviews: 2, recallRate: 0.5 })
    expect(by['1 ngày']).toMatchObject({ reviews: 1, recallRate: 1 })
    expect(by['2–3 ngày']).toMatchObject({ reviews: 0, recallRate: null })
    expect(by['4–7 ngày']).toMatchObject({ reviews: 2, recallRate: 0.5 })
    expect(by['Trên 1 tháng']).toMatchObject({ reviews: 1, recallRate: 0 })
  })
})

describe('recallProbability on cards', () => {
  it('is null for new cards and decays with time since the last review', async () => {
    const { client, user } = await registerOnboardedClient()
    const deck = await createDeck(client)
    const [fresh, sm2, hlr] = await addCards(client, deck.id, ['fresh', 'sm2', 'hlr'])
    await review(client, sm2!.id, true)
    await review(client, hlr!.id, true)

    const { db, close } = testDb()
    try {
      // SM-2: khoảng ôn 1 ngày, đã qua 2 ngày → 0,9² = 0,81
      await db
        .update(studyProgress)
        .set({ lastReviewedAt: sql`now() - interval '2 days'` })
        .where(and(eq(studyProgress.userId, user.id), eq(studyProgress.cardId, sm2!.id)))
      // Có half-life 4 ngày, đã qua 4 ngày → 0,5
      await db
        .update(studyProgress)
        .set({ halfLife: 4, lastReviewedAt: sql`now() - interval '4 days'` })
        .where(and(eq(studyProgress.userId, user.id), eq(studyProgress.cardId, hlr!.id)))
    } finally {
      await close()
    }

    const res = await client.request(`/v1/decks/${deck.id}/cards`)
    const { cards } = (await res.json()) as {
      cards: { id: string; recallProbability: number | null }[]
    }
    const p = (id: string) => cards.find((c) => c.id === id)!.recallProbability
    expect(p(fresh!.id)).toBeNull()
    expect(p(sm2!.id)).toBeCloseTo(0.81, 3)
    expect(p(hlr!.id)).toBeCloseTo(0.5, 3)

    // Hàng đợi học cũng có giá trị này
    const study = (await (await client.request(`/v1/decks/${deck.id}/study?mode=all`)).json()) as {
      cards: { id: string; recallProbability: number | null }[]
    }
    expect(study.cards.find((c) => c.id === sm2!.id)!.recallProbability).toBeCloseTo(0.81, 3)
  })

  it('stays near 0 instead of failing for cards left unreviewed for a long time', async () => {
    const { client, user } = await registerOnboardedClient()
    const deck = await createDeck(client)
    const [forgot, hlr] = await addCards(client, deck.id, ['forgot', 'hlr'])
    await review(client, forgot!.id, false)
    await review(client, hlr!.id, true)

    // Thẻ quên có khoảng ôn 10 phút: 60 ngày → 0,9^8640, Postgres báo underflow nếu không chặn
    const { db, close } = testDb()
    try {
      await db
        .update(studyProgress)
        .set({
          lastReviewedAt: sql`now() - interval '60 days'`,
          dueAt: sql`now() - interval '60 days'`,
        })
        .where(and(eq(studyProgress.userId, user.id), eq(studyProgress.cardId, forgot!.id)))
      await db
        .update(studyProgress)
        .set({
          halfLife: 0.01,
          lastReviewedAt: sql`now() - interval '60 days'`,
          dueAt: sql`now() - interval '59 days'`,
        })
        .where(and(eq(studyProgress.userId, user.id), eq(studyProgress.cardId, hlr!.id)))
    } finally {
      await close()
    }

    for (const path of [
      `/v1/decks/${deck.id}/cards`,
      `/v1/decks/${deck.id}/study?mode=all`,
      '/v1/reviews/due',
    ]) {
      const res = await client.request(path)
      expect(res.status, path).toBe(200)
      const { cards } = (await res.json()) as { cards: { recallProbability: number | null }[] }
      expect(cards).toHaveLength(2)
      for (const card of cards) expect(card.recallProbability).toBeCloseTo(0, 6)
    }
  })
})
