// Người dùng mẫu cho môi trường local (mặc định 40, chọn bằng `-- --count 50`), để trang quản trị
// (F18: tổng quan, người dùng, doanh thu, trình độ, AI, nhật ký) và thống kê có số liệu. Email dạng
// `ten.ho98@gmail.com`; user mẫu nhận ra bằng id `5eed0000-…` (không theo email, để không đụng user
// thật). Ngoài hồ sơ, gói và giao dịch còn có: bộ từ tự tạo (gõ tay, nhập CSV, AI), lịch sử học theo
// giờ quen thuộc của từng người, log AI, phiên đăng nhập, tài khoản Google, token email và nhật ký
// quản trị trên user mẫu. Chạy lại được: xóa dữ liệu mẫu cũ (theo id, mã `MEMSEEDU*`) trước khi tạo.
import { createHash } from 'node:crypto'
import { and, eq, inArray, like, sql } from 'drizzle-orm'
import { createDb } from '../src/db/client'
import {
  adminAuditLogs,
  aiCache,
  aiGenerationLogs,
  cards,
  decks,
  emailTokens,
  learnerProfiles,
  libraryCards,
  libraryDecks,
  oauthAccounts,
  payments,
  placementResults,
  refreshTokens,
  reviewLogs,
  studyProgress,
  users,
} from '../src/db/schema'
import { hashPassword } from '../src/lib/password'
import { normalizeWord } from '../src/services/cards'
import {
  AGE_GROUPS,
  DAILY_MINUTES,
  DAILY_MINUTES_TO_NEW_LIMIT,
  INTERESTS,
  LEARNING_GOALS,
  LEVELS,
  PARTS_OF_SPEECH,
  type Level,
} from '../src/lib/schemas'
import { simulateHistory } from './lib/simulate-history'

try {
  process.loadEnvFile('.env')
} catch {
  // dùng DATABASE_URL từ môi trường
}

// Chỉ chạy trên DB local: chạy nhầm vào production sẽ tạo user / giao dịch giả, làm sai số liệu thật.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const dbHost = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname
  } catch {
    return ''
  }
})()
if (!LOCAL_HOSTS.has(dbHost)) {
  console.error(
    `db:seed:users chỉ chạy với DB local (localhost); DATABASE_URL đang trỏ tới "${dbHost || '(không đọc được)'}"`,
  )
  process.exit(1)
}

/** Tiền tố id của user mẫu: id = 5eed0000-0000-4000-8000-<số thứ tự 12 chữ số> */
const ID_PREFIX = '5eed0000-'
const seedId = (i: number) => `${ID_PREFIX}0000-4000-8000-${String(i + 1).padStart(12, '0')}`
const PASSWORD = 'demo1234'
const TXN_PREFIX = 'MEMSEEDU'
const PRICE = 99_000
const DAY_MS = 24 * 60 * 60 * 1000
/** Premium của user mẫu đang dùng gói kéo dài tới hết năm nay */
const PREMIUM_END = new Date(`${new Date().getFullYear()}-12-31T23:59:59+07:00`)

const countArg = process.argv.indexOf('--count')
const COUNT = countArg > 0 ? Number(process.argv[countArg + 1]) : 40
if (!Number.isInteger(COUNT) || COUNT < 1 || COUNT > 200) {
  console.error('--count phải là số nguyên 1–200')
  process.exit(1)
}

/** mulberry32: cùng seed thì cùng dữ liệu */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = random(2026)
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!
const pickSome = <T>(xs: readonly T[], min: number, max: number): T[] => {
  const n = min + Math.floor(rand() * (max - min + 1))
  return [...xs].sort(() => rand() - 0.5).slice(0, n)
}
const daysAgo = (d: number, base = Date.now()) => new Date(base - d * DAY_MS)

// Dữ liệu bổ sung (bộ tự tạo, AI, phiên, nhật ký) dùng bộ sinh riêng, để `rand` của danh sách user
// không đổi: chạy lại vẫn ra đúng các user mẫu cũ (id, email, tên, gói)
const xr = random(72026)
const xint = (min: number, max: number) => min + Math.floor(xr() * (max - min + 1))
const xpick = <T>(xs: readonly T[]): T => xs[Math.floor(xr() * xs.length)]!
const xsome = <T>(xs: readonly T[], n: number): T[] =>
  [...xs].sort(() => xr() - 0.5).slice(0, Math.min(n, xs.length))
const hex = (n: number) => Array.from({ length: n }, () => xint(0, 15).toString(16)).join('')
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const MIN = 60_000
const HOUR = 3_600_000
const at = (ms: number) => new Date(ms)

