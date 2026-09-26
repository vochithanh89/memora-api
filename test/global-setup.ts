// Chạy trong Node (không phải Workers runtime): apply migration vào DB test trước khi chạy test.
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Pool } from 'pg'

export default async function setup() {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL!, max: 1 })
  try {
    await migrate(drizzle({ client: pool }), { migrationsFolder: './drizzle' })
  } finally {
    await pool.end()
  }
}
