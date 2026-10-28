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
export const userRole = pgEnum('user_role', ['user', 'admin'])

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
  // --- Gói Premium (F16) ---
  // Hết hạn Premium; null = chưa từng mua. Mỗi lần thanh toán cộng thêm 30 ngày.
  premiumUntil: timestamp({ withTimezone: true }),
  // Số giây đã dùng thử Premium (tối đa 600 = 10 phút), cộng dồn theo nhịp heartbeat. Admin cấp
  // thêm dùng thử thì giá trị có thể âm (còn hơn 10 phút).
  trialUsedSeconds: integer().notNull().default(0),
  trialBeatAt: timestamp({ withTimezone: true }),
  // --- Quản trị (F18) ---
  role: userRole().notNull().default('user'),
  // Bị admin khóa: không đăng nhập được, phiên hiện tại bị chặn ngay (requireAuth)
  lockedAt: timestamp({ withTimezone: true }),
  lockedReason: text(),
  ...timestamps,
})

/** Nhật ký thao tác của admin (F18): mọi thao tác ghi dữ liệu trong /v1/admin đều ghi vào đây. */
export const adminAuditLogs = pgTable(
  'admin_audit_logs',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    // Admin bị xóa thì giữ log, chỉ mất liên kết
    adminId: uuid().references(() => users.id, { onDelete: 'set null' }),
    // vd `user.premium.grant`, `user.lock`
    action: text().notNull(),
    targetType: text().notNull(),
    targetId: text().notNull(),
    // Giá trị trước / sau, lý do… (không bao giờ chứa mật khẩu hay token)
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.createdAt), index().on(t.targetType, t.targetId, t.createdAt)],
)

export const paymentStatus = pgEnum('payment_status', ['pending', 'paid', 'failed'])

/** Giao dịch thanh toán (F16). Hiện chỉ VNPay; `txn_ref` là mã đơn gửi sang VNPay (vnp_TxnRef). */
export const payments = pgTable(
  'payments',
  {
    id: uuid().primaryKey().defaultRandom(),
    // Xóa user (admin, F18) vẫn giữ giao dịch để đối soát doanh thu: chỉ mất liên kết
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    provider: text().notNull().default('vnpay'),
    txnRef: text().notNull().unique(),
    // VND, không nhân 100 (VNPay nhận vnp_Amount = amount × 100)
    amount: integer().notNull(),
    // Số tháng Premium của gói
    months: smallint().notNull().default(1),
    // Số ngày Premium được cộng khi thanh toán thành công; chốt lúc tạo đơn theo cấu hình (F18)
    days: integer().notNull().default(30),
    status: paymentStatus().notNull().default('pending'),
    // Thông tin VNPay trả về khi xác nhận (để đối soát)
    responseCode: text(),
    transactionNo: text(),
    bankCode: text(),
    payDate: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp({ withTimezone: true }),
  },
  (t) => [index().on(t.userId, t.createdAt)],
)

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
  // Nhóm tuổi (AGE_GROUPS, F15); null khi chưa trả lời
  ageGroup: text(),
  completedAt: timestamp({ withTimezone: true }),
  skippedAt: timestamp({ withTimezone: true }),
  ...timestamps,
})

/** Kết quả bài kiểm tra trình độ (F14), giữ mọi lần làm để làm dữ liệu */
export const placementResults = pgTable(
  'placement_results',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    level: text().notNull(),
    correct: smallint().notNull(),
    total: smallint().notNull(),
    // Số câu đúng / tổng theo từng cấp: { "A1": [5, 5], "A2": [4, 5], … }
    byLevel: jsonb().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.createdAt)],
)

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
    // Nhóm tuổi phù hợp (AGE_GROUPS, F15)
    ageGroups: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    language: text().notNull().default('en'),
    cardCount: integer().notNull().default(0),
    sortOrder: integer().notNull().default(0),
    // false: admin ẩn bộ này khỏi thư viện (F18); deck người dùng đã sao chép không bị ảnh hưởng
    isPublished: boolean().notNull().default(true),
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
  (t) => [
    index().on(t.userId, t.reviewedAt),
    index().on(t.cardId),
    // Thống kê toàn hệ thống của admin (F18): người học hoạt động theo ngày
    index().on(t.reviewedAt),
  ],
)

export const wordDifficulty = pgTable(
  'word_difficulty',
  {
    word: text().notNull(),
    language: text().notNull(),
    // Độ khó 1–10 với người Việt học tiếng Anh, do AI chấm (F17); quyết định hệ số dễ ban đầu SM-2
    score: smallint().notNull(),
    // Cấp độ CEFR của từ (A1–C2), AI chấm cùng lúc; dùng để lọc / sắp xếp từ (F15)
    cefrLevel: text(),
    model: text().notNull(),
    // 'manual': admin sửa tay (F18), AI không chấm đè
    source: text().$type<'ai' | 'manual'>().notNull().default('ai'),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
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

/**
 * Cấu hình chỉnh được lúc chạy từ trang quản trị (F18): giá Premium, dùng thử, quota AI… Mỗi
 * khóa một dòng, giá trị kiểm tra bằng zod trong src/services/settings.ts (thiếu thì dùng mặc định).
 */
export const appSettings = pgTable('app_settings', {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})
