import { Hono } from 'hono'
import type { AppEnv } from '../env'
import { cardInputSchema } from '../lib/schemas'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import { deleteCard, updateCard } from '../services/cards'

const cardPatch = cardInputSchema
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'Nothing to update')

export const cardRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .patch('/:id', validate('json', cardPatch), async (c) => {
    const card = await updateCard(c.var.db, c.var.userId, c.req.param('id'), c.req.valid('json'))
    return c.json({ card })
  })
  .delete('/:id', async (c) => {
    await deleteCard(c.var.db, c.var.userId, c.req.param('id'))
    return c.body(null, 204)
  })
