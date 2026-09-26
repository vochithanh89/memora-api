import { createMiddleware } from 'hono/factory'
import { createDb } from '../db/client'
import type { AppEnv } from '../env'

/** Tạo DB client cho mỗi request và đóng kết nối sau khi response đã gửi. */
export const dbMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const { db, client } = createDb(c.env.HYPERDRIVE.connectionString)
  c.set('db', db)
  try {
    await next()
  } finally {
    c.executionCtx.waitUntil(client.end())
  }
})
