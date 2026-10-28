import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { generateJson, LlmError } from '../ai/llm-client'
import { createDb, type Db } from '../db/client'
import { aiGenerationLogs, cards, wordDifficulty } from '../db/schema'
import { getSettings } from './settings'
import { LEVELS } from '../lib/schemas'

// Độ khó của từ (F17): AI chấm 1–10 kèm cấp độ CEFR, lưu theo từ trong `word_difficulty` (dùng
// chung cho mọi người học). Chạy nền sau khi thẻ được tạo, không tính vào lượt AI của người dùng.
// `word_difficulty` chính là cache của tác vụ này nên không đi qua runAiTask / ai_cache.

/** Khóa ngôn ngữ trong word_difficulty: độ khó không phụ thuộc giọng Anh-Mỹ / Anh-Anh */
export const DIFFICULTY_LANGUAGE = 'en'
const BATCH_SIZE = 40

type AiEnv = { LLM_API_KEY: string; LLM_MODEL: string }

const resultSchema = z.object({
  items: z.array(
    z.object({
      word: z.string().trim().min(1),
      score: z.number().int().min(1).max(10),
      level: z.enum(LEVELS),
    }),
  ),
})

/**
 * Chấm độ khó cho các từ (đã chuẩn hóa bằng normalizeWord) chưa có trong `word_difficulty`.
 * Lỗi AI chỉ ghi log, không ném ra: đây là việc nền, thiếu độ khó thì app vẫn chạy (EF mặc định).
 */
export async function scoreWords(db: Db, env: AiEnv, userId: string, words: string[]) {
  if (!env.LLM_API_KEY || words.length === 0) return { scored: 0 }
  // Admin tắt AI (F18): không chấm, thẻ dùng SM-2 mặc định
  if (!(await getSettings(db)).aiEnabled) return { scored: 0 }
  const unique = [...new Set(words)]
  const known = await db
    .select({ word: wordDifficulty.word })
    .from(wordDifficulty)
    .where(
      and(eq(wordDifficulty.language, DIFFICULTY_LANGUAGE), inArray(wordDifficulty.word, unique)),
    )
  const knownSet = new Set(known.map((k) => k.word))
  const missing = unique.filter((w) => !knownSet.has(w))

  let scored = 0
  for (let i = 0; i < missing.length; i += BATCH_SIZE) {
    const batch = missing.slice(i, i + BATCH_SIZE)
    const inputHash = `difficulty:${batch.length}:${batch[0]}`
    try {
      const result = await generateJson(env, {
        system: `You rate English vocabulary for Vietnamese learners.
For each item give:
- score: difficulty from 1 (very easy, e.g. "cat") to 10 (very hard, e.g. "serendipity"), considering frequency, spelling and pronunciation, abstractness, and false friends for Vietnamese speakers.
- level: the CEFR level (A1–C2) at which learners usually meet this word or phrase.
Return every input item exactly once, with "word" copied exactly as given.`,
        prompt: batch.map((w) => `- ${w}`).join('\n'),
        responseSchema: {
          type: 'OBJECT',
          properties: {
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  word: { type: 'STRING' },
                  score: { type: 'INTEGER', description: '1 (very easy) to 10 (very hard)' },
                  level: { type: 'STRING', enum: LEVELS },
                },
                required: ['word', 'score', 'level'],
              },
            },
          },
          required: ['items'],
        },
        parse: resultSchema,
        temperature: 0,
        timeoutMs: 30_000,
      })
      // Model trả theo đúng thứ tự đã hỏi nhưng đôi khi viết lại từ (thành ngữ, dấu câu): đủ số
      // lượng thì khớp theo vị trí; không thì chỉ nhận các từ viết đúng như đã hỏi
      const items = result.data.items
      const asked = new Set(batch)
      const rows =
        items.length === batch.length
          ? items.map((item, k) => ({ ...item, word: batch[k]! }))
          : items
              .map((item) => ({
                ...item,
                word: item.word.trim().replace(/\s+/g, ' ').toLowerCase(),
              }))
              .filter((item) => asked.has(item.word))
      if (rows.length > 0) {
        await db
          .insert(wordDifficulty)
          .values(
            rows.map((r) => ({
              word: r.word,
              language: DIFFICULTY_LANGUAGE,
              score: r.score,
              cefrLevel: r.level,
              model: result.model,
            })),
          )
          .onConflictDoNothing()
      }
      scored += rows.length
      await db.insert(aiGenerationLogs).values({
        userId,
        task: 'difficulty',
        inputHash,
        status: 'success',
        model: result.model,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        latencyMs: result.latencyMs,
      })
    } catch (err) {
      if (!(err instanceof LlmError)) throw err
      await db.insert(aiGenerationLogs).values({
        userId,
        task: 'difficulty',
        inputHash,
        status: 'error',
        model: env.LLM_MODEL,
        error: err.message.slice(0, 500),
      })
    }
  }
  return { scored }
}

