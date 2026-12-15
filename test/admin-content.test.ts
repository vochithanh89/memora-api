import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { adminAuditLogs, aiCache, decks, users, wordDifficulty } from '../src/db/schema'
import { addCards, createDeck, registerClient, registerOnboardedClient, review, testDb, TestClient } from './helpers'

// F18 đợt 2–3: nội dung (thư viện, độ khó từ, kết quả AI) và hệ thống (cấu hình, trạng thái, log AI).
// Test chạy song song trên cùng DB: chỉ đổi cấu hình không test nào khác dựa vào (banner thông báo).

async function registerAdmin() {
  const result = await registerClient()
  const { db, close } = testDb()
  await db.update(users).set({ role: 'admin' }).where(eq(users.id, result.user.id))
  await close()
  return result
}

async function json<T>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res
  expect(r.status, await r.clone().text()).toBe(status)
  return r.status === 204 ? (undefined as T) : ((await r.json()) as T)
}

const suffix = () => crypto.randomUUID().slice(0, 8)

type LibraryDeck = { id: string; slug: string; cardCount: number; isPublished: boolean }

function deckInput(overrides: Record<string, unknown> = {}) {
  return {
    slug: `test-deck-${suffix()}`,
    title: 'Bộ thử nghiệm',
    description: 'Tạo bởi test',
    level: 'A2',
    topic: 'Thử nghiệm',
    interests: ['daily_life'],
    ageGroups: ['adults'],
    isPublished: false,
    ...overrides,
  }
}

async function actionsFor(targetId: string) {
  const { db, close } = testDb()
  const rows = await db
    .select({ action: adminAuditLogs.action })
    .from(adminAuditLogs)
    .where(eq(adminAuditLogs.targetId, targetId))
  await close()
  return rows.map((r) => r.action)
}

