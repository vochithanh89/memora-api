import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import {
  cardInputSchema,
  deckDescriptionSchema,
  deckLanguageSchema,
  deckTitleSchema,
} from '../lib/schemas'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import { requirePremium } from '../middlewares/premium'
import { createCards, IMPORT_MAX_ROWS, importCards, listCards } from '../services/cards'
import {
  createDeck,
  deleteDeck,
  getDeckWithProgress,
  listDecks,
  updateDeck,
} from '../services/decks'
import { scoreDeckInBackground } from '../services/difficulty'
import { buildQuiz } from '../services/quiz'
import { getStudyQueue } from '../services/study'

const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(12),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['updated', 'created', 'title']).default('updated'),
})

const deckBody = z.object({
  title: deckTitleSchema,
  description: deckDescriptionSchema,
  language: deckLanguageSchema.optional(),
})

const deckPatch = deckBody
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'Nothing to update')

// Chấp nhận một thẻ hoặc mảng thẻ; tối đa 500 thẻ mỗi lần
const cardsBody = z.union([
  cardInputSchema.transform((card) => [card]),
  z.object({ cards: z.array(cardInputSchema).min(1).max(500) }).transform((b) => b.cards),
])

const importBody = z.object({
  // ~1 MB
  csv: z.string().min(1).max(1_000_000),
  dryRun: z.boolean().default(true),
})

const studyQuery = z.object({
  mode: z.enum(['due', 'all']).default('due'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
})

const quizQuery = z.object({
  count: z.coerce.number().int().min(1).max(50).default(10),
  direction: z.enum(['word_to_meaning', 'meaning_to_word']).default('word_to_meaning'),
})

export const deckRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', validate('query', listQuery), async (c) => {
    return c.json(await listDecks(c.var.db, c.var.userId, c.req.valid('query')))
  })
  .post('/', validate('json', deckBody), async (c) => {
    const deck = await createDeck(c.var.db, c.var.userId, c.req.valid('json'))
    return c.json({ deck }, 201)
  })
  .get('/:id', async (c) => {
    const deck = await getDeckWithProgress(c.var.db, c.var.userId, c.req.param('id'))
    return c.json({ deck })
  })
  .patch('/:id', validate('json', deckPatch), async (c) => {
    const deck = await updateDeck(c.var.db, c.var.userId, c.req.param('id'), c.req.valid('json'))
    return c.json({ deck })
  })
  .delete('/:id', async (c) => {
    await deleteDeck(c.var.db, c.var.userId, c.req.param('id'))
    return c.body(null, 204)
  })
  // --- Thẻ trong deck ---
  .get('/:id/cards', async (c) => {
    const cards = await listCards(c.var.db, c.var.userId, c.req.param('id'))
    return c.json({ cards })
  })
  .post('/:id/cards', validate('json', cardsBody), async (c) => {
    const result = await createCards(c.var.db, c.var.userId, c.req.param('id'), c.req.valid('json'))
    // F17: AI chấm độ khó các từ mới sau khi trả response
    if (result.created.length > 0) {
      scoreDeckInBackground(c.executionCtx, c.env, c.var.userId, c.req.param('id'))
    }
    return c.json(result, 201)
  })
  .post('/:id/cards/import', validate('json', importBody), async (c) => {
    const { csv, dryRun } = c.req.valid('json')
    const result = await importCards(c.var.db, c.var.userId, c.req.param('id'), csv, dryRun)
    if (!dryRun) scoreDeckInBackground(c.executionCtx, c.env, c.var.userId, c.req.param('id'))
    return c.json({ ...result, maxRows: IMPORT_MAX_ROWS }, dryRun ? 200 : 201)
  })
  // --- Học ---
  .get('/:id/study', validate('query', studyQuery), async (c) => {
    const { mode, limit } = c.req.valid('query')
    return c.json(await getStudyQueue(c.var.db, c.var.userId, c.req.param('id'), mode, limit))
  })
  // --- Trắc nghiệm (F11) ---
  // Trắc nghiệm là tính năng Premium (F16)
  .get('/:id/quiz', requirePremium, validate('query', quizQuery), async (c) => {
    return c.json(await buildQuiz(c.var.db, c.var.userId, c.req.param('id'), c.req.valid('query')))
  })