const AI_MODEL = 'gemini-3.5-flash-lite'
const AI_ERRORS = [
  'Gemini returned 503: {"error":{"code":503,"message":"The model is overloaded. Please try again later.","status":"UNAVAILABLE"}}',
  'Gemini request timed out',
  'Gemini output does not match the schema: Invalid input: expected string, received undefined',
  'Gemini returned 429: {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}',
]
/** Giờ học quen thuộc (giờ Việt Nam): sáng sớm, nghỉ trưa, buổi tối */
const STUDY_HOURS = [6, 6.5, 7, 12, 12.5, 19.5, 20, 21, 21.5, 22, 22.5, 23]
const VN_OFFSET = 7 * HOUR
const CUSTOM_TITLES: ReadonlyArray<readonly [string, string | null]> = [
  ['Từ mới trên lớp', 'Ghi lại từ cô giáo dạy'],
  ['Từ vựng công việc', 'Email và họp hằng ngày'],
  ['Từ trong phim Friends', null],
  ['Đọc báo tiếng Anh', 'Từ gặp khi đọc tin tức'],
  ['IELTS Writing Task 2', 'Từ nối và từ học thuật'],
  ['Du lịch Đà Nẵng', 'Chuẩn bị cho chuyến đi'],
  ['Podcast 6 Minute English', null],
  ['Từ khó tuần này', 'Hay quên, cần ôn nhiều'],
  ['Tiếng Anh chuyên ngành IT', null],
  ['Bài hát yêu thích', null],
]
const KIDS_TITLES: ReadonlyArray<readonly [string, string | null]> = [
  ['Từ mới của con', 'Bố mẹ thêm cùng con'],
  ['Con vật và đồ vật', null],
  ['Bài học ở trường', null],
]
const LOCK_REASONS = [
  'Spam nội dung bộ từ',
  'Dùng nhiều tài khoản để lấy dùng thử',
  'Chủ tài khoản báo nghi bị lộ mật khẩu',
]

const HO = [
  'Nguyễn',
  'Trần',
  'Lê',
  'Phạm',
  'Hoàng',
  'Huỳnh',
  'Phan',
  'Vũ',
  'Võ',
  'Đặng',
  'Bùi',
  'Đỗ',
  'Hồ',
  'Ngô',
  'Dương',
  'Lý',
]
const DEM = [
  'Văn',
  'Thị',
  'Minh',
  'Ngọc',
  'Thanh',
  'Quốc',
  'Gia',
  'Hoài',
  'Đức',
  'Thu',
  'Bảo',
  'Anh',
  'Hữu',
  'Khánh',
]
const TEN = [
  'An',
  'Bình',
  'Châu',
  'Dũng',
  'Giang',
  'Hà',
  'Hải',
  'Hân',
  'Hiếu',
  'Hoa',
  'Huy',
  'Khoa',
  'Lan',
  'Linh',
  'Long',
  'Mai',
  'My',
  'Nam',
  'Nhi',
  'Phúc',
  'Quân',
  'Quỳnh',
  'Sơn',
  'Tâm',
  'Thảo',
  'Thịnh',
  'Trang',
  'Trí',
  'Tú',
  'Uyên',
  'Vy',
  'Yến',
]

/** "Nguyễn Thị Hoa" → "hoa.nguyen" */
const slug = (name: string) => {
  const parts = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .split(' ')
  return `${parts.at(-1)}.${parts[0]}`
}

// Phân bố trình độ: nhiều A2–B1, ít C1–C2
const LEVEL_WEIGHTS: Array<[Level, number]> = [
  ['A1', 0.12],
  ['A2', 0.24],
  ['B1', 0.3],
  ['B2', 0.2],
  ['C1', 0.1],
  ['C2', 0.04],
]
const pickLevel = (): Level => {
  let r = rand()
  for (const [level, w] of LEVEL_WEIGHTS) if ((r -= w) < 0) return level
  return 'B1'
}

type Plan = 'premium' | 'expired' | 'trial' | 'free'
type Spec = {
  id: string
  email: string
  name: string
  createdAt: Date
  verified: boolean
  onboarding: 'completed' | 'skipped' | 'none'
  level: Level
  ageGroup: (typeof AGE_GROUPS)[number]
  dailyMinutes: (typeof DAILY_MINUTES)[number]
  plan: Plan
  /** Số ngày trước hôm nay của lần học gần nhất; null = chưa học */
  lastActiveDaysAgo: number | null
  locked: boolean
}

function makeSpecs(): Spec[] {
  const used = new Set<string>()
  const specs: Spec[] = []
  for (let i = 0; i < COUNT; i++) {
    const name = `${pick(HO)} ${pick(DEM)} ${pick(TEN)}`
    // Thêm 2 số cuối (năm sinh) cho giống email thật và khó trùng địa chỉ có sẵn
    const year = String((85 + Math.floor(rand() * 25)) % 100).padStart(2, '0')
    let local = `${slug(name)}${year}`
    if (used.has(local)) local = `${local}${i}`
    used.add(local)

    // Đăng ký rải trong 90 ngày, gần đây nhiều hơn
    const signupDaysAgo = Math.floor(90 * rand() ** 1.6)
    const verified = rand() > 0.1
    const onboarding = !verified ? 'none' : rand() < 0.12 ? 'skipped' : 'completed'
    const level = pickLevel()
    const ageGroup = rand() < 0.12 ? 'kids' : rand() < 0.25 ? 'teens' : 'adults'
    const r = rand()
    const plan: Plan = !verified
      ? 'free'
      : r < 0.3
        ? 'premium'
        : r < 0.4
          ? // Gói hết hạn cần mua từ hơn 30 ngày trước, người mới đăng ký thì vẫn đang Premium
            signupDaysAgo > 35
            ? 'expired'
            : 'premium'
          : r < 0.55
            ? 'trial'
            : 'free'
    // ~75% người đã xác thực có học; người bỏ cuộc dừng học từ vài ngày tới vài tuần trước
    const active = verified && onboarding !== 'none' && rand() < 0.8
    const lastActiveDaysAgo = !active
      ? null
      : Math.min(signupDaysAgo, rand() < 0.6 ? 0 : Math.floor(rand() * 21))
    specs.push({
      id: seedId(i),
      email: `${local}@gmail.com`,
      name,
      createdAt: new Date(daysAgo(signupDaysAgo).getTime() - Math.floor(rand() * 8 * 3600_000)),
      verified,
      onboarding,
      level,
      ageGroup,
      dailyMinutes: pick(DAILY_MINUTES),
      plan,
      lastActiveDaysAgo,
      locked: verified && i % 20 === 7,
    })
  }
  return specs
}

