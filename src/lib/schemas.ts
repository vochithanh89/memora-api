import { z } from 'zod'

// Schema dùng chung giữa các route. Frontend có bản tương ứng với thông báo tiếng Việt.

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email('Invalid email').max(254))

// PBKDF2 không giới hạn độ dài như bcrypt; chặn trên để tránh tốn CPU với input quá dài.
export const passwordSchema = z.string().min(8, 'At least 8 characters').max(128)

export const nameSchema = z.string().trim().min(1, 'Required').max(100)

export const timezoneSchema = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}, 'Invalid timezone')

export const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const
export const levelSchema = z.enum(LEVELS)
export type Level = (typeof LEVELS)[number]

// --- Khảo sát ban đầu (learner profile) ---
// Mã ổn định, lưu vào DB và dùng làm feature sau này: chỉ thêm, không đổi tên. Nhãn tiếng Việt
// nằm ở frontend (src/lib/onboarding.ts).

/** Mục đích học */
export const LEARNING_GOALS = [
  'communication',
  'work',
  'exam',
  'study',
  'travel',
  'entertainment',
] as const
export type LearningGoal = (typeof LEARNING_GOALS)[number]

/** Chủ đề quan tâm; bộ từ thư viện cũng gắn các mã này (`library_decks.interests`) */
export const INTERESTS = [
  'daily_life',
  'relationships',
  'food',
  'travel',
  'nature',
  'health',
  'work_business',
  'science_tech',
  'education',
  'culture_entertainment',
  'society_environment',
  'idioms',
] as const
export type Interest = (typeof INTERESTS)[number]

/** Nhóm tuổi (F15): trẻ em 6–11, thiếu niên 12–17, người lớn 18+. Bộ thư viện gắn một hoặc nhiều nhóm. */
export const AGE_GROUPS = ['kids', 'teens', 'adults'] as const
export type AgeGroup = (typeof AGE_GROUPS)[number]

/** Số phút học mỗi ngày → số từ mới mỗi ngày (`users.daily_new_limit`) */
export const DAILY_MINUTES_TO_NEW_LIMIT = { 5: 5, 10: 10, 20: 20, 30: 30 } as const
export const DAILY_MINUTES = [5, 10, 20, 30] as const

/** Chuỗi tùy chọn: trim, rỗng → null. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => v || null)

// --- Deck ---

export const deckTitleSchema = z.string().trim().min(1, 'Required').max(120)
export const deckDescriptionSchema = optionalText(500)
/** Mã ngôn ngữ BCP 47 của từ vựng trong deck (dùng chọn giọng phát âm), vd `en`, `en-GB`. */
export const deckLanguageSchema = z
  .string()
  .trim()
  .regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/, 'Invalid language code')

// --- Card ---

export const cardInputSchema = z.object({
  word: z.string().trim().min(1, 'Required').max(100),
  meaning: z.string().trim().min(1, 'Required').max(500),
  ipa: optionalText(100),
  partOfSpeech: optionalText(40),
  example: optionalText(500),
})
export type CardInput = z.infer<typeof cardInputSchema>

/** Loại từ dùng chung với frontend (`src/lib/part-of-speech.ts`); AI chỉ được trả các giá trị này. */
export const PARTS_OF_SPEECH = [
  'noun',
  'verb',
  'adjective',
  'adverb',
  'pronoun',
  'preposition',
  'conjunction',
  'determiner',
  'interjection',
  'number',
  'phrasal verb',
  'idiom',
  'phrase',
] as const
