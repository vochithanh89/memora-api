import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { deckLanguageSchema, levelSchema } from '../lib/schemas'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import { requirePremium } from '../middlewares/premium'
import { autofillCard, getAiQuota, TEXT_TO_DECK_MAX_CHARS, textToDeck } from '../services/ai'

const autofillBody = z.object({
  word: z.string().trim().min(1).max(100),
  language: deckLanguageSchema.default('en'),
})

const textToDeckBody = z.object({
  text: z.string().trim().min(20, 'Text is too short').max(TEXT_TO_DECK_MAX_CHARS),
  level: levelSchema.default('B1'),
})

export const aiRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/quota', async (c) => {
    return c.json(await getAiQuota(c.var.db, c.var.userId))
  })
  // Tính năng Premium (F16); xem quota thì miễn phí
  .post('/autofill', requirePremium, validate('json', autofillBody), async (c) => {
    const ctx = { db: c.var.db, env: c.env, userId: c.var.userId }
    return c.json(await autofillCard(ctx, c.req.valid('json')))
  })
  .post('/text-to-deck', requirePremium, validate('json', textToDeckBody), async (c) => {
    const ctx = { db: c.var.db, env: c.env, userId: c.var.userId }
    return c.json(await textToDeck(ctx, c.req.valid('json')))
  })
