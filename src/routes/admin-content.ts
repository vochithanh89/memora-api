import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { levelSchema } from '../lib/schemas'
import { validate } from '../lib/validate'
import { AI_TASKS, deleteAiCacheEntry, listAiCache } from '../services/admin/ai'
import {
  addLibraryCard,
  createLibraryDeck,
  deleteLibraryCard,
  deleteLibraryDeck,
  getLibraryDeckAdmin,
  libraryCardInputSchema,
  libraryDeckInputSchema,
  libraryDeckPatchSchema,
  listLibraryAdmin,
  updateLibraryCard,
  updateLibraryDeck,
} from '../services/admin/library'
import {
  getForgottenWords,
  listWords,
  rescoreWordAdmin,
  setWordDifficulty,
} from '../services/admin/words'
import { normalizeWord } from '../services/cards'
import { scoreWordsInBackground } from '../services/difficulty'

// Quản lý nội dung (F18, đợt 2): thư viện bộ từ, độ khó của từ, kết quả AI đã cache.
// Gắn vào bên trong `adminRoutes` (dùng chung requireAuth + requireAdmin), không gắn riêng.

const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}
const boolParam = z.enum(['true', 'false']).transform((v) => v === 'true')

const libraryListQuery = z.object({
  ...page,
  q: z.string().trim().max(120).optional(),
  level: levelSchema.optional(),
  published: boolParam.optional(),
  sort: z.enum(['order', 'adds', 'updated']).default('order'),
})

const wordListQuery = z.object({
  ...page,
  q: z.string().trim().max(100).optional(),
  level: levelSchema.optional(),
  source: z.enum(['ai', 'manual']).optional(),
  sort: z.enum(['word', 'score_desc', 'score_asc', 'updated']).default('word'),
})

const wordBody = z.object({ word: z.string().trim().min(1).max(100) })

export const adminContentRoutes = new Hono<AppEnv>()
  // --- Thư viện bộ từ ---
  .get('/library', validate('query', libraryListQuery), async (c) => {
    return c.json(await listLibraryAdmin(c.var.db, c.req.valid('query')))
  })
  .post('/library', validate('json', libraryDeckInputSchema), async (c) => {
    const deck = await createLibraryDeck(c.var.db, c.var.userId, c.req.valid('json'))
    return c.json({ deck }, 201)
  })
  .get('/library/:id', async (c) => c.json(await getLibraryDeckAdmin(c.var.db, c.req.param('id'))))
  .patch('/library/:id', validate('json', libraryDeckPatchSchema), async (c) => {
    const deck = await updateLibraryDeck(
      c.var.db,
      c.var.userId,
      c.req.param('id'),
      c.req.valid('json'),
    )
    return c.json({ deck })
  })
  .delete('/library/:id', async (c) => {
    await deleteLibraryDeck(c.var.db, c.var.userId, c.req.param('id'))
    return c.body(null, 204)
  })
  .post('/library/:id/cards', validate('json', libraryCardInputSchema), async (c) => {
    const input = c.req.valid('json')
    const card = await addLibraryCard(c.var.db, c.var.userId, c.req.param('id'), input)
    // Từ mới chưa có độ khó: AI chấm nền (F17)
    scoreWordsInBackground(c.executionCtx, c.env, c.var.userId, [normalizeWord(input.word)])
    return c.json({ card }, 201)
  })
  .patch('/library/:id/cards/:cardId', validate('json', libraryCardInputSchema), async (c) => {
    const input = c.req.valid('json')
    const card = await updateLibraryCard(
      c.var.db,
      c.var.userId,
      c.req.param('id'),
      c.req.param('cardId'),
      input,
    )
    scoreWordsInBackground(c.executionCtx, c.env, c.var.userId, [normalizeWord(input.word)])
    return c.json({ card })
  })
  .delete('/library/:id/cards/:cardId', async (c) => {
    await deleteLibraryCard(c.var.db, c.var.userId, c.req.param('id'), c.req.param('cardId'))
    return c.body(null, 204)
  })
  // --- Độ khó của từ ---
  .get('/words', validate('query', wordListQuery), async (c) => {
    return c.json(await listWords(c.var.db, c.req.valid('query')))
  })
  .put(
    '/words',
    validate(
      'json',
      wordBody.extend({
        score: z.number().int().min(1).max(10),
        cefrLevel: levelSchema.nullable(),
      }),
    ),
    async (c) => {
      return c.json({ word: await setWordDifficulty(c.var.db, c.var.userId, c.req.valid('json')) })
    },
  )
  .post('/words/rescore', validate('json', wordBody), async (c) => {
    return c.json(await rescoreWordAdmin(c.var.db, c.env, c.var.userId, c.req.valid('json').word))
  })
  .get(
    '/words/forgotten',
    validate(
      'query',
      z.object({
        days: z.coerce.number().int().min(1).max(365).default(90),
        minReviews: z.coerce.number().int().min(1).max(1000).default(5),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      }),
    ),
    async (c) => c.json(await getForgottenWords(c.var.db, c.req.valid('query'))),
  )
  // --- Kết quả AI đã cache ---
  .get(
    '/ai-cache',
    validate(
      'query',
      z.object({
        ...page,
        task: z.enum(AI_TASKS).optional(),
        q: z.string().trim().max(100).optional(),
      }),
    ),
    async (c) => c.json(await listAiCache(c.var.db, c.req.valid('query'))),
  )
  .delete('/ai-cache/:hash', async (c) => {
    await deleteAiCacheEntry(c.var.db, c.var.userId, c.req.param('hash'))
    return c.body(null, 204)
  })