describe('F18 — thư viện bộ từ', () => {
  it('tạo bộ ẩn, thêm / sửa / xóa thẻ, xuất bản thì người học mới thấy', async () => {
    const { client: admin } = await registerAdmin()
    const { client: learner } = await registerOnboardedClient()

    const input = deckInput()
    const { deck } = await json<{ deck: LibraryDeck }>(
      admin.request('/v1/admin/library', { json: input }),
      201,
    )
    expect(deck).toMatchObject({ slug: input.slug, cardCount: 0, isPublished: false })

    // Trùng slug
    const dup = await admin.request('/v1/admin/library', { json: input })
    expect(dup.status).toBe(409)
    expect(await dup.json()).toMatchObject({ error: { code: 'slug_taken' } })

    const word = `quizzical-${suffix()}`
    const { card } = await json<{ card: { id: string } }>(
      admin.request(`/v1/admin/library/${deck.id}/cards`, {
        json: { word, meaning: 'khó hiểu', partOfSpeech: 'adjective', ipa: '/ˈkwɪzɪkl/' },
      }),
      201,
    )
    const again = await admin.request(`/v1/admin/library/${deck.id}/cards`, {
      json: { word: ` ${word.toUpperCase()} `, meaning: 'trùng' },
    })
    expect(again.status).toBe(409)
    await json(
      admin.request(`/v1/admin/library/${deck.id}/cards/${card.id}`, {
        method: 'PATCH',
        json: { word, meaning: 'ngờ vực, khó hiểu' },
      }),
    )
    const detail = await json<{ deck: LibraryDeck; cards: { meaning: string }[] }>(
      admin.request(`/v1/admin/library/${deck.id}`),
    )
    expect(detail.deck.cardCount).toBe(1)
    expect(detail.cards[0]!.meaning).toBe('ngờ vực, khó hiểu')

    // Đang ẩn: người học không thấy, không xem / thêm được
    const hidden = await json<{ items: { id: string }[] }>(
      learner.request(`/v1/library?q=${encodeURIComponent('Bộ thử nghiệm')}`),
    )
    expect(hidden.items.map((d) => d.id)).not.toContain(deck.id)
    expect((await learner.request(`/v1/library/${deck.id}`)).status).toBe(404)
    expect((await learner.request(`/v1/library/${deck.id}/add`, { method: 'POST' })).status).toBe(
      404,
    )

    await json(
      admin.request(`/v1/admin/library/${deck.id}`, {
        method: 'PATCH',
        json: { isPublished: true, title: 'Bộ thử nghiệm (đã xuất bản)' },
      }),
    )
    const { deck: added } = await json<{ deck: { id: string } }>(
      learner.request(`/v1/library/${deck.id}/add`, { method: 'POST' }),
      201,
    )

    await json(
      admin.request(`/v1/admin/library/${deck.id}/cards/${card.id}`, { method: 'DELETE' }),
      204,
    )
    await json(admin.request(`/v1/admin/library/${deck.id}`, { method: 'DELETE' }), 204)
    expect((await admin.request(`/v1/admin/library/${deck.id}`)).status).toBe(404)

    // Deck người học đã sao chép vẫn còn, chỉ mất liên kết nguồn
    const { db, close } = testDb()
    const [copy] = await db.select().from(decks).where(eq(decks.id, added.id))
    await close()
    expect(copy).toMatchObject({ sourceLibraryDeckId: null, cardCount: 1 })

    expect(await actionsFor(deck.id)).toEqual(
      expect.arrayContaining([
        'library.create',
        'library.card.add',
        'library.card.update',
        'library.update',
        'library.card.delete',
        'library.delete',
      ]),
    )
  })

  it('danh sách cho admin gồm cả bộ ẩn, kèm số người đã thêm; validate input', async () => {
    const { client: admin } = await registerAdmin()
    const input = deckInput()
    const { deck } = await json<{ deck: LibraryDeck }>(
      admin.request('/v1/admin/library', { json: input }),
      201,
    )
    const list = await json<{ items: (LibraryDeck & { addCount: number })[] }>(
      admin.request(`/v1/admin/library?q=${input.slug}&published=false`),
    )
    expect(list.items).toEqual([expect.objectContaining({ id: deck.id, addCount: 0 })])

    const bad = await admin.request('/v1/admin/library', {
      json: deckInput({ slug: 'Bad Slug', interests: ['unknown'] }),
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({
      error: { code: 'validation_error', fields: { slug: expect.any(String) } },
    })
  })
})

describe('F18 — độ khó của từ', () => {
  it('sửa tay thì AI không chấm đè; chấm lại thì về điểm AI', async () => {
    const { client: admin } = await registerAdmin()
    const word = `serendipity-${suffix()}`

    const { word: saved } = await json<{ word: { score: number; source: string } }>(
      admin.request('/v1/admin/words', {
        method: 'PUT',
        json: { word: word.toUpperCase(), score: 9, cefrLevel: 'C2' },
      }),
    )
    expect(saved).toMatchObject({ score: 9, source: 'manual' })

    // Người học thêm thẻ có từ này: AI chấm nền nhưng không ghi đè điểm sửa tay
    const { client } = await registerClient()
    const deck = await createDeck(client)
    await addCards(client, deck.id, [word])
    const listed = await json<{ items: { word: string; score: number; source: string }[] }>(
      admin.request(`/v1/admin/words?q=${word}`),
    )
    expect(listed.items).toEqual([expect.objectContaining({ word, score: 9, source: 'manual' })])

    // Fake Gemini mặc định chấm 5 / B1
    const rescored = await json<{ word: { score: number; source: string }; scored: boolean }>(
      admin.request('/v1/admin/words/rescore', { json: { word } }),
    )
    expect(rescored).toMatchObject({ scored: true, word: { score: 5, source: 'ai' } })
    expect(await actionsFor(word)).toEqual(['word.update', 'word.rescore'])

    const missing = await admin.request('/v1/admin/words/rescore', {
      json: { word: `never-${suffix()}` },
    })
    expect(missing.status).toBe(404)

    const { db, close } = testDb()
    await db.delete(wordDifficulty).where(eq(wordDifficulty.word, word))
    await close()
  })

  it('từ hay bị quên: tỉ lệ chưa nhớ, bỏ lần ôn đầu', async () => {
    const { client: admin } = await registerAdmin()
    const { client } = await registerClient()
    const word = `forgetful-${suffix()}`
    const deck = await createDeck(client)
    const [card] = await addCards(client, deck.id, [word])
    // 1 lần đầu + 3 lần quên tiếp theo
    for (let i = 0; i < 4; i++) expect((await review(client, card!.id, false)).status).toBe(201)

    const { items } = await json<{ items: { word: string; reviews: number; lapseRate: number }[] }>(
      admin.request('/v1/admin/words/forgotten?minReviews=3&limit=100'),
    )
    expect(items.find((i) => i.word === word)).toMatchObject({ reviews: 3, lapseRate: 1 })
  })
})

describe('F18 — kết quả AI đã cache', () => {
  it('tìm và xóa một kết quả sai', async () => {
    const { client: admin } = await registerAdmin()
    const marker = `wrongmeaning${suffix()}`
    const inputHash = `test-${crypto.randomUUID()}`
    const { db, close } = testDb()
    await db.insert(aiCache).values({ inputHash, task: 'autofill', response: { meaning: marker } })
    await close()

    const list = await json<{ items: { inputHash: string }[] }>(
      admin.request(`/v1/admin/ai-cache?q=${marker}&task=autofill`),
    )
    expect(list.items.map((i) => i.inputHash)).toEqual([inputHash])

    await json(admin.request(`/v1/admin/ai-cache/${inputHash}`, { method: 'DELETE' }), 204)
    expect(
      (await admin.request(`/v1/admin/ai-cache/${inputHash}`, { method: 'DELETE' })).status,
    ).toBe(404)
    expect(await actionsFor(inputHash)).toEqual(['ai_cache.delete'])
  })
})

describe('F18 — cấu hình và hệ thống', () => {
  it('đổi banner thông báo: có hiệu lực ngay ở API công khai, ghi nhật ký; validate', async () => {
    const { client: admin } = await registerAdmin()
    const message = `Bảo trì lúc 22h ${suffix()}`
    const { settings } = await json<{ settings: { announcement: { message: string } } }>(
      admin.request('/v1/admin/settings', {
        method: 'PATCH',
        json: { announcement: { active: true, message, tone: 'warning' } },
      }),
    )
    expect(settings.announcement.message).toBe(message)

    // Không cần đăng nhập
    const pub = await json<{ announcement: { message: string; tone: string } | null }>(
      new TestClient().request('/v1/settings/public'),
    )
    expect(pub.announcement).toEqual({ active: true, message, tone: 'warning' })

    const bad = await admin.request('/v1/admin/settings', {
      method: 'PATCH',
      json: { premiumPriceVnd: 5, trialMinutes: -1 },
    })
    expect(bad.status).toBe(400)

    await json(
      admin.request('/v1/admin/settings', {
        method: 'PATCH',
        json: { announcement: { active: false, message: '', tone: 'info' } },
      }),
    )
    const after = await json<{ announcement: unknown }>(
      new TestClient().request('/v1/settings/public'),
    )
    expect(after.announcement).toBeNull()
    expect(await actionsFor('announcement')).toEqual(
      expect.arrayContaining(['setting.update', 'setting.update']),
    )
  })

  it('lưu giá trị không đổi thì không ghi nhật ký', async () => {
    const { client: admin } = await registerAdmin()
    const { settings } = await json<{ settings: { aiDailyLimit: number } }>(
      admin.request('/v1/admin/settings'),
    )
    const before = (await actionsFor('aiDailyLimit')).length
    await json(
      admin.request('/v1/admin/settings', {
        method: 'PATCH',
        json: { aiDailyLimit: settings.aiDailyLimit },
      }),
    )
    expect((await actionsFor('aiDailyLimit')).length).toBe(before)
  })

  it('trạng thái hệ thống và log AI; user thường bị 403', async () => {
    const { client: admin } = await registerAdmin()
    const status = await json<{
      database: { ok: boolean }
      config: { missing: string[] }
      integrations: {
        gemini: { configured: boolean }
        vnpay: { configured: boolean; sandbox: boolean }
      }
      tables: { table: string }[]
    }>(admin.request('/v1/admin/system'))
    expect(status.database.ok).toBe(true)
    expect(status.config.missing).toEqual([])
    expect(status.integrations.gemini.configured).toBe(true)
    expect(status.integrations.vnpay).toEqual({ configured: true, sandbox: true })
    expect(status.tables.map((t) => t.table)).toContain('users')

    const summary = await json<{ tasks: { task: string; costUsd: number | null }[] }>(
      admin.request('/v1/admin/ai-logs/summary?days=7'),
    )
    expect(summary.tasks.map((t) => t.task)).toEqual(['autofill', 'text_to_deck', 'difficulty'])
    await json(admin.request('/v1/admin/ai-logs?status=error'))

    const { client } = await registerClient()
    for (const path of ['/v1/admin/settings', '/v1/admin/system', '/v1/admin/library']) {
      expect((await client.request(path)).status, path).toBe(403)
    }
  })
})

describe('F18 — admin và tính năng Premium', () => {
  it('admin dùng được tính năng Premium dù không mua, không bị tính giờ dùng thử', async () => {
    const { client: admin, user } = await registerAdmin()
    const { db, close } = testDb()
    await db.update(users).set({ trialUsedSeconds: 600 }).where(eq(users.id, user.id))
    await close()
    expect((await admin.request('/v1/stats/timeline')).status).toBe(200)
  })
})
