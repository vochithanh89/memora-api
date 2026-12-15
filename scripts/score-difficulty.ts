// Chấm bù độ khó (F17) cho mọi từ chưa có trong word_difficulty: thẻ của người học và thư viện bộ
// từ mẫu. Thẻ mới đã được chấm tự động khi tạo; script này dùng một lần sau khi bật tính năng, hoặc
// sau khi đổi dữ liệu thư viện. Chạy: npm run db:score-difficulty (cần DATABASE_URL và LLM_API_KEY).
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { createDb } from '../src/db/client'
import { users } from '../src/db/schema'
import { DIFFICULTY_LANGUAGE, scoreWords } from '../src/services/difficulty'

try {
  process.loadEnvFile('.env')
} catch {
  // CI truyền biến môi trường trực tiếp
}
const devVar = (name: string) => {
  try {
    return readFileSync('.dev.vars', 'utf8')
      .match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]
      ?.trim()
  } catch {
    return undefined
  }
}
const env = {
  LLM_API_KEY: process.env.LLM_API_KEY ?? devVar('LLM_API_KEY') ?? '',
  LLM_MODEL: process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
}
if (!env.LLM_API_KEY) {
  console.error('LLM_API_KEY is missing (.dev.vars or environment)')
  process.exit(1)
}

const { db, client } = createDb(process.env.DATABASE_URL!)
try {
  const { rows } = await db.execute<{ word: string }>(sql`
    select distinct w.word from (
      select word_normalized as word from cards
      union
      select lower(regexp_replace(trim(word), '\\s+', ' ', 'g')) from library_cards
    ) w
    left join word_difficulty d on d.word = w.word and d.language = ${DIFFICULTY_LANGUAGE}
    where d.word is null
  `)
  console.log(`Words without difficulty: ${rows.length}`)
  // ai_generation_logs cần user_id: ghi dưới tên user đầu tiên (thường là tài khoản quản trị / demo)
  const [owner] = await db.select({ id: users.id }).from(users).orderBy(users.createdAt).limit(1)
  if (!owner) throw new Error('No users in the database')
  const result = await scoreWords(
    db,
    env,
    owner!.id,
    rows.map((r) => r.word),
  )
  console.log(`Scored ${result.scored} words`)
} finally {
  await client.end()
}
