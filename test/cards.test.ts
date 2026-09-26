import { describe, expect, it } from 'vitest'
import { addCards, createDeck, registerClient } from './helpers'

type Card = { id: string; word: string; meaning: string; ipa: string | null; status: string }

describe('cards', () => {
  it('creates cards and reports duplicates regardless of case and spacing', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    await addCards(client, deck.id, ['Apple'])

    const res = await client.request(`/v1/decks/${deck.id}/cards`, {
      json: {
        cards: [
          { word: '  apple ', meaning: 'quả táo' },
          { word: 'take  off', meaning: 'cất cánh', ipa: '' },
          { word: 'Take off', meaning: 'cởi ra' },
        ],
      },
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { created: Card[]; duplicates: string[] }
    expect(body.created.map((c) => c.word)).toEqual(['take  off'])
    expect(body.created[0]).toMatchObject({ ipa: null, status: 'new' })
    // Từ đã được trim khi validate
    expect(body.duplicates.sort()).toEqual(['Take off', 'apple'])
  })

  it('accepts a single card body', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    const res = await client.request(`/v1/decks/${deck.id}/cards`, {
      json: { word: 'serendipity', meaning: 'sự tình cờ may mắn', partOfSpeech: 'noun' },
    })
    expect(res.status).toBe(201)
  })

  it('updates and deletes a card, rejecting duplicate words', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    const [apple, banana] = await addCards(client, deck.id, ['apple', 'banana'])

    const ok = await client.request(`/v1/cards/${apple!.id}`, {
      method: 'PATCH',
      json: { meaning: 'táo', ipa: '/ˈæp.əl/' },
    })
    expect(await ok.json()).toMatchObject({ card: { meaning: 'táo', ipa: '/ˈæp.əl/' } })

    // Đổi hoa thường của chính nó thì được
    const recase = await client.request(`/v1/cards/${apple!.id}`, {
      method: 'PATCH',
      json: { word: 'Apple' },
    })
    expect(recase.status).toBe(200)

    const clash = await client.request(`/v1/cards/${banana!.id}`, {
      method: 'PATCH',
      json: { word: 'APPLE' },
    })
    expect(clash.status).toBe(409)
    expect(await clash.json()).toMatchObject({ error: { code: 'card_duplicate' } })

    expect((await client.request(`/v1/cards/${banana!.id}`, { method: 'DELETE' })).status).toBe(204)
    const list = (await (await client.request(`/v1/decks/${deck.id}/cards`)).json()) as {
      cards: Card[]
    }
    expect(list.cards.map((c) => c.word)).toEqual(['Apple'])
  })

  it("does not allow touching another user's cards", async () => {
    const { client: owner } = await registerClient()
    const { client: other } = await registerClient()
    const deck = await createDeck(owner)
    const [card] = await addCards(owner, deck.id, ['secret'])

    const patch = await other.request(`/v1/cards/${card!.id}`, {
      method: 'PATCH',
      json: { meaning: 'x' },
    })
    expect(patch.status).toBe(404)
    expect((await other.request(`/v1/cards/${card!.id}`, { method: 'DELETE' })).status).toBe(404)
    const add = await other.request(`/v1/decks/${deck.id}/cards`, {
      json: { word: 'x', meaning: 'y' },
    })
    expect(add.status).toBe(404)
  })
})

describe('CSV import', () => {
  type ImportResult = {
    rows: { line: number; error?: string; duplicate?: boolean }[]
    valid: number
    created: number
  }

  it('previews rows with per-line errors and duplicates, then imports only valid rows', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    await addCards(client, deck.id, ['existing'])

    const csv = [
      'Word,Meaning,IPA,POS,Example',
      'apple,quả táo,/ˈæp.əl/,noun,"I eat an apple, every day."',
      ',missing word,,,',
      'existing,đã có,,,',
      'Apple,trùng trong file,,,',
      'book,quyển sách,,,',
    ].join('\n')

    const preview = await client.request(`/v1/decks/${deck.id}/cards/import`, {
      json: { csv, dryRun: true },
    })
    expect(preview.status).toBe(200)
    const p = (await preview.json()) as ImportResult
    expect(p.valid).toBe(2)
    expect(p.created).toBe(0)
    expect(p.rows.find((r) => r.line === 3)?.error).toMatch(/^word/)
    expect(p.rows.filter((r) => r.duplicate).map((r) => r.line)).toEqual([4, 5])

    const commit = await client.request(`/v1/decks/${deck.id}/cards/import`, {
      json: { csv, dryRun: false },
    })
    expect(commit.status).toBe(201)
    expect(((await commit.json()) as ImportResult).created).toBe(2)

    const list = (await (await client.request(`/v1/decks/${deck.id}/cards`)).json()) as {
      cards: (Card & { example: string })[]
    }
    expect(list.cards.find((c) => c.word === 'apple')?.example).toBe('I eat an apple, every day.')
  })

  it('reads headerless files in the default column order', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    const res = await client.request(`/v1/decks/${deck.id}/cards/import`, {
      json: { csv: 'cat\tcon mèo\ndog\tcon chó', dryRun: false },
    })
    expect(((await res.json()) as ImportResult).created).toBe(2)
  })

  it('rejects empty and oversized files', async () => {
    const { client } = await registerClient()
    const deck = await createDeck(client)
    const importCsv = (csv: string) =>
      client.request(`/v1/decks/${deck.id}/cards/import`, { json: { csv, dryRun: true } })

    const empty = await importCsv('word,meaning\n')
    expect(await empty.json()).toMatchObject({ error: { code: 'import_empty' } })

    const big = Array.from({ length: 2001 }, (_, i) => `w${i},m${i}`).join('\n')
    expect(await (await importCsv(big)).json()).toMatchObject({
      error: { code: 'import_too_large' },
    })
  })
})
