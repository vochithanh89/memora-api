import { sql } from 'drizzle-orm'
import {
  bigserial,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

// Tên cột được sinh snake_case tự động (casing: 'snake_case' trong drizzle.config.ts và db client).

const timestamps = {
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
}

export const srsAlgorithm = pgEnum('srs_algorithm', ['sm2', 'hlr'])
export const abGroup = pgEnum('ab_group', ['sm2', 'adaptive'])
export const aiTask = pgEnum('ai_task', ['autofill', 'text_to_deck', 'difficulty'])
export const aiStatus = pgEnum('ai_status', ['success', 'cached', 'error'])
export const reviewSource = pgEnum('review_source', ['flashcard', 'quiz'])
export const emailTokenPurpose = pgEnum('email_token_purpose', ['verify_email', 'reset_password'])

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  // Luôn lưu dạng lowercase + trim
  email: text().notNull().unique(),
  // null: tài khoản chỉ đăng nhập bằng Google (chưa đặt mật khẩu)
  passwordHash: text(),
  // null: chưa xác thực email → chưa được đăng nhập bằng mật khẩu
  emailVerifiedAt: timestamp({ withTimezone: true }),
  name: text().notNull(),
  timezone: text().notNull().default('Asia/Ho_Chi_Minh'),
  level: text(),
  dailyNewLimit: smallint().notNull().default(20),
  abGroup: abGroup().notNull(),
  ...timestamps,
})

/**
 * Khảo sát ban đầu sau khi đăng ký / đăng nhập Google lần đầu. Chưa có dòng → cần khảo sát.
 * Bỏ qua → dòng chỉ có `skipped_at`. Các cột là dữ liệu cho gợi ý và mô hình sau này.
 */
export const learnerProfiles = pgTable('learner_profiles', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  // Trình độ tự đánh giá lúc làm khảo sát (users.level có thể đổi về sau)
  level: text(),
  targetLevel: text(),
  // Mã trong LEARNING_GOALS / INTERESTS (src/lib/schemas.ts)
  goals: text()
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  interests: text()
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  dailyMinutes: smallint(),
  completedAt: timestamp({ withTimezone: true }),
  skippedAt: timestamp({ withTimezone: true }),
  ...timestamps,
})

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text().notNull().unique(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    revokedAt: timestamp({ withTimezone: true }),
    // Chỉ có khi token bị thay bằng token mới (refresh). Thu hồi do logout / đổi mật khẩu thì null.
    rotatedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.userId)],
)

/** Token một lần gửi qua email (xác thực email, đặt lại mật khẩu). DB chỉ lưu sha256. */
export const emailTokens = pgTable(
  'email_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: emailTokenPurpose().notNull(),
    tokenHash: text().notNull().unique(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    usedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.purpose, t.createdAt)],
)

/** Tài khoản đăng nhập ngoài (hiện chỉ có Google), liên kết với user. */
export const oauthAccounts = pgTable(
  'oauth_accounts',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text().notNull(),
    // `sub` trong id_token của Google — định danh cố định, email có thể đổi
    providerUserId: text().notNull(),
    email: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.provider, t.providerUserId), index().on(t.userId)],
)

/** Bộ từ mẫu của hệ thống (thư viện). Người học sao chép thành deck riêng để học. */
export const libraryDecks = pgTable(
  'library_decks',
  {
    id: uuid().primaryKey().defaultRandom(),
    // Khóa ổn định để seed lại (upsert) mà không đổi id
    slug: text().notNull().unique(),
    title: text().notNull(),
    description: text().notNull(),
    // Trình độ CEFR: A1 … C2
    level: text().notNull(),
    topic: text().notNull(),
    // Mã chủ đề quan tâm (INTERESTS trong src/lib/schemas.ts), dùng để gợi ý theo khảo sát
    interests: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    language: text().notNull().default('en'),
    cardCount: integer().notNull().default(0),
    sortOrder: integer().notNull().default(0),
    ...timestamps,
  },
  (t) => [index().on(t.level, t.sortOrder)],
)