/**
 * Đầu buổi học gần nhất: `daysAgoN` ngày trước, vào giờ quen thuộc `hour` (giờ Việt Nam), sau
 * `earliest`. Null khi không kịp học (vừa đăng ký).
 */
function lastSession(daysAgoN: number, hour: number, earliest: number): Date | null {
  const now = Date.now()
  const midnight = Math.floor((now + VN_OFFSET) / DAY_MS) * DAY_MS - VN_OFFSET
  let t = midnight - daysAgoN * DAY_MS + hour * HOUR + xint(0, 25) * MIN
  // Một buổi kéo dài tối đa ~2 giờ, không được vượt quá hiện tại
  while (t + 2 * HOUR > now) t -= DAY_MS
  if (t < earliest) t = earliest
  return t + 2 * HOUR > now ? null : at(t)
}

const { db, client } = createDb(process.env.DATABASE_URL!)

try {
  // Dọn dữ liệu của lần chạy trước. payments có user_id ON DELETE SET NULL và nhật ký quản trị chỉ
  // lưu id đối tượng dạng text nên xóa riêng; các bảng khác xóa dây chuyền theo user.
  await db.delete(payments).where(like(payments.txnRef, `${TXN_PREFIX}%`))
  // Kết quả AI chỉ user mẫu dùng (nhận ra qua log AI của họ, nên phải xóa trước user)
  await db.execute(sql`
    delete from ai_cache c
    where exists (select 1 from ai_generation_logs l
        where l.input_hash = c.input_hash and l.user_id::text like ${ID_PREFIX + '%'})
      and not exists (select 1 from ai_generation_logs l
        where l.input_hash = c.input_hash and l.user_id::text not like ${ID_PREFIX + '%'})
  `)
  await db
    .delete(adminAuditLogs)
    .where(
      and(eq(adminAuditLogs.targetType, 'user'), like(adminAuditLogs.targetId, `${ID_PREFIX}%`)),
    )
  const removed = await db
    .delete(users)
    .where(sql`${users.id}::text like ${ID_PREFIX + '%'}`)
    .returning({ id: users.id })
  if (removed.length) console.log(`Đã xóa ${removed.length} user mẫu cũ`)

  const library = await db
    .select({
      id: libraryDecks.id,
      title: libraryDecks.title,
      description: libraryDecks.description,
      level: libraryDecks.level,
      ageGroups: libraryDecks.ageGroups,
    })
    .from(libraryDecks)
    .where(inArray(libraryDecks.isPublished, [true]))
  if (library.length === 0) throw new Error('Thư viện trống: chạy `npm run db:seed` trước')
  const libCards = await db
    .select()
    .from(libraryCards)
    .where(
      inArray(
        libraryCards.libraryDeckId,
        library.map((d) => d.id),
      ),
    )
    .orderBy(libraryCards.libraryDeckId, libraryCards.position)
  const cardsOf = new Map<string, typeof libCards>()
  for (const c of libCards)
    cardsOf.set(c.libraryDeckId, [...(cardsOf.get(c.libraryDeckId) ?? []), c])
  // Nhật ký quản trị ghi tên một trong các admin hiện có (không có admin thì bỏ qua)
  const admins = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin'))

  const passwordHash = await hashPassword(PASSWORD)
  const specs = makeSpecs()

  // Phần bổ sung chọn trước cho từng user (bằng `xr`)
  const extras = specs.map((s) => ({
    google: s.verified && xr() < 0.2,
    hour: xpick(STUDY_HOURS),
  }))
  const pickIdx = (n: number, f: (s: Spec, i: number) => boolean, not: Set<number>[] = []) =>
    new Set(
      xsome(
        specs.map((s, i) => (f(s, i) && !not.some((x) => x.has(i)) ? i : -1)).filter((i) => i >= 0),
        n,
      ),
    )
  const active = (s: Spec) => s.lastActiveDaysAgo !== null && !s.locked
  const unlockSet = pickIdx(2, active)
  const logoutSet = pickIdx(1, active, [unlockSet])
  const premiumGrantSet = pickIdx(2, (s) => s.plan === 'premium' && !s.locked)
  const trialGrantSet = pickIdx(2, (s) => s.plan === 'trial')
  const verifySet = pickIdx(
    2,
    (s, i) => s.verified && !s.locked && !extras[i]!.google && ['free', 'trial'].includes(s.plan),
  )
  const resetSet = pickIdx(4, (s, i) => s.verified && !extras[i]!.google)

  // Kết quả AI (ai_cache) của các lượt điền / tạo bộ từ thành công; không ghi đè kết quả thật đã có
  const aiResults = new Map<string, typeof aiCache.$inferInsert>()
  const keepResult = (row: typeof aiCache.$inferInsert) => {
    const old = aiResults.get(row.inputHash)
    if (!old || row.createdAt! < old.createdAt!) aiResults.set(row.inputHash, row)
  }
  type LibCard = (typeof libCards)[number]
  /** Thẻ đủ trường như AI trả về (aiCardSchema trong src/services/ai.ts); thiếu trường thì null */
  const aiCard = (w: LibCard) =>
    w.ipa && w.example && (PARTS_OF_SPEECH as readonly string[]).includes(w.partOfSpeech ?? '')
      ? {
          word: w.word,
          meaning: w.meaning,
          ipa: w.ipa,
          partOfSpeech: w.partOfSpeech,
          example: w.example,
        }
      : null
  const total = { reviews: 0, payments: 0, customDecks: 0, ai: 0, sessions: 0, audits: 0 }
  let txn = 0

  for (const [i, spec] of specs.entries()) {
    const ex = extras[i]!
    const now = Date.now()
    const premiumPaidDaysAgo =
      spec.plan === 'premium'
        ? Math.floor(rand() * 28)
        : spec.plan === 'expired'
          ? 32 + Math.floor(rand() * Math.max(1, (now - spec.createdAt.getTime()) / DAY_MS - 33))
          : null
    const signupDays = (now - spec.createdAt.getTime()) / DAY_MS
    const paidAt =
      premiumPaidDaysAgo === null ? null : daysAgo(Math.min(premiumPaidDaysAgo, signupDays - 0.1))

    // Lúc đăng nhập được: Google thì ngay, email thì 5 phút sau, admin xác thực tay thì vài giờ sau
    const created = spec.createdAt.getTime()
    const verifiedAt = !spec.verified
      ? null
      : ex.google
        ? spec.createdAt
        : verifySet.has(i)
          ? at(Math.max(created + 5 * MIN, Math.min(created + xint(3, 30) * HOUR, now - HOUR)))
          : at(created + 5 * MIN)
    const ready = (verifiedAt ?? spec.createdAt).getTime()
    const session =
      spec.lastActiveDaysAgo === null
        ? null
        : lastSession(spec.lastActiveDaysAgo, ex.hour, ready + 45 * MIN)

    const abGroup = rand() < 0.5 ? ('sm2' as const) : ('adaptive' as const)
    let trialUsedSeconds = spec.plan === 'trial' ? Math.floor(rand() * 500) : 600
    const lockedRand = spec.locked ? daysAgo(Math.floor(rand() * 5)).getTime() : null
    // Bị khóa sau buổi học cuối
    const lockedAt =
      lockedRand === null
        ? null
        : at(
            Math.min(
              now - 10 * MIN,
              session ? session.getTime() + xint(2, 20) * HOUR : Math.max(lockedRand, ready + HOUR),
            ),
          )
    // Admin đặt lại dùng thử còn 15 phút, sau đó người học dùng thêm một ít
    const trialGrantAt = trialGrantSet.has(i)
      ? at(Math.max(ready + 30 * MIN, Math.min(ready + xint(1, 3) * DAY_MS, now - 2 * HOUR)))
      : null
    const trialSecondsLeftBefore = 600 - trialUsedSeconds
    if (trialGrantAt) trialUsedSeconds = 600 - 15 * 60 + xint(0, 240)

    const [user] = await db
      .insert(users)
      .values({
        id: spec.id,
        email: spec.email,
        // Một số tài khoản Google chưa đặt mật khẩu
        passwordHash: ex.google && xr() < 0.6 ? null : passwordHash,
        name: spec.name,
        level: spec.onboarding === 'completed' ? spec.level : null,
        dailyNewLimit: DAILY_MINUTES_TO_NEW_LIMIT[spec.dailyMinutes],
        abGroup,
        emailVerifiedAt: verifiedAt,
        // Gói đang dùng kéo dài tới hết 31/12 (giờ Việt Nam); gói đã hết hạn giữ đúng 30 ngày
        premiumUntil: !paidAt
          ? null
          : spec.plan === 'premium'
            ? new Date(Math.max(paidAt.getTime() + 30 * DAY_MS, PREMIUM_END.getTime()))
            : new Date(paidAt.getTime() + 30 * DAY_MS),
        // Hết 10 phút dùng thử, trừ người đang dùng thử
        trialUsedSeconds,
        trialBeatAt: spec.plan === 'trial' && session ? at(session.getTime() + 15 * MIN) : null,
        lockedAt,
        lockedReason: spec.locked ? xpick(LOCK_REASONS) : null,
        createdAt: spec.createdAt,
        updatedAt: spec.createdAt,
      })
      .returning({ id: users.id, timezone: users.timezone, lockedReason: users.lockedReason })
    const userId = user!.id

    if (ex.google) {
      await db.insert(oauthAccounts).values({
        userId,
        provider: 'google',
        providerUserId: `1${Array.from({ length: 20 }, () => xint(0, 9)).join('')}`,
        email: spec.email,
        createdAt: spec.createdAt,
      })
    }

    // Khảo sát ban đầu + bài kiểm tra trình độ (ngay sau lần đăng nhập đầu)
    const onboardAt = at(ready + 10 * MIN)
    if (spec.onboarding === 'skipped') {
      await db.insert(learnerProfiles).values({
        userId,
        skippedAt: onboardAt,
        createdAt: onboardAt,
        updatedAt: onboardAt,
      })
    } else if (spec.onboarding === 'completed') {
      await db.insert(learnerProfiles).values({
        userId,
        level: spec.level,
        targetLevel: LEVELS[Math.min(LEVELS.indexOf(spec.level) + 1, LEVELS.length - 1)],
        goals: pickSome(LEARNING_GOALS, 1, 3),
        interests: pickSome(INTERESTS, 2, 4),
        ageGroup: spec.ageGroup,
        dailyMinutes: spec.dailyMinutes,
        completedAt: onboardAt,
        createdAt: onboardAt,
        updatedAt: onboardAt,
      })
      if (rand() < 0.6) {
        const passIdx = LEVELS.indexOf(spec.level)
        const byLevel = Object.fromEntries(
          LEVELS.map((l, i) => {
            const correct = i <= passIdx ? 3 + Math.floor(rand() * 3) : Math.floor(rand() * 3)
            return [l, { correct, total: 5 }]
          }),
        )
        const correct = Object.values(byLevel).reduce((a, v) => a + v.correct, 0)
        await db.insert(placementResults).values({
          userId,
          level: spec.level,
          correct,
          total: 30,
          byLevel,
          createdAt: at(onboardAt.getTime() - 4 * MIN),
        })
      }
    }

    // Giao dịch VNPay: lần mua thành công, đôi khi kèm một lần thất bại / bỏ dở trước đó
    const pays: Array<typeof payments.$inferInsert> = []
    const pay = (when: Date, status: 'paid' | 'failed' | 'pending') => {
      const t = at(Math.max(when.getTime(), ready + 20 * MIN))
      pays.push({
        userId,
        txnRef: `${TXN_PREFIX}${String(++txn).padStart(4, '0')}`,
        amount: PRICE,
        days: 30,
        status,
        responseCode: status === 'paid' ? '00' : status === 'failed' ? '24' : null,
        transactionNo: status === 'paid' ? String(14_000_000 + txn) : null,
        bankCode: status === 'pending' ? null : pick(['NCB', 'VCB', 'TCB', 'MBBANK']),
        createdAt: t,
        paidAt: status === 'paid' ? t : null,
      })
    }
    if (paidAt) {
      if (rand() < 0.25) pay(new Date(paidAt.getTime() - 20 * 60_000), 'failed')
      pay(paidAt, 'paid')
      // Một số người đã gia hạn lần trước đó
      if (spec.plan === 'premium' && signupDays > 40 && rand() < 0.4)
        pay(daysAgo(30 + premiumPaidDaysAgo!), 'paid')
    } else if (spec.verified && rand() < 0.12) {
      pay(
        daysAgo(Math.floor(rand() * Math.max(1, signupDays))),
        rand() < 0.5 ? 'pending' : 'failed',
      )
    }
    if (pays.length) await db.insert(payments).values(pays)
    total.payments += pays.length

    // Được dùng tính năng Premium (AI, trắc nghiệm) lúc nào: ngày đầu (10 phút dùng thử) và lúc có gói
    const firstPaid = Math.min(
      ...pays.filter((p) => p.status === 'paid').map((p) => p.paidAt!.getTime()),
    )
    const premiumWindow: [number, number] =
      spec.plan === 'premium'
        ? [firstPaid, now]
        : spec.plan === 'expired'
          ? [firstPaid, paidAt!.getTime() + 30 * DAY_MS]
          : spec.plan === 'trial'
            ? [ready, now]
            : [0, -1]
    const hasPremium = (t: number) =>
      t <= ready + DAY_MS || (t >= premiumWindow[0] && t <= premiumWindow[1])

    // --- Token email: xác thực đăng ký (dùng một lần), gửi lại, đặt lại mật khẩu ---
    const mail: Array<typeof emailTokens.$inferInsert> = []
    const mailToken = (
      purpose: 'verify_email' | 'reset_password',
      t: number,
      usedAt: number | null,
    ) =>
      mail.push({
        userId,
        purpose,
        tokenHash: hex(64),
        createdAt: at(t),
        expiresAt: at(t + (purpose === 'verify_email' ? DAY_MS : HOUR)),
        usedAt: usedAt === null ? null : at(usedAt),
      })
    if (!ex.google) {
      mailToken('verify_email', created, verifiedAt && !verifySet.has(i) ? ready : null)
      // Không nhận được email nên bấm gửi lại (rồi admin xác thực tay, hoặc vẫn bỏ dở)
      if (verifySet.has(i) || (!spec.verified && xr() < 0.5)) {
        const again = created + xint(20, 90) * MIN
        if (again < (verifySet.has(i) ? ready : now)) mailToken('verify_email', again, null)
      }
      if (resetSet.has(i)) {
        const t = ready + xr() * Math.max(0, (session?.getTime() ?? now) - ready - HOUR)
        mailToken('reset_password', t, t + xint(2, 15) * MIN)
      }
    }
    if (mail.length) await db.insert(emailTokens).values(mail)

    // --- Phiên đăng nhập (refresh token): 1–2 thiết bị, token cũ đã được thay khi refresh ---
    const tokens: Array<typeof refreshTokens.$inferInsert> = []
    if (verifiedAt) {
      const lastSeen = session ? session.getTime() + xint(10, 40) * MIN : ready + 12 * MIN
      const devices = session && xr() < 0.35 ? 2 : 1
      for (let d = 0; d < devices; d++) {
        const seen =
          d === 0 ? lastSeen : Math.max(ready + 12 * MIN, lastSeen - xint(1, 12) * DAY_MS)
        const prev = seen - xint(1, 6) * DAY_MS
        if (prev > ready) {
          tokens.push({
            userId,
            tokenHash: hex(64),
            createdAt: at(prev),
            expiresAt: at(prev + 30 * DAY_MS),
            rotatedAt: at(seen),
            revokedAt: at(seen),
          })
        }
        tokens.push({
          userId,
          tokenHash: hex(64),
          createdAt: at(seen),
          expiresAt: at(seen + 30 * DAY_MS),
        })
      }
    }
    /** Khóa / đăng xuất mọi thiết bị: thu hồi mọi phiên tạo trước `t` */
    const revokeBefore = (t: number) => {
      for (const tk of tokens) {
        if (tk.createdAt!.getTime() < t && (!tk.revokedAt || tk.revokedAt.getTime() > t)) {
          tk.revokedAt = at(t)
          tk.rotatedAt = null
        }
      }
    }

    // --- Nhật ký quản trị trên user này ---
    const audits: Array<typeof adminAuditLogs.$inferInsert> = []
    const audit = (t: number, action: string, data: Record<string, unknown> = {}) => {
      if (admins.length === 0) return
      audits.push({
        adminId: xpick(admins).id,
        action,
        targetType: 'user',
        targetId: userId,
        data,
        createdAt: at(t),
      })
    }
    if (lockedAt) {
      revokeBefore(lockedAt.getTime())
      audit(lockedAt.getTime(), 'user.lock', { reason: user!.lockedReason })
    }
    if (unlockSet.has(i) && session) {
      const span = session.getTime() - ready - 2 * DAY_MS
      if (span > 0) {
        const lockAt = ready + DAY_MS + xr() * span
        const reason = xpick(LOCK_REASONS)
        revokeBefore(lockAt)
        audit(lockAt, 'user.lock', { reason })
        audit(lockAt + xint(2, 20) * HOUR, 'user.unlock', { previousReason: reason })
      }
    }
    if (logoutSet.has(i) && session) {
      const t = Math.max(ready + HOUR, session.getTime() - xint(1, 4) * DAY_MS)
      revokeBefore(t)
      audit(t, 'user.logout_all')
    }
    if (premiumGrantSet.has(i) && paidAt) {
      audit(
        Math.min(now - HOUR, Math.max(paidAt.getTime() + HOUR, now - xint(1, 15) * DAY_MS)),
        'user.premium.grant',
        {
          days: 30,
          reason: xpick([
            'Bù giao dịch VNPay bị trừ tiền nhưng chưa cộng Premium',
            'Quà tặng học viên học đều 30 ngày',
          ]),
          before: at(PREMIUM_END.getTime() - 30 * DAY_MS).toISOString(),
          after: PREMIUM_END.toISOString(),
        },
      )
    }
    if (trialGrantAt) {
      audit(trialGrantAt.getTime(), 'user.trial.grant', {
        minutes: 15,
        reason: 'Học viên muốn dùng thử thêm trước khi mua',
        beforeSecondsLeft: trialSecondsLeftBefore,
      })
    }
    if (verifySet.has(i) && verifiedAt) audit(ready, 'user.verify_email')
    if (tokens.length) await db.insert(refreshTokens).values(tokens)
    if (audits.length) await db.insert(adminAuditLogs).values(audits)
    total.sessions += tokens.length
    total.audits += audits.length

    // --- Học: bộ từ thư viện + bộ tự tạo, lịch sử ôn mô phỏng bằng SM-2 vào giờ quen thuộc ---
    if (!session) continue
    const near = library.filter(
      (d) =>
        Math.abs(LEVELS.indexOf(d.level as Level) - LEVELS.indexOf(spec.level)) <= 1 &&
        d.ageGroups.includes(spec.ageGroup),
    )
    const chosen = pickSome(near.length ? near : library, 1, spec.plan === 'free' ? 2 : 3)
    const cardIds: string[] = []
    const used = new Set<string>()
    for (const [k, lib] of chosen.entries()) {
      const words = cardsOf.get(lib.id) ?? []
      const addedAt = new Date(ready + (15 + k * 4) * MIN)
      const [deck] = await db
        .insert(decks)
        .values({
          userId,
          title: lib.title,
          description: lib.description,
          cardCount: words.length,
          sourceLibraryDeckId: lib.id,
          createdAt: addedAt,
          updatedAt: addedAt,
        })
        .returning({ id: decks.id })
      if (!words.length) continue
      const createdCards = await db
        .insert(cards)
        .values(
          words.map((w, i) => ({
            deckId: deck!.id,
            word: w.word,
            wordNormalized: normalizeWord(w.word),
            meaning: w.meaning,
            ipa: w.ipa,
            partOfSpeech: w.partOfSpeech,
            example: w.example,
            createdAt: new Date(addedAt.getTime() + i),
            updatedAt: addedAt,
          })),
        )
        .returning({ id: cards.id })
      cardIds.push(...createdCards.map((c) => c.id))
      for (const w of words) used.add(normalizeWord(w.word))
    }

    // Bộ tự tạo: từ gặp khi học / làm việc (lấy từ kho từ gần trình độ, không trùng bộ đã có)
    const customCount =
      spec.plan === 'free' ? (chosen.length < 3 && xr() < 0.4 ? 1 : 0) : xr() < 0.8 ? xint(1, 3) : 0
    const pool = (near.length ? near : library)
      .flatMap((d) => cardsOf.get(d.id) ?? [])
      .filter((c) => !used.has(normalizeWord(c.word)))
    const titles = spec.ageGroup === 'kids' ? KIDS_TITLES : CUSTOM_TITLES
    const custom = xsome(titles, customCount).map(([title, description]) => {
      const words = xsome(pool, xint(8, 24)).filter((w) => !used.has(normalizeWord(w.word)))
      for (const w of words) used.add(normalizeWord(w.word))
      return { title, description, words, ids: words.map(() => crypto.randomUUID()) }
    })

    const simSeed = Math.floor(rand() * 1e9)
    const last = session.getTime()
    const history = simulateHistory([...cardIds, ...custom.flatMap((c) => c.ids)], {
      // simulateHistory học từ `days` ngày trước tới hôm trước `now`, nên buổi cuối là `session`
      now: at(last + DAY_MS),
      days: Math.min(60, 1 + Math.floor((last - ready - 45 * MIN) / DAY_MS)),
      newPerDay: Math.max(2, Math.round(DAILY_MINUTES_TO_NEW_LIMIT[spec.dailyMinutes] / 3)),
      timezone: user!.timezone,
      seed: simSeed,
    })
    const firstReview = new Map<string, number>()
    for (const log of history.logs)
      if (!firstReview.has(log.cardId)) firstReview.set(log.cardId, log.reviewedAt.getTime())

    const ai: Array<typeof aiGenerationLogs.$inferInsert> = []
    const aiLog = (
      t: number,
      task: 'autofill' | 'text_to_deck' | 'difficulty',
      inputHash: string,
      values: Partial<typeof aiGenerationLogs.$inferInsert>,
    ) =>
      ai.push({
        userId,
        task,
        inputHash,
        status: 'success',
        model: AI_MODEL,
        createdAt: at(t),
        ...values,
      })

    for (const [k, cd] of custom.entries()) {
      const n = cd.words.length
      if (!n) continue
      const first = Math.min(...cd.ids.map((id) => firstReview.get(id) ?? Infinity))
      // Người có gói tạo bộ trong lúc còn quyền Premium (để dùng AI); còn lại rải trong thời gian học
      const lo = Math.max(ready + 40 * MIN, premiumWindow[0])
      const hi = Math.min(last, premiumWindow[1])
      const planned =
        spec.plan !== 'free' && hi > lo
          ? lo + xr() * (hi - lo)
          : ready + 40 * MIN + xr() * (last - ready) * 0.7 + k * DAY_MS
      const start = Math.max(ready + 30 * MIN, Math.min(planned, first - 15 * MIN))
      const method: 'text_to_deck' | 'autofill' | 'manual' | 'csv' = hasPremium(start)
        ? xpick(['text_to_deck', 'text_to_deck', 'autofill', 'autofill', 'manual', 'csv'] as const)
        : xpick(['manual', 'manual', 'csv'] as const)
      // Gõ tay / điền bằng AI thì từng thẻ cách nhau ~1 phút; dán văn bản / nhập CSV thì tạo cùng lúc
      const room = Number.isFinite(first) ? (first - start - MIN) / (n + 1) : Infinity
      const gap =
        method === 'manual' || method === 'autofill'
          ? Math.max(1000, Math.min(xint(35, 90) * 1000, room))
          : 0
      const cardAt = (j: number) => start + (gap ? (j + 1) * gap : j)

      if (method === 'text_to_deck') {
        const hash = sha256(`text_to_deck\n${AI_MODEL}\n${spec.level}\n${userId}:${k}`)
        if (xr() < 0.12)
          aiLog(start - 70_000, 'text_to_deck', hash, {
            status: 'error',
            latencyMs: xint(8000, 30000),
            error: xpick(AI_ERRORS),
          })
        aiLog(start - 25_000, 'text_to_deck', hash, {
          tokensIn: xint(350, 1600),
          tokensOut: n * xint(55, 80) + xint(80, 200),
          latencyMs: xint(3500, 11000),
        })
      }
      const rows = cd.words.map((w, j) => {
        const wn = normalizeWord(w.word)
        const withAi = method === 'text_to_deck' || (method === 'autofill' && xr() < 0.85)
        if (method === 'autofill' && withAi) {
          const t = cardAt(j) - xint(4, 20) * 1000
          // Cùng khóa cache với autofillCard() (deck tiếng Anh, giọng Mỹ)
          const hash = sha256(`autofill\n${AI_MODEL}\nen\n${wn}`)
          const response = aiCard(w)
          // Từ đã có người khác điền bằng AI thì lấy từ cache
          if (aiResults.has(hash) || (response && xr() < 0.12)) {
            aiLog(t, 'autofill', hash, { status: 'cached' })
            if (response)
              keepResult({
                inputHash: hash,
                task: 'autofill',
                response,
                createdAt: at(t - 3 * DAY_MS),
              })
          } else {
            if (xr() < 0.04)
              aiLog(t - 15_000, 'autofill', hash, {
                status: 'error',
                latencyMs: xint(2000, 30000),
                error: xpick(AI_ERRORS),
              })
            aiLog(t, 'autofill', hash, {
              tokensIn: xint(160, 260),
              tokensOut: xint(140, 330),
              latencyMs: xint(900, 2800),
            })
            if (response)
              keepResult({ inputHash: hash, task: 'autofill', response, createdAt: at(t) })
          }
        }
        const full = withAi || method === 'csv'
        return {
          id: cd.ids[j]!,
          word: w.word,
          wordNormalized: wn,
          meaning: w.meaning,
          ipa: withAi || (method === 'csv' && xr() < 0.5) ? w.ipa : null,
          partOfSpeech: full || xr() < 0.5 ? w.partOfSpeech : null,
          example: withAi || xr() < (full ? 0.7 : 0.3) ? w.example : null,
          createdAt: at(cardAt(j)),
          updatedAt: at(cardAt(j)),
        }
      })
      if (method === 'text_to_deck') {
        keepResult({
          inputHash: sha256(`text_to_deck\n${AI_MODEL}\n${spec.level}\n${userId}:${k}`),
          task: 'text_to_deck',
          response: { title: cd.title, cards: cd.words.map(aiCard).filter((c) => c !== null) },
          createdAt: at(start - 25_000),
        })
      }
      const end = cardAt(n - 1)
      const [deck] = await db
        .insert(decks)
        .values({
          userId,
          title: cd.title,
          description: cd.description,
          cardCount: n,
          createdAt: at(start),
          updatedAt: at(end),
        })
        .returning({ id: decks.id })
      await db.insert(cards).values(rows.map((r) => ({ ...r, deckId: deck!.id })))
      // AI chấm độ khó chạy nền sau khi tạo thẻ (một lượt cho cả bộ)
      const dHash = sha256(
        `difficulty\n${AI_MODEL}\n${rows.map((r) => r.wordNormalized).join('\n')}`,
      )
      aiLog(
        end + xint(2, 6) * 1000,
        'difficulty',
        dHash,
        xr() < 0.05
          ? { status: 'error', error: 'Gemini request timed out' }
          : {
              tokensIn: 120 + 9 * n,
              tokensOut: 18 * n + xint(0, 40),
              latencyMs: xint(1500, 5000),
            },
      )
      total.customDecks++
    }
    if (ai.length) await db.insert(aiGenerationLogs).values(ai)
    total.ai += ai.length

    // Trắc nghiệm là tính năng Premium: chỉ có khi đang có quyền
    const lr = random(simSeed + 1)
    const logs = history.logs.map((log) => ({
      ...log,
      clientReviewId: crypto.randomUUID(),
      userId,
      algorithm: 'sm2' as const,
      source:
        hasPremium(log.reviewedAt.getTime()) && lr() < 0.15
          ? ('quiz' as const)
          : ('flashcard' as const),
    }))
    for (let i = 0; i < logs.length; i += 1000)
      await db.insert(reviewLogs).values(logs.slice(i, i + 1000))
    if (history.progress.length) {
      await db
        .insert(studyProgress)
        .values(history.progress.map(({ cardId, ...state }) => ({ ...state, cardId, userId })))
    }
    total.reviews += logs.length
  }

  const results = [...aiResults.values()]
  for (let i = 0; i < results.length; i += 500)
    await db
      .insert(aiCache)
      .values(results.slice(i, i + 500))
      .onConflictDoNothing()

  const by = (p: Plan) => specs.filter((s) => s.plan === p).length
  console.log(
    `Đã tạo ${specs.length} user mẫu @gmail.com, id ${ID_PREFIX}… (mật khẩu ${PASSWORD}): ` +
      `${by('premium')} Premium, ${by('expired')} hết hạn, ${by('trial')} đang dùng thử, ${by('free')} miễn phí; ` +
      `${specs.filter((s) => !s.verified).length} chưa xác thực, ${specs.filter((s) => s.locked).length} bị khóa, ` +
      `${extras.filter((e) => e.google).length} đăng ký bằng Google. ${total.customDecks} bộ tự tạo, ` +
      `${total.reviews} lượt ôn, ${total.ai} log AI, ${results.length} kết quả AI, ${total.sessions} phiên đăng nhập, ` +
      `${total.audits} nhật ký quản trị, ${total.payments} giao dịch ${TXN_PREFIX}*`,
  )
} finally {
  await client.end()
}
