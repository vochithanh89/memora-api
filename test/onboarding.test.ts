import { describe, expect, it } from 'vitest'
import { registerClient, TestClient } from './helpers'

type User = { level: string | null; dailyNewLimit: number; needsOnboarding: boolean }
type Profile = {
  level: string | null
  targetLevel: string | null
  goals: string[]
  interests: string[]
  dailyMinutes: number | null
  completedAt: string | null
  skippedAt: string | null
}
type LibraryItem = { slug: string; level: string; interests: string[]; addedDeckId: null }

const answers = {
  level: 'B1',
  targetLevel: 'B2',
  goals: ['travel'],
  interests: ['travel', 'food'],
  dailyMinutes: 10,
}

const me = async (client: TestClient) =>
  ((await (await client.request('/v1/me')).json()) as { user: User }).user

const recommended = async (client: TestClient, limit = 6) => {
  const res = await client.request(`/v1/library/recommended?limit=${limit}`)
  expect(res.status).toBe(200)
  return ((await res.json()) as { items: LibraryItem[] }).items
}

describe('learning profile (onboarding survey)', () => {
  it('is required for new users until completed', async () => {
    const { client } = await registerClient()
    expect((await me(client)).needsOnboarding).toBe(true)
    const res = await client.request('/v1/me/learning-profile')
    expect(await res.json()).toEqual({ profile: null })
  })

  it('saves answers and applies level and daily limit to the user', async () => {
    const { client } = await registerClient()
    const res = await client.request('/v1/me/learning-profile', { method: 'PUT', json: answers })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: User; profile: Profile }
    expect(body.user).toMatchObject({ level: 'B1', dailyNewLimit: 10, needsOnboarding: false })
    expect(body.profile).toMatchObject({ ...answers, skippedAt: null })
    expect(body.profile.completedAt).not.toBeNull()

    // Làm lại khảo sát thì ghi đè
    const again = await client.request('/v1/me/learning-profile', {
      method: 'PUT',
      json: { ...answers, level: 'A2', dailyMinutes: 30, interests: ['idioms'] },
    })
    const updated = (await again.json()) as { user: User; profile: Profile }
    expect(updated.user).toMatchObject({ level: 'A2', dailyNewLimit: 30 })
    expect(updated.profile.interests).toEqual(['idioms'])
  })

  it('validates the answers', async () => {
    const { client } = await registerClient()
    const put = (json: unknown) =>
      client.request('/v1/me/learning-profile', { method: 'PUT', json })

    for (const body of [
      { ...answers, targetLevel: 'A2' }, // mục tiêu thấp hơn trình độ hiện tại
      { ...answers, goals: [] },
      { ...answers, interests: ['cooking'] },
      { ...answers, interests: ['food', 'food'] },
      { ...answers, dailyMinutes: 7 },
    ]) {
      const res = await put(body)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'validation_error',
      )
    }
    expect((await me(client)).needsOnboarding).toBe(true)
  })

  it('can be skipped, but skipping never overwrites a completed survey', async () => {
    const { client } = await registerClient()
    expect((await client.request('/v1/me/learning-profile/skip', { method: 'POST' })).status).toBe(
      204,
    )
    expect((await me(client)).needsOnboarding).toBe(false)
    const skipped = (await (await client.request('/v1/me/learning-profile')).json()) as {
      profile: Profile
    }
    expect(skipped.profile).toMatchObject({ completedAt: null, goals: [], interests: [] })
    expect(skipped.profile.skippedAt).not.toBeNull()

    await client.request('/v1/me/learning-profile', { method: 'PUT', json: answers })
    await client.request('/v1/me/learning-profile/skip', { method: 'POST' })
    const after = (await (await client.request('/v1/me/learning-profile')).json()) as {
      profile: Profile
    }
    expect(after.profile).toMatchObject({ interests: answers.interests, skippedAt: null })
  })

  it('requires authentication', async () => {
    const client = new TestClient()
    expect((await client.request('/v1/me/learning-profile')).status).toBe(401)
    expect(
      (await client.request('/v1/me/learning-profile', { method: 'PUT', json: answers })).status,
    ).toBe(401)
  })
})

describe('GET /v1/library/recommended', () => {
  it('ranks decks by level and interests, excluding decks already added', async () => {
    const { client } = await registerClient()
    await client.request('/v1/me/learning-profile', { method: 'PUT', json: answers })

    const items = await recommended(client)
    expect(items).toHaveLength(6)
    // Đúng trình độ + đúng chủ đề đứng đầu
    expect(items[0]).toMatchObject({ slug: 'b1-travel-experiences', addedDeckId: null })
    // Bộ đúng chủ đề ở bậc gần vẫn đứng trước bộ không liên quan cùng trình độ
    const slugs = items.map((d) => d.slug)
    expect(slugs.indexOf('a2-travel-transport')).toBeLessThan(slugs.indexOf('b1-work-career'))

    // Đã thêm thì không gợi ý nữa
    const libraryDeckId = (
      (await (await client.request('/v1/library?level=B1')).json()) as {
        items: { id: string; slug: string }[]
      }
    ).items.find((d) => d.slug === 'b1-travel-experiences')!.id
    await client.request(`/v1/library/${libraryDeckId}/add`, { method: 'POST' })
    expect((await recommended(client)).map((d) => d.slug)).not.toContain('b1-travel-experiences')
  })

  it('falls back to A1 decks without a survey', async () => {
    const { client } = await registerClient()
    const items = await recommended(client, 3)
    expect(items.map((d) => d.level)).toEqual(['A1', 'A1', 'A1'])
  })

  it('validates limit', async () => {
    const { client } = await registerClient()
    expect((await client.request('/v1/library/recommended?limit=50')).status).toBe(400)
  })
})
