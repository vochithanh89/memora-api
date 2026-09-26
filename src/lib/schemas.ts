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
