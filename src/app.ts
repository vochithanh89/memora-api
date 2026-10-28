import { Hono } from 'hono'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import type { AppEnv } from './env'
import { dbMiddleware } from './middlewares/db'
import { errorHandler, notFoundHandler } from './middlewares/error'
import { adminRoutes } from './routes/admin'
import { aiRoutes } from './routes/ai'
import { authRoutes } from './routes/auth'
import { billingRoutes } from './routes/billing'
import { cardRoutes } from './routes/cards'
import { deckRoutes } from './routes/decks'
import { healthRoutes } from './routes/health'
import { libraryRoutes } from './routes/library'
import { meRoutes } from './routes/me'
import { placementRoutes } from './routes/placement'
import { reviewRoutes } from './routes/reviews'
import { settingsRoutes } from './routes/settings'
import { statsRoutes } from './routes/stats'

const v1 = new Hono<AppEnv>()
  .use(dbMiddleware)
  .route('/health', healthRoutes)
  .route('/auth', authRoutes)
  .route('/me', meRoutes)
  .route('/decks', deckRoutes)
  .route('/cards', cardRoutes)
  .route('/library', libraryRoutes)
  .route('/reviews', reviewRoutes)
  .route('/stats', statsRoutes)
  .route('/ai', aiRoutes)
  .route('/placement-test', placementRoutes)
  .route('/billing', billingRoutes)
  .route('/admin', adminRoutes)
  .route('/settings', settingsRoutes)

export const app = new Hono<AppEnv>()
  .use(requestId())
  .use(secureHeaders())
  .route('/v1', v1)
  .onError(errorHandler)
  .notFound(notFoundHandler)
