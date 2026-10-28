// Dữ liệu demo cho môi trường local. Chạy lại được nhiều lần (xóa user demo cũ trước khi tạo).
import { eq, like, sql } from 'drizzle-orm'
import { createDb } from '../src/db/client'
import {
  cards,
  decks,
  learnerProfiles,
  payments,
  reviewLogs,
  studyProgress,
  users,
} from '../src/db/schema'
import { hashPassword } from '../src/lib/password'
import { simulateHistory } from './lib/simulate-history'
import { seedLibrary } from './seed-library'

try {
  process.loadEnvFile('.env')
} catch {
  // dùng DATABASE_URL từ môi trường
}

const DEMO_EMAIL = 'demo@memora.local'
const DEMO_PASSWORD = 'demo1234'
// Admin mặc định (F18), khớp `ADMIN_EMAILS` trong wrangler.jsonc. Mật khẩu chỉ dùng khi dev:
// trên production không chạy script này, admin tự đăng ký bằng email đó.
const ADMIN_EMAILS = ['ct03dev@gmail.com', 'ctchannel89@gmail.com']
const ADMIN_PASSWORD = 'admin1234'

const WORDS: Array<[word: string, meaning: string, ipa: string, pos: string, example: string]> = [
  ['abandon', 'từ bỏ', '/əˈbændən/', 'verb', 'They had to abandon the car in the snow.'],
  ['benefit', 'lợi ích', '/ˈbenɪfɪt/', 'noun', 'Regular exercise has many health benefits.'],
  [
    'curious',
    'tò mò',
    '/ˈkjʊəriəs/',
    'adjective',
    'Children are naturally curious about the world.',
  ],
  [
    'determine',
    'xác định',
    '/dɪˈtɜːmɪn/',
    'verb',
    'Tests will determine the cause of the problem.',
  ],
  [
    'efficient',
    'hiệu quả',
    '/ɪˈfɪʃnt/',
    'adjective',
    'This engine is more efficient than the old one.',
  ],
  [
    'frequent',
    'thường xuyên',
    '/ˈfriːkwənt/',
    'adjective',
    'She is a frequent visitor to the museum.',
  ],
  [
    'generate',
    'tạo ra',
    '/ˈdʒenəreɪt/',
    'verb',
    'Solar panels generate electricity from sunlight.',
  ],
  ['hesitate', 'do dự', '/ˈhezɪteɪt/', 'verb', "Don't hesitate to ask if you need help."],
  ['improve', 'cải thiện', '/ɪmˈpruːv/', 'verb', 'I want to improve my English pronunciation.'],
  ['journey', 'chuyến đi', '/ˈdʒɜːni/', 'noun', 'The journey took three hours by train.'],
  ['knowledge', 'kiến thức', '/ˈnɒlɪdʒ/', 'noun', 'Reading is a great way to gain knowledge.'],
  ['legacy', 'di sản', '/ˈleɡəsi/', 'noun', 'The war left a legacy of hatred.'],
  ['maintain', 'duy trì', '/meɪnˈteɪn/', 'verb', 'It is important to maintain a healthy diet.'],
  ['negotiate', 'đàm phán', '/nɪˈɡəʊʃieɪt/', 'verb', 'The union negotiated a new contract.'],
  ['obvious', 'rõ ràng', '/ˈɒbviəs/', 'adjective', 'It was obvious that she was tired.'],
  ['persuade', 'thuyết phục', '/pəˈsweɪd/', 'verb', 'He persuaded me to join the club.'],
  ['quality', 'chất lượng', '/ˈkwɒləti/', 'noun', 'We only sell products of the highest quality.'],
  [
    'reliable',
    'đáng tin cậy',
    '/rɪˈlaɪəbl/',
    'adjective',
    'She is a reliable source of information.',
  ],
  [
    'significant',
    'đáng kể',
    '/sɪɡˈnɪfɪkənt/',
    'adjective',
    'There was a significant increase in sales.',
  ],
  ['tolerate', 'chịu đựng', '/ˈtɒləreɪt/', 'verb', 'I cannot tolerate such rude behaviour.'],
]

const { db, client } = createDb(process.env.DATABASE_URL!)

