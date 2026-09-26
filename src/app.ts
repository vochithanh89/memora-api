import { Hono } from 'hono'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import type { AppEnv } from './env'
import { dbMiddleware } from './middlewares/db'
import { errorHandler, notFoundHandler } from './middlewares/error'
import { healthRoutes } from './routes/health'

const v1 = new Hono<AppEnv>().use(dbMiddleware).route('/health', healthRoutes)

export const app = new Hono<AppEnv>()
  .use(requestId())
  .use(secureHeaders())
  .route('/v1', v1)
  .onError(errorHandler)
  .notFound(notFoundHandler)
