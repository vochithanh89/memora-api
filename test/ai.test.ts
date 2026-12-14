import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { aiGenerationLogs } from '../src/db/schema'
import { AI_DAILY_LIMIT } from '../src/services/ai'
import { geminiCalls, geminiJson, mockGemini } from './fakes'
import { registerOnboardedClient, testDb, TestClient } from './helpers'

const card = (word: string, extra: Record<string, unknown> = {}) => ({
  word,
  meaning: `nghĩa của ${word}`,
  ipa: `/${word}/`,
  partOfSpeech: 'noun',
  example: `This is a ${word}.`,
  ...extra,
})

type Quota = { limit: number; used: number; remaining: number }
type AutofillResponse = { card: ReturnType<typeof card>; cached: boolean; quota: Quota }

const autofill = (client: TestClient, word: string, language?: string) =>
  client.request('/v1/ai/autofill', { json: { word, ...(language ? { language } : {}) } })

async function logsOf(userId: string) {
  const { db, close } = testDb()
  try {
    return await db
      .select({ status: aiGenerationLogs.status, error: aiGenerationLogs.error })
      .from(aiGenerationLogs)
      .where(eq(aiGenerationLogs.userId, userId))
  } finally {
    await close()
  }
}

const TEXT =
  'Scientists warn that rising temperatures could accelerate the extinction of many species.'

describe('POST /v1/ai/autofill', () => {
  it('fills a card with Gemini and counts one use of the daily quota', async () => {
    const { client, user } = await registerOnboardedClient()
    const word = `serendipity${crypto.randomUUID().slice(0, 8)}`
    // Model quên dấu gạch chéo của IPA: API tự thêm
    mockGemini(() => geminiJson(card(word, { ipa: 'ˌser.ənˈdɪp.ə.ti' })))

    const res = await autofill(client, word)
    expect(res.status).toBe(200)
    const body = (await res.json()) as AutofillResponse
    expect(body.card).toMatchObject({ word, meaning: `nghĩa của ${word}`, partOfSpeech: 'noun' })
    expect(body.card.ipa).toBe('/ˌser.ənˈdɪp.ə.ti/')
    expect(body.cached).toBe(false)
    expect(body.quota).toEqual({ limit: AI_DAILY_LIMIT, used: 1, remaining: AI_DAILY_LIMIT - 1 })

    const call = geminiCalls[0]!
    expect(call.url).toContain('gemini-3.5-flash-lite:generateContent')
    expect(call.apiKey).toBe('test-llm-key')
    expect(call.body.generationConfig).toMatchObject({ responseMimeType: 'application/json' })
    expect(call.body.contents[0]!.parts[0]!.text).toContain(word)
    expect(await logsOf(user.id)).toEqual([{ status: 'success', error: null }])
  })

  it('serves the same word from cache without calling Gemini or using quota', async () => {
    const { client } = await registerOnboardedClient()
    const word = `cache${crypto.randomUUID().slice(0, 8)}`
    mockGemini(() => geminiJson(card(word)))
    await autofill(client, word)

    // Khác hoa thường / khoảng trắng vẫn trúng cache, kể cả với người học khác
    const { client: other, user: otherUser } = await registerOnboardedClient()
    const res = await autofill(other, `  ${word.toUpperCase()} `)
    const body = (await res.json()) as AutofillResponse
    expect(body.cached).toBe(true)
    expect(body.card.word).toBe(word.toUpperCase())
    expect(body.quota.used).toBe(0)
    expect(geminiCalls).toHaveLength(1)
    expect(await logsOf(otherUser.id)).toEqual([{ status: 'cached', error: null }])

    // Giọng Anh-Anh là một mục cache khác
    await autofill(other, word, 'en-GB')
    expect(geminiCalls).toHaveLength(2)
    expect(geminiCalls[1]!.body.contents[0]!.parts[0]!.text).toContain('British')
  })

  it('retries once on invalid output, then fails with ai_failed and logs the error', async () => {
    const { client, user } = await registerOnboardedClient()
    mockGemini(() => geminiJson('not json {'))

    const res = await autofill(client, `broken${crypto.randomUUID().slice(0, 8)}`)
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('ai_failed')
    expect(geminiCalls).toHaveLength(2)
    const [log] = await logsOf(user.id)
    expect(log!.status).toBe('error')
    expect(log!.error).toContain('not valid JSON')
  })

  it('rejects output that does not match the schema', async () => {
    const { client } = await registerOnboardedClient()
    const word = `schema${crypto.randomUUID().slice(0, 8)}`
    mockGemini(() => geminiJson(card(word, { partOfSpeech: 'gerund' })))
    expect((await autofill(client, word)).status).toBe(502)
    expect(geminiCalls).toHaveLength(2)
  })

  it('retries after a 429 from Gemini', async () => {
    const { client } = await registerOnboardedClient()
    const word = `busy${crypto.randomUUID().slice(0, 8)}`
    let calls = 0
    mockGemini(() =>
      ++calls === 1 ? new Response('rate limited', { status: 429 }) : geminiJson(card(word)),
    )
    const res = await autofill(client, word)
    expect(res.status).toBe(200)
    expect(geminiCalls).toHaveLength(2)
  })

  it('stops at the daily quota', async () => {
    const { client, user } = await registerOnboardedClient()
    const { db, close } = testDb()
    try {
      await db.insert(aiGenerationLogs).values(
        Array.from({ length: AI_DAILY_LIMIT }, () => ({
          userId: user.id,
          task: 'autofill' as const,
          inputHash: 'x',
          status: 'success' as const,
        })),
      )
    } finally {
      await close()
    }

    mockGemini(() => geminiJson(card('unused')))
    const res = await autofill(client, `quota${crypto.randomUUID().slice(0, 8)}`)
    expect(res.status).toBe(429)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('ai_quota_exceeded')
    expect(geminiCalls).toHaveLength(0)

    const quota = (await (await client.request('/v1/ai/quota')).json()) as Quota
    expect(quota).toEqual({ limit: AI_DAILY_LIMIT, used: AI_DAILY_LIMIT, remaining: 0 })
  })

  it('validates input and requires authentication', async () => {
    const { client } = await registerOnboardedClient()
    expect((await autofill(client, '')).status).toBe(400)
    expect((await autofill(client, 'word', 'vietnamese')).status).toBe(400)
    expect((await autofill(new TestClient(), 'word')).status).toBe(401)
  })
})

