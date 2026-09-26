import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import * as schema from './schema'

// node-postgres thay vì postgres.js: polyfill socket của postgres.js trên Workers ném
// "Stream was cancelled" (unhandled rejection) mỗi lần đóng kết nối.
export function createDb(connectionString: string) {
  // Pool kết nối lazy: request không truy vấn DB thì không mở kết nối.
  // Hyperdrive đã pool phía Cloudflare nên mỗi request chỉ cần vài kết nối.
  const client = new Pool({ connectionString, max: 5 })
  // Kết nối idle bị runtime đóng khi request kết thúc; không có listener thì Pool ném
  // unhandled error. Lỗi của truy vấn đang chạy vẫn được trả về qua promise của truy vấn đó.
  client.on('error', () => {})
  const db = drizzle({ client, schema, casing: 'snake_case' })
  return { db, client }
}

export type Db = ReturnType<typeof createDb>['db']
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
/** Dùng cho hàm service chạy được cả trong và ngoài transaction. */
export type Executor = Db | Tx
