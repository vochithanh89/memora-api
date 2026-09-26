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
