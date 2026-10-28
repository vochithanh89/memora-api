// Seed thư viện bộ từ mẫu (data/library) vào DB — dùng cho dev (`npm run db:seed`), test
// (global-setup) và CI khi deploy. Từ F18, admin sửa thư viện ngay trong DB, nên `data/library` chỉ
// là dữ liệu khởi tạo: mặc định chỉ thêm bộ chưa có (theo `slug`), không ghi đè hay xóa gì.
// `--reset` ghi đè các bộ có trong data/library bằng dữ liệu trong code (bộ admin tạo vẫn giữ).
import { eq, inArray } from 'drizzle-orm'
import { pathToFileURL } from 'node:url'
import { CEFR_LEVELS, LIBRARY_DECKS, type LibraryDeckData } from '../data/library'
import { createDb, type Db } from '../src/db/client'
import { libraryCards, libraryDecks } from '../src/db/schema'
import { AGE_GROUPS, cardInputSchema, INTERESTS } from '../src/lib/schemas'
import { normalizeWord } from '../src/services/cards'

/** Kiểm tra dữ liệu trước khi seed; trả về danh sách lỗi (rỗng = hợp lệ). */
export function validateLibrary(decks: LibraryDeckData[]): string[] {
  const errors: string[] = []
  const slugs = new Set<string>()
  for (const deck of decks) {
    if (slugs.has(deck.slug)) errors.push(`Duplicate slug: ${deck.slug}`)
    slugs.add(deck.slug)
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(deck.slug)) errors.push(`Invalid slug: ${deck.slug}`)
    if (!CEFR_LEVELS.includes(deck.level)) errors.push(`${deck.slug}: invalid level`)
    if (deck.cards.length === 0) errors.push(`${deck.slug}: no cards`)
    if (deck.interests.length === 0) errors.push(`${deck.slug}: no interests`)
    if (deck.ageGroups.length === 0) errors.push(`${deck.slug}: no age groups`)
    for (const group of deck.ageGroups) {
      if (!AGE_GROUPS.includes(group)) errors.push(`${deck.slug}: unknown age group ${group}`)
    }
    for (const interest of deck.interests) {
      if (!INTERESTS.includes(interest)) errors.push(`${deck.slug}: unknown interest ${interest}`)
    }

    const words = new Set<string>()
    deck.cards.forEach(([word, partOfSpeech, ipa, meaning, example], i) => {
      const parsed = cardInputSchema.safeParse({ word, partOfSpeech, ipa, meaning, example })
      if (!parsed.success) {
        errors.push(`${deck.slug}#${i} (${word}): ${parsed.error.issues[0]?.message}`)
      }
      const key = normalizeWord(word)
      if (words.has(key)) errors.push(`${deck.slug}: duplicate word "${word}"`)
      words.add(key)
      if (!/^\/.+\/$/.test(ipa)) errors.push(`${deck.slug}: IPA of "${word}" must be /…/`)
    })
  }
  return errors
}

export async function seedLibrary(
  db: Db,
  decks: LibraryDeckData[] = LIBRARY_DECKS,
  opts: { reset?: boolean } = {},
) {
  const errors = validateLibrary(decks)
  if (errors.length > 0) throw new Error(`Invalid library data:\n${errors.join('\n')}`)

  let inserted = 0
  await db.transaction(async (tx) => {
    const slugs = decks.map((d) => d.slug)
    const existing = new Set(
      (
        await tx
          .select({ slug: libraryDecks.slug })
          .from(libraryDecks)
          .where(inArray(libraryDecks.slug, slugs))
      ).map((r) => r.slug),
    )
    for (const [index, deck] of decks.entries()) {
      // Bộ đã có (có thể admin đã sửa): giữ nguyên, trừ khi `reset`
      if (existing.has(deck.slug) && !opts.reset) continue
      inserted++
      const values = {
        slug: deck.slug,
        title: deck.title,
        description: deck.description,
        level: deck.level,
        topic: deck.topic,
        interests: deck.interests,
        ageGroups: deck.ageGroups,
        language: 'en',
        cardCount: deck.cards.length,
        sortOrder: index,
      }
      const [row] = await tx
        .insert(libraryDecks)
        .values(values)
        .onConflictDoUpdate({
          target: libraryDecks.slug,
          set: { ...values, updatedAt: new Date() },
        })
        .returning({ id: libraryDecks.id })

      // Thẻ của thư viện được thay toàn bộ; deck người dùng đã sao chép không bị ảnh hưởng.
      await tx.delete(libraryCards).where(eq(libraryCards.libraryDeckId, row!.id))
      await tx.insert(libraryCards).values(
        deck.cards.map(([word, partOfSpeech, ipa, meaning, example], position) => ({
          libraryDeckId: row!.id,
          position,
          word,
          partOfSpeech,
          ipa,
          meaning,
          example,
        })),
      )
    }
  })

  return {
    decks: decks.length,
    cards: decks.reduce((n, d) => n + d.cards.length, 0),
    /** Số bộ vừa thêm (hoặc ghi đè khi `reset`) */
    inserted,
  }
}

// Chạy trực tiếp: `npm run db:seed:library`
// `npm run db:check-library`: chỉ kiểm tra dữ liệu, không cần DB
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--check')) {
    const errors = validateLibrary(LIBRARY_DECKS)
    if (errors.length > 0) {
      console.error(errors.join('\n'))
      process.exit(1)
    }
    for (const level of CEFR_LEVELS) {
      const decks = LIBRARY_DECKS.filter((d) => d.level === level)
      const cards = decks.reduce((n, d) => n + d.cards.length, 0)
      console.log(`${level}: ${decks.length} decks, ${cards} cards`)
    }
    const total = LIBRARY_DECKS.reduce((n, d) => n + d.cards.length, 0)
    console.log(`Library OK: ${LIBRARY_DECKS.length} decks, ${total} cards`)
    process.exit(0)
  }
  try {
    process.loadEnvFile('.env')
  } catch {
    // dùng DATABASE_URL từ môi trường (CI)
  }
  const { db, client } = createDb(process.env.DATABASE_URL!)
  try {
    const reset = process.argv.includes('--reset')
    const result = await seedLibrary(db, LIBRARY_DECKS, { reset })
    console.log(
      `Library: ${result.inserted}/${result.decks} decks ${reset ? 'reset from data/library' : 'added (existing decks kept)'}`,
    )
  } finally {
    await client.end()
  }
}