try {
  const library = await seedLibrary(db)
  console.log(`Library: ${library.inserted}/${library.decks} decks added (existing decks kept)`)

  await db.delete(users).where(eq(users.email, DEMO_EMAIL))

  const [user] = await db
    .insert(users)
    .values({
      email: DEMO_EMAIL,
      passwordHash: await hashPassword(DEMO_PASSWORD),
      name: 'Demo User',
      level: 'B1',
      abGroup: 'adaptive',
      emailVerifiedAt: new Date(),
      // Premium 1 năm (F16) để dùng thử mọi tính năng; E2E cũng cần (AI, trắc nghiệm, thư viện)
      premiumUntil: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    })
    .returning()

  // Đã làm khảo sát ban đầu, để đăng nhập xong vào thẳng dashboard (E2E dùng tài khoản này)
  await db.insert(learnerProfiles).values({
    userId: user!.id,
    level: 'B1',
    targetLevel: 'B2',
    goals: ['exam', 'work'],
    interests: ['work_business', 'travel', 'science_tech'],
    ageGroup: 'adults',
    dailyMinutes: 20,
    completedAt: new Date(),
  })

  const deckSpecs = [
    {
      title: 'IELTS Core Vocabulary',
      description: 'Từ vựng học thuật thường gặp',
      words: WORDS.slice(0, 12),
    },
    {
      title: 'Everyday English',
      description: 'Từ vựng giao tiếp hằng ngày',
      words: WORDS.slice(12),
    },
  ]

  const cardIds: string[] = []
  for (const spec of deckSpecs) {
    const [deck] = await db
      .insert(decks)
      .values({
        userId: user!.id,
        title: spec.title,
        description: spec.description,
        cardCount: spec.words.length,
      })
      .returning()

    const created = await db
      .insert(cards)
      .values(
        spec.words.map(([word, meaning, ipa, partOfSpeech, example], i) => ({
          deckId: deck!.id,
          word,
          wordNormalized: word.trim().toLowerCase(),
          meaning,
          ipa,
          partOfSpeech,
          example,
          // Giữ đúng thứ tự nhập (như createCards trong app)
          createdAt: new Date(Date.now() + i),
        })),
      )
      .returning({ id: cards.id })
    cardIds.push(...created.map((c) => c.id))
  }

  // Lịch sử ôn 30 ngày (mô phỏng bằng SM-2 thật) để dashboard / biểu đồ có dữ liệu
  const history = simulateHistory(cardIds, {
    now: new Date(),
    days: 30,
    newPerDay: 3,
    timezone: user!.timezone,
  })
  await db.insert(reviewLogs).values(
    history.logs.map((log) => ({
      ...log,
      clientReviewId: crypto.randomUUID(),
      userId: user!.id,
      algorithm: 'sm2' as const,
    })),
  )
  await db
    .insert(studyProgress)
    .values(
      history.progress.map(({ cardId, ...state }) => ({ ...state, cardId, userId: user!.id })),
    )

  // Vài giao dịch mẫu để trang Doanh thu của admin có số liệu (xóa bản cũ trước khi tạo lại)
  await db.delete(payments).where(like(payments.txnRef, 'MEMSEED%'))
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000)
  const samplePayments: Array<
    Pick<
      typeof payments.$inferInsert,
      'txnRef' | 'paidAt' | 'createdAt' | 'status' | 'responseCode'
    >
  > = [
    {
      txnRef: 'MEMSEED1',
      paidAt: daysAgo(20),
      createdAt: daysAgo(20),
      status: 'paid',
      responseCode: '00',
    },
    { txnRef: 'MEMSEED2', createdAt: daysAgo(12), status: 'failed', responseCode: '24' },
    {
      txnRef: 'MEMSEED3',
      paidAt: daysAgo(3),
      createdAt: daysAgo(3),
      status: 'paid',
      responseCode: '00',
    },
  ]
  await db
    .insert(payments)
    .values(
      samplePayments.map((p) => ({ ...p, userId: user!.id, amount: 99_000, bankCode: 'NCB' })),
    )

  // Admin: giữ nguyên nếu đã có (không xóa, để giữ nhật ký quản trị), chỉ đảm bảo quyền
  for (const email of ADMIN_EMAILS) {
    await db
      .insert(users)
      .values({
        email,
        passwordHash: await hashPassword(ADMIN_PASSWORD),
        name: 'Quản trị viên',
        abGroup: 'sm2',
        emailVerifiedAt: new Date(),
        role: 'admin',
      })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          role: 'admin',
          lockedAt: null,
          emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())`,
        },
      })
    const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    // Bỏ qua khảo sát ban đầu để vào thẳng app
    await db
      .insert(learnerProfiles)
      .values({ userId: admin!.id, skippedAt: new Date() })
      .onConflictDoNothing({ target: learnerProfiles.userId })
    console.log(`Seeded admin ${email} / ${ADMIN_PASSWORD}`)
  }

  console.log(
    `Seeded ${DEMO_EMAIL} / ${DEMO_PASSWORD} with ${deckSpecs.length} decks, ${WORDS.length} cards, ` +
      `${history.logs.length} simulated reviews over 30 days`,
  )
} finally {
  await client.end()
}
