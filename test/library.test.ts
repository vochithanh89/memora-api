import { describe, expect, it } from 'vitest'
import { CEFR_LEVELS, LIBRARY_DECKS } from '../data/library'
import { validateLibrary } from '../scripts/seed-library'
import { registerOnboardedClient, TestClient } from './helpers'

type LibraryItem = {
  id: string
  slug: string
  title: string
  level: string
  cardCount: number
  sampleWords: string[]
  addedDeckId: string | null
}
type AddResult = { deck: { id: string; title: string; cardCount: number }; alreadyAdded: boolean }

const listLibrary = async (client: TestClient, query = '') =>
  ((await (await client.request(`/v1/library${query}`)).json()) as { items: LibraryItem[] }).items

describe('library data', () => {
  it('is valid and covers every CEFR level', () => {
    expect(validateLibrary(LIBRARY_DECKS)).toEqual([])
    for (const level of CEFR_LEVELS) {
      expect(LIBRARY_DECKS.some((d) => d.level === level)).toBe(true)
    }
  })
})

describe('GET /v1/library', () => {
  it('lists every deck in level order with sample words', async () => {
    const { client } = await registerOnboardedClient()
    const items = await listLibrary(client)
    expect(items.map((d) => d.slug)).toEqual(LIBRARY_DECKS.map((d) => d.slug))

    const first = items[0]!
    const source = LIBRARY_DECKS[0]!
    expect(first).toMatchObject({ level: 'A1', cardCount: source.cards.length, addedDeckId: null })
    expect(first.sampleWords).toEqual(source.cards.slice(0, 4).map(([word]) => word))
  })

  it('filters by level and searches title or topic', async () => {
    const { client } = await registerOnboardedClient()
    const b2 = await listLibrary(client, '?level=B2')
    expect(b2.length).toBeGreaterThan(0)
    expect(b2.every((d) => d.level === 'B2')).toBe(true)

    const search = await listLibrary(client, `?q=${encodeURIComponent('môi trường')}`)
    expect(search.map((d) => d.slug)).toContain('b2-environment')

    const invalid = await client.request('/v1/library?level=Z9')
    expect(invalid.status).toBe(400)
  })

  it('requires authentication', async () => {
    expect((await new TestClient().request('/v1/library')).status).toBe(401)
  })
})

describe('GET /v1/library/:id', () => {
  it('returns the deck with its cards in order', async () => {
    const { client } = await registerOnboardedClient()
    const [first] = await listLibrary(client)
    const res = await client.request(`/v1/library/${first!.id}`)
    const body = (await res.json()) as {
      deck: LibraryItem
      cards: { word: string; ipa: string; meaning: string }[]
    }
    expect(body.cards.map((c) => c.word)).toEqual(LIBRARY_DECKS[0]!.cards.map(([w]) => w))
    expect(body.cards[0]!.ipa).toMatch(/^\/.+\/$/)
    expect((await client.request('/v1/library/not-a-uuid')).status).toBe(404)
  })
})

describe('POST /v1/library/:id/add', () => {
  it('copies the deck into my decks and marks it as added', async () => {
    const { client } = await registerOnboardedClient()
    const [first] = await listLibrary(client)

    const res = await client.request(`/v1/library/${first!.id}/add`, { method: 'POST' })
    expect(res.status).toBe(201)
    const { deck, alreadyAdded } = (await res.json()) as AddResult
    expect(alreadyAdded).toBe(false)
    expect(deck).toMatchObject({ title: first!.title, cardCount: first!.cardCount })

    // Thẻ giữ đúng thứ tự của bộ mẫu và học được ngay
    const cards = (await (await client.request(`/v1/decks/${deck.id}/cards`)).json()) as {
      cards: { word: string; status: string }[]
    }
    expect(cards.cards.map((c) => c.word)).toEqual(LIBRARY_DECKS[0]!.cards.map(([w]) => w))
    expect(cards.cards.every((c) => c.status === 'new')).toBe(true)

    const [updated] = await listLibrary(client)
    expect(updated!.addedDeckId).toBe(deck.id)
  })

  it('returns the existing copy instead of adding the same deck twice', async () => {
    const { client } = await registerOnboardedClient()
    const [first] = await listLibrary(client)
    const add = () => client.request(`/v1/library/${first!.id}/add`, { method: 'POST' })

    const created = (await (await add()).json()) as AddResult
    const again = await add()
    expect(again.status).toBe(200)
    expect(((await again.json()) as AddResult).deck.id).toBe(created.deck.id)

    const decks = (await (await client.request('/v1/decks')).json()) as { total: number }
    expect(decks.total).toBe(1)
  })

  it('keeps copies independent between users and from the library', async () => {
    const { client: alice } = await registerOnboardedClient()
    const { client: bob } = await registerOnboardedClient()
    const [first] = await listLibrary(alice)

    const aliceDeck = (
      (await (
        await alice.request(`/v1/library/${first!.id}/add`, { method: 'POST' })
      ).json()) as AddResult
    ).deck
    // Bob chưa thêm bộ này
    expect((await listLibrary(bob))[0]!.addedDeckId).toBeNull()

    // Alice sửa bản sao của mình
    const cards = (await (await alice.request(`/v1/decks/${aliceDeck.id}/cards`)).json()) as {
      cards: { id: string }[]
    }
    await alice.request(`/v1/cards/${cards.cards[0]!.id}`, {
      method: 'PATCH',
      json: { meaning: 'đã sửa' },
    })
    const library = (await (await bob.request(`/v1/library/${first!.id}`)).json()) as {
      cards: { meaning: string }[]
    }
    expect(library.cards[0]!.meaning).not.toBe('đã sửa')

    // Xóa bản sao thì có thể thêm lại
    await alice.request(`/v1/decks/${aliceDeck.id}`, { method: 'DELETE' })
    expect((await listLibrary(alice))[0]!.addedDeckId).toBeNull()
  })
})

describe('age groups (F15)', () => {
  it('filters the library by age group', async () => {
    const { client } = await registerOnboardedClient()
    const res = await client.request('/v1/library?age=kids')
    const items = ((await res.json()) as { items: { level: string; ageGroups: string[] }[] }).items
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((d) => d.ageGroups.includes('kids'))).toBe(true)
    // Bộ cho trẻ em chỉ ở A1–A2
    expect(items.every((d) => ['A1', 'A2'].includes(d.level))).toBe(true)
    expect((await client.request('/v1/library?age=seniors')).status).toBe(400)
  })

  it('recommends only decks for the age group given in the survey', async () => {
    const { client } = await registerOnboardedClient()
    await client.request('/v1/me/learning-profile', {
      method: 'PUT',
      json: {
        level: 'B2',
        targetLevel: 'C1',
        goals: ['work'],
        interests: ['work_business'],
        dailyMinutes: 10,
        ageGroup: 'teens',
      },
    })
    const res = await client.request('/v1/library/recommended?limit=12')
    const items = ((await res.json()) as { items: { slug: string; ageGroups: string[] }[] }).items
    expect(items.length).toBe(12)
    expect(items.every((d) => d.ageGroups.includes('teens'))).toBe(true)
    // Bộ "Công việc & sự nghiệp" dành cho người lớn: không gợi ý cho thiếu niên
    expect(items.map((d) => d.slug)).not.toContain('b1-work-career')
  })
})
