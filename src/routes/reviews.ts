import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import { countDueCards, listDueCards, submitReview } from '../services/study'

const reviewBody = z.object({
  cardId: z.string(),
  recalled: z.boolean(),
  // Thời gian từ lúc thẻ hiện ra đến lúc lật / trả lời; chặn trên 10 phút (bỏ đi làm việc khác)
  responseMs: z
    .number()
    .int()
    .min(0)
    .transform((ms) => Math.min(ms, 10 * 60 * 1000)),
  clientReviewId: z.uuid(),
  source: z.enum(['flashcard', 'quiz']).default('flashcard'),
})

const dueQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
})

export const reviewRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .post('/', validate('json', reviewBody), async (c) => {
    const result = await submitReview(c.var.db, c.var.userId, c.req.valid('json'))
    return c.json(result, result.duplicate ? 200 : 201)
  })
  .get('/due', validate('query', dueQuery), async (c) => {
    const cards = await listDueCards(c.var.db, c.var.userId, c.req.valid('query').limit)
    return c.json({ cards })
  })
  .get('/due/count', async (c) => {
    return c.json({ count: await countDueCards(c.var.db, c.var.userId) })
  })
