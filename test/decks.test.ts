import { describe, expect, it } from 'vitest'
import { addCards, createDeck, registerClient, registerOnboardedClient, TestClient } from './helpers'

type DeckResponse = {
  id: string
  title: string
  description: string | null
  language: string
  cardCount: number
  progress: { new: number; learning: number; mastered: number; due: number }
}

describe('decks', () => {
  it('creates, reads, updates and deletes a deck', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client, { title: '  IELTS Core ', description: '' })
    expect(deck).toMatchObject({
      title: 'IELTS Core',
      description: null,
      language: 'en',
      cardCount: 0,
      progress: { new: 0, learning: 0, mastered: 0, due: 0 },
    })

    const patched = await client.request(`/v1/decks/${deck.id}`, {
      method: 'PATCH',
      json: { title: 'IELTS Advanced', language: 'en-GB' },
    })
    expect(await patched.json()).toMatchObject({
      deck: { title: 'IELTS Advanced', language: 'en-GB' },
    })

    expect((await client.request(`/v1/decks/${deck.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await client.request(`/v1/decks/${deck.id}`)).status).toBe(404)
  })

  it("hides other users' decks behind 404", async () => {
    const { client: owner } = await registerClient()
    const { client: other } = await registerClient()
    const deck = await createDeck(owner)

    for (const [method, json] of [
      ['GET', undefined],
      ['PATCH', { title: 'hacked' }],
      ['DELETE', undefined],
    ] as const) {
      const res = await other.request(`/v1/decks/${deck.id}`, { method, json })
      expect(res.status).toBe(404)
    }
    expect((await other.request(`/v1/decks/${deck.id}/cards`)).status).toBe(404)
    expect((await other.request('/v1/decks/not-a-uuid')).status).toBe(404)
  })

  it('lists only my decks with pagination, search and sorting', async () => {
    const { client } = await registerOnboardedClient()
    const { client: other } = await registerClient()
    await createDeck(other, { title: 'Không phải của tôi' })
    for (const title of ['Động vật', 'Du lịch', 'Công nghệ', 'Thời tiết', '100% đúng_ý']) {
      await createDeck(client, { title })
    }

    const page1 = (await (await client.request('/v1/decks?limit=2&sort=title')).json()) as {
      items: DeckResponse[]
      total: number
    }
    expect(page1.total).toBe(5)
    expect(page1.items).toHaveLength(2)

    const page3 = (await (await client.request('/v1/decks?limit=2&page=3&sort=title')).json()) as {
      items: DeckResponse[]
    }
    expect(page3.items).toHaveLength(1)

    const search = async (q: string) =>
      (
        (await (await client.request(`/v1/decks?q=${encodeURIComponent(q)}`)).json()) as {
          items: DeckResponse[]
        }
      ).items.map((d) => d.title)
    expect(await search('động')).toEqual(['Động vật'])
    expect(await search('DU LỊCH')).toEqual(['Du lịch'])
    // % và _ được tìm đúng nghĩa đen, không phải ký tự đại diện
    expect(await search('%')).toEqual(['100% đúng_ý'])
    expect(await search('_')).toEqual(['100% đúng_ý'])
  })

  it('validates input', async () => {
    const { client } = await registerClient()
    const res = await client.request('/v1/decks', { json: { title: '', language: 'english!' } })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { fields: Record<string, string> } }
    expect(Object.keys(body.error.fields).sort()).toEqual(['language', 'title'])
  })

  it('requires authentication', async () => {
    expect((await new TestClient().request('/v1/decks')).status).toBe(401)
  })

  it('keeps cardCount in sync and cascades deletes', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    const [card] = await addCards(client, deck.id, ['alpha', 'beta', 'gamma'])
    await client.request(`/v1/cards/${card!.id}`, { method: 'DELETE' })

    const res = (await (await client.request(`/v1/decks/${deck.id}`)).json()) as {
      deck: DeckResponse
    }
    expect(res.deck.cardCount).toBe(2)
    expect(res.deck.progress.new).toBe(2)
  })
})
