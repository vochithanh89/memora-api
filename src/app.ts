import { Hono } from 'hono'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import type { AppEnv } from './env'
import { dbMiddleware } from './middlewares/db'
import { errorHandler, notFoundHandler } from './middlewares/error'
import { authRoutes } from './routes/auth'
import { healthRoutes } from './routes/health'
import { meRoutes } from './routes/me'

const v1 = new Hono<AppEnv>()
  .use(dbMiddleware)
  .route('/health', healthRoutes)
  .route('/auth', authRoutes)
  .route('/me', meRoutes)

export const app = new Hono<AppEnv>()
  .use(requestId())
  .use(secureHeaders())
  .route('/v1', v1)
  .onError(errorHandler)
  .notFound(notFoundHandler)
