import { and, count, eq, gte, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { generateJson, LlmError, type GeminiSchema, type LlmRequest } from '../ai/llm-client'
import type { Db } from '../db/client'
import { aiCache, aiGenerationLogs, users } from '../db/schema'
import { AppError, notFound } from '../lib/errors'
import { PARTS_OF_SPEECH, type Level } from '../lib/schemas'
import { sha256Hex } from '../lib/tokens'
import { startOfLocalDay } from '../srs/time'
import { normalizeWord } from './cards'
import { DEFAULT_SETTINGS, getSettings } from './settings'

/**
 * Mặc định số lần gọi Gemini mỗi người học được dùng mỗi ngày (theo múi giờ của họ); trúng cache
 * không tính. Giá trị thật là cấu hình runtime `aiDailyLimit` (F18).
 */
export const AI_DAILY_LIMIT = DEFAULT_SETTINGS.aiDailyLimit
export const TEXT_TO_DECK_MAX_CHARS = 5000
const TEXT_TO_DECK_MAX_CARDS = 30

type AiEnv = { LLM_API_KEY: string; LLM_MODEL: string }
type AiTask = 'autofill' | 'text_to_deck'
type AiContext = { db: Db; env: AiEnv; userId: string }

// --- Quota ---

export async function getAiQuota(db: Db, userId: string) {
  const [user] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
  if (!user) throw notFound('User')
  const { aiDailyLimit: limit } = await getSettings(db)
  const [row] = await db
    .select({ used: count() })
    .from(aiGenerationLogs)
    .where(
      and(
        eq(aiGenerationLogs.userId, userId),
        eq(aiGenerationLogs.status, 'success'),
        // Chấm độ khó (F17) là việc nền của hệ thống, không tính vào lượt của người dùng
        inArray(aiGenerationLogs.task, ['autofill', 'text_to_deck']),
        gte(aiGenerationLogs.createdAt, startOfLocalDay(new Date(), user.timezone)),
      ),
    )
  const used = row?.used ?? 0
  return { limit, used, remaining: Math.max(0, limit - used) }
}

// --- Chạy một tác vụ AI: cache → quota → Gemini → log ---

async function runAiTask<T>(
  { db, env, userId }: AiContext,
  task: AiTask,
  /** Input đã chuẩn hóa: cùng input (và cùng model) thì dùng lại kết quả đã lưu */
  cacheInput: string,
  request: LlmRequest<T>,
): Promise<{ data: T; cached: boolean }> {
  // Chưa có key hoặc admin tắt AI (F18)
  if (!env.LLM_API_KEY || !(await getSettings(db)).aiEnabled) {
    throw new AppError(503, 'ai_unavailable', 'AI features are not configured')
  }

  const inputHash = await sha256Hex(`${task}\n${env.LLM_MODEL}\n${cacheInput}`)
  const log = (values: Partial<typeof aiGenerationLogs.$inferInsert>) =>
    db.insert(aiGenerationLogs).values({ userId, task, inputHash, status: 'success', ...values })

  const [hit] = await db
    .select({ response: aiCache.response })
    .from(aiCache)
    .where(eq(aiCache.inputHash, inputHash))
  if (hit) {
    const parsed = request.parse.safeParse(hit.response)
    if (parsed.success) {
      await log({ status: 'cached', model: env.LLM_MODEL })
      return { data: parsed.data, cached: true }
    }
  }

  const quota = await getAiQuota(db, userId)
  if (quota.remaining === 0) {
    throw new AppError(429, 'ai_quota_exceeded', `Daily AI limit of ${quota.limit} reached`)
  }

  const started = Date.now()
  try {
    const result = await generateJson(env, request)
    await db
      .insert(aiCache)
      .values({ inputHash, task, response: result.data as object })
      .onConflictDoUpdate({ target: aiCache.inputHash, set: { response: result.data as object } })
    await log({
      model: result.model,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      latencyMs: result.latencyMs,
    })
    return { data: result.data, cached: false }
  } catch (err) {
    if (!(err instanceof LlmError)) throw err
    await log({
      status: 'error',
      model: env.LLM_MODEL,
      latencyMs: Date.now() - started,
      error: err.message.slice(0, 500),
    })
    throw new AppError(502, 'ai_failed', 'The AI service could not complete the request')
  }
}

// --- Schema đầu ra dùng chung ---

const cardFieldsSchema: GeminiSchema = {
  type: 'OBJECT',
  properties: {
    word: {
      type: 'STRING',
      description: 'The English word or phrase, lowercase unless a proper noun',
    },
    meaning: {
      type: 'STRING',
      description: 'Concise Vietnamese meaning; up to 2 common senses separated by ", "',
    },
    ipa: { type: 'STRING', description: 'IPA transcription wrapped in slashes, e.g. /ˈæp.əl/' },
    partOfSpeech: { type: 'STRING', enum: PARTS_OF_SPEECH },
    example: { type: 'STRING', description: 'One short natural English example sentence' },
  },
  required: ['word', 'meaning', 'ipa', 'partOfSpeech', 'example'],
}

/** IPA luôn có dạng /…/ (model đôi khi bỏ dấu gạch chéo) */
const ipaSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .transform((ipa) => (ipa.startsWith('/') ? ipa : `/${ipa.replace(/^\[|\]$/g, '')}/`))

const aiCardSchema = z.object({
  word: z.string().trim().min(1).max(100),
  meaning: z.string().trim().min(1).max(500),
  ipa: ipaSchema,
  partOfSpeech: z.enum(PARTS_OF_SPEECH),
  example: z.string().trim().min(1).max(500),
})
export type AiCard = z.infer<typeof aiCardSchema>

const SYSTEM = `You write flashcards for Vietnamese learners of English.
Meanings are in natural, concise Vietnamese. Examples are short, natural English sentences that fit the learner's level.
Use General American IPA unless British English is requested. Never add explanations outside the JSON.`

// --- Điền nội dung thẻ ---

export async function autofillCard(ctx: AiContext, input: { word: string; language: string }) {
  const word = input.word.trim().replace(/\s+/g, ' ')
  const british = input.language.toLowerCase() === 'en-gb'
  const { data, cached } = await runAiTask(
    ctx,
    'autofill',
    `${british ? 'en-GB' : 'en'}\n${normalizeWord(word)}`,
    {
      system: SYSTEM,
      prompt: `Create a flashcard for the English word or phrase: "${word}".
${british ? 'Use British English IPA and spelling.' : ''}
If it has several meanings, give the most common one or two. Keep "word" exactly as given.`,
      responseSchema: cardFieldsSchema,
      parse: aiCardSchema,
    },
  )
  // Giữ đúng cách viết của người dùng
  return { card: { ...data, word }, cached, quota: await getAiQuota(ctx.db, ctx.userId) }
}

// --- Tạo bộ từ từ văn bản ---

const textToDeckSchema = z.object({
  title: z.string().trim().min(1).max(120),
  cards: z.array(aiCardSchema).max(60),
})

export async function textToDeck(ctx: AiContext, input: { text: string; level: Level }) {
  const text = input.text.trim()
  const { data, cached } = await runAiTask(ctx, 'text_to_deck', `${input.level}\n${text}`, {
    system: SYSTEM,
    prompt: `The learner's English level is ${input.level} (CEFR).
From the text below, pick up to ${TEXT_TO_DECK_MAX_CARDS} words or phrases that are worth learning for this learner:
at or slightly above their level, useful, and important for understanding the text.
Skip very basic words, names and numbers. Use the dictionary form (e.g. "run" for "running").
Also suggest a short Vietnamese title for the deck.

TEXT:
"""
${text}
"""`,
    responseSchema: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING', description: 'Short Vietnamese deck title' },
        cards: { type: 'ARRAY', items: cardFieldsSchema, maxItems: TEXT_TO_DECK_MAX_CARDS },
      },
      required: ['title', 'cards'],
    },
    parse: textToDeckSchema,
    // Sinh tới 30 thẻ: thường ~6 giây, nhưng Gemini đôi khi chậm đột ngột nên chờ lâu hơn autofill
    timeoutMs: 45_000,
  })

  // Bỏ từ trùng (model đôi khi lặp lại) và giới hạn số thẻ
  const seen = new Set<string>()
  const cards = data.cards
    .filter((card) => {
      const key = normalizeWord(card.word)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, TEXT_TO_DECK_MAX_CARDS)

  return {
    title: data.title,
    cards,
    cached,
    quota: await getAiQuota(ctx.db, ctx.userId),
  }
}