describe('POST /v1/ai/text-to-deck', () => {
  it('extracts cards from a text, removing duplicate words', async () => {
    const { client } = await registerOnboardedClient()
    const text = `${TEXT} ${crypto.randomUUID()}`
    mockGemini(() =>
      geminiJson({
        title: 'Biến đổi khí hậu',
        cards: [
          card('accelerate', { partOfSpeech: 'verb' }),
          card('extinction'),
          card('Extinction'),
        ],
      }),
    )

    const res = await client.request('/v1/ai/text-to-deck', { json: { text, level: 'B2' } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { title: string; cards: { word: string }[]; quota: Quota }
    expect(body.title).toBe('Biến đổi khí hậu')
    expect(body.cards.map((c) => c.word)).toEqual(['accelerate', 'extinction'])
    expect(body.quota.used).toBe(1)
    const prompt = geminiCalls[0]!.body.contents[0]!.parts[0]!.text
    expect(prompt).toContain('B2')
    expect(prompt).toContain(text)
  })

  it('limits the text length', async () => {
    const { client } = await registerOnboardedClient()
    const tooShort = await client.request('/v1/ai/text-to-deck', { json: { text: 'hi' } })
    expect(tooShort.status).toBe(400)
    const tooLong = await client.request('/v1/ai/text-to-deck', {
      json: { text: 'word '.repeat(1200) },
    })
    expect(tooLong.status).toBe(400)
    expect(geminiCalls).toHaveLength(0)
  })
})

describe('GET /v1/ai/quota', () => {
  it('starts with the full daily quota', async () => {
    const { client } = await registerOnboardedClient()
    const res = await client.request('/v1/ai/quota')
    expect(await res.json()).toEqual({ limit: AI_DAILY_LIMIT, used: 0, remaining: AI_DAILY_LIMIT })
  })
})
