import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'

export function createDb(connectionString: string) {
  const client = postgres(connectionString, {
    // Hyperdrive đã pool phía Cloudflare; mỗi request chỉ cần vài kết nối.
    max: 5,
    // Tắt truy vấn lấy danh sách type lúc kết nối — thêm một round-trip không cần thiết.
    fetch_types: false,
  })
  const db = drizzle(client, { schema, casing: 'snake_case' })
  return { db, client }
}

export type Db = ReturnType<typeof createDb>['db']
