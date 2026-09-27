import { Hono } from 'hono'
import { z } from 'zod'
import { CEFR_LEVELS } from '../../data/library'
import type { AppEnv } from '../env'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import { addLibraryDeck, getLibraryDeck, listLibrary, recommendLibrary } from '../services/library'

const listQuery = z.object({
  level: z.enum(CEFR_LEVELS).optional(),
  q: z.string().trim().max(120).optional(),
})

const recommendedQuery = z.object({
  limit: z.coerce.number().int().min(1).max(12).default(6),
})

export const libraryRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', validate('query', listQuery), async (c) => {
    return c.json(await listLibrary(c.var.db, c.var.userId, c.req.valid('query')))
  })
  // Khai báo trước '/:id'
  .get('/recommended', validate('query', recommendedQuery), async (c) => {
    const { limit } = c.req.valid('query')
    return c.json(await recommendLibrary(c.var.db, c.var.userId, limit))
  })
  .get('/:id', async (c) => {
    return c.json(await getLibraryDeck(c.var.db, c.var.userId, c.req.param('id')))
  })
  .post('/:id/add', async (c) => {
    const result = await addLibraryDeck(c.var.db, c.var.userId, c.req.param('id'))
    return c.json(result, result.alreadyAdded ? 200 : 201)
  })
