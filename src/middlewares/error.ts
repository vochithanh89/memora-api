import type { ErrorHandler, NotFoundHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { AppEnv } from '../env'
import { AppError, errorDetails } from '../lib/errors'

export const errorHandler: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof AppError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status)
  }
  if (err instanceof HTTPException) {
    return c.json({ error: { code: 'http_error', message: err.message } }, err.status)
  }
  console.error({ requestId: c.var.requestId, message: 'Unhandled error', ...errorDetails(err) })
  return c.json({ error: { code: 'internal_error', message: 'Internal server error' } }, 500)
}

export const notFoundHandler: NotFoundHandler<AppEnv> = (c) =>
  c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404)
