// Chạy trong Node (không phải Workers runtime): apply migration và seed thư viện bộ từ mẫu
// vào DB test trước khi chạy test.
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Pool } from 'pg'
import { seedLibrary } from '../scripts/seed-library'
import { createDb } from '../src/db/client'

export default async function setup() {
  const url = process.env.TEST_DATABASE_URL!
  const pool = new Pool({ connectionString: url, max: 1 })
  try {
    await migrate(drizzle({ client: pool }), { migrationsFolder: './drizzle' })
  } finally {
    await pool.end()
  }

  const { db, client } = createDb(url)
  try {
    await seedLibrary(db)
  } finally {
    await client.end()
  }
}