/** Các từ trong deck chưa có độ khó */
export async function unscoredWordsOfDeck(db: Db, deckId: string) {
  const rows = await db
    .selectDistinct({ word: cards.wordNormalized })
    .from(cards)
    .leftJoin(
      wordDifficulty,
      and(
        eq(wordDifficulty.word, cards.wordNormalized),
        eq(wordDifficulty.language, DIFFICULTY_LANGUAGE),
      ),
    )
    .where(and(eq(cards.deckId, deckId), isNull(wordDifficulty.word)))
    .limit(2000)
  return rows.map((r) => r.word)
}

/**
 * Chấm độ khó cho các từ mới của deck sau khi response đã gửi (`waitUntil`). Mở kết nối DB riêng:
 * kết nối của request bị đóng ngay khi request xong.
 */
export function scoreDeckInBackground(
  ctx: { waitUntil(promise: Promise<unknown>): void },
  env: AiEnv & { HYPERDRIVE: { connectionString: string } },
  userId: string,
  deckId: string,
) {
  if (!env.LLM_API_KEY) return
  ctx.waitUntil(
    (async () => {
      const { db, client } = createDb(env.HYPERDRIVE.connectionString)
      try {
        await scoreWords(db, env, userId, await unscoredWordsOfDeck(db, deckId))
      } catch (err) {
        console.error('difficulty scoring failed', err)
      } finally {
        await client.end()
      }
    })(),
  )
}

/** Cột độ khó trả kèm thẻ (cần join `difficultyJoin`) */
export const difficultyColumns = {
  difficulty: wordDifficulty.score,
  wordLevel: wordDifficulty.cefrLevel,
}

/** Điều kiện join `word_difficulty` với `cards` */
export const difficultyJoin = and(
  eq(wordDifficulty.word, cards.wordNormalized),
  eq(wordDifficulty.language, DIFFICULTY_LANGUAGE),
)

/** Chấm nền một danh sách từ bất kỳ (vd từ admin vừa thêm vào thư viện, F18) */
export function scoreWordsInBackground(
  ctx: { waitUntil(promise: Promise<unknown>): void },
  env: AiEnv & { HYPERDRIVE: { connectionString: string } },
  userId: string,
  words: string[],
) {
  if (!env.LLM_API_KEY || words.length === 0) return
  ctx.waitUntil(
    (async () => {
      const { db, client } = createDb(env.HYPERDRIVE.connectionString)
      try {
        await scoreWords(db, env, userId, words)
      } catch (err) {
        console.error('difficulty scoring failed', err)
      } finally {
        await client.end()
      }
    })(),
  )
}

/**
 * Admin yêu cầu AI chấm lại một từ (F18): xóa điểm cũ (kể cả điểm sửa tay) rồi chấm ngay.
 * AI lỗi / đang tắt thì từ không còn điểm (thẻ dùng SM-2 mặc định).
 */
export async function rescoreWord(db: Db, env: AiEnv, userId: string, word: string) {
  await db
    .delete(wordDifficulty)
    .where(and(eq(wordDifficulty.word, word), eq(wordDifficulty.language, DIFFICULTY_LANGUAGE)))
  return scoreWords(db, env, userId, [word])
}