export const libraryCards = pgTable(
  'library_cards',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryDeckId: uuid()
      .notNull()
      .references(() => libraryDecks.id, { onDelete: 'cascade' }),
    position: integer().notNull(),
    word: text().notNull(),
    meaning: text().notNull(),
    ipa: text(),
    partOfSpeech: text(),
    example: text(),
  },
  (t) => [index().on(t.libraryDeckId, t.position)],
)

export const decks = pgTable(
  'decks',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text().notNull(),
    description: text(),
    language: text().notNull().default('en'),
    cardCount: integer().notNull().default(0),
    // Deck được sao chép từ thư viện (null nếu người dùng tự tạo)
    sourceLibraryDeckId: uuid().references(() => libraryDecks.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    index().on(t.userId, t.updatedAt),
    index().on(t.userId, t.sourceLibraryDeckId),
    // Cần extension pg_trgm (migration 0000_extensions)
    index('decks_title_trgm_idx').using('gin', t.title.op('gin_trgm_ops')),
  ],
)

export const cards = pgTable(
  'cards',
  {
    id: uuid().primaryKey().defaultRandom(),
    deckId: uuid()
      .notNull()
      .references(() => decks.id, { onDelete: 'cascade' }),
    word: text().notNull(),
    // lower(trim(word)) — dùng để chống trùng trong deck
    wordNormalized: text().notNull(),
    meaning: text().notNull(),
    ipa: text(),
    partOfSpeech: text(),
    example: text(),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.deckId, t.wordNormalized)],
)

export const studyProgress = pgTable(
  'study_progress',
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cardId: uuid()
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
    // SM-2
    easeFactor: doublePrecision().notNull().default(2.5),
    intervalDays: doublePrecision().notNull().default(0),
    repetitions: integer().notNull().default(0),
    // HLR (đơn vị: ngày)
    halfLife: doublePrecision(),
    reviewCount: integer().notNull().default(0),
    lapseCount: integer().notNull().default(0),
    streak: integer().notNull().default(0),
    lastReviewedAt: timestamp({ withTimezone: true }),
    dueAt: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.cardId] }), index().on(t.userId, t.dueAt)],
)

export const reviewLogs = pgTable(
  'review_logs',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    // Client sinh uuid cho mỗi lượt ôn để chống ghi trùng (double click / retry)
    clientReviewId: uuid().notNull().unique(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cardId: uuid()
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
    reviewedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    recalled: boolean().notNull(),
    responseMs: integer().notNull(),
    // Số ngày kể từ lần ôn trước (null nếu là lần đầu)
    deltaDays: doublePrecision(),
    algorithm: srsAlgorithm().notNull(),
    predictedP: doublePrecision(),
    modelVersion: integer(),
    // Trắc nghiệm có 25% đoán trúng → F7/F8 cần tách nguồn khi huấn luyện / đánh giá
    source: reviewSource().notNull().default('flashcard'),
  },
  (t) => [index().on(t.userId, t.reviewedAt), index().on(t.cardId)],
)

export const wordDifficulty = pgTable(
  'word_difficulty',
  {
    word: text().notNull(),
    language: text().notNull(),
    score: smallint().notNull(),
    model: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.word, t.language] })],
)

export const aiGenerationLogs = pgTable(
  'ai_generation_logs',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    task: aiTask().notNull(),
    inputHash: text().notNull(),
    status: aiStatus().notNull(),
    model: text(),
    tokensIn: integer(),
    tokensOut: integer(),
    latencyMs: integer(),
    error: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.createdAt)],
)

export const aiCache = pgTable('ai_cache', {
  inputHash: text().primaryKey(),
  task: aiTask().notNull(),
  response: jsonb().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

export const modelWeights = pgTable(
  'model_weights',
  {
    id: uuid().primaryKey().defaultRandom(),
    version: integer().notNull().unique(),
    weights: jsonb().$type<Record<string, number>>().notNull(),
    // { auc, mae, trainSize, testSize, … }
    metrics: jsonb().$type<Record<string, number>>().notNull(),
    isActive: boolean().notNull().default(false),
    trainedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // Chỉ một model active tại một thời điểm
  (t) => [
    uniqueIndex('model_weights_single_active_idx')
      .on(t.isActive)
      .where(sql`${t.isActive}`),
  ],
)
