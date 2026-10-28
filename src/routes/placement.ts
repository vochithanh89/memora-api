import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../env'
import { validate } from '../lib/validate'
import { requireAuth } from '../middlewares/auth'
import { buildPlacementTest, gradePlacementTest } from '../services/placement'

const gradeBody = z.object({
  answers: z
    .array(
      z.object({
        id: z.uuid(),
        // null = "Tôi không biết"
        answer: z.string().max(500).nullable(),
      }),
    )
    .min(1)
    .max(60),
})

// Bài kiểm tra trình độ (F14): miễn phí, làm được cả trước khi xong khảo sát ban đầu
export const placementRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', async (c) => c.json(await buildPlacementTest(c.var.db)))
  .post('/', validate('json', gradeBody), async (c) => {
    return c.json(await gradePlacementTest(c.var.db, c.var.userId, c.req.valid('json').answers))
  })
