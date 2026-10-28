import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../db/client'
import { appSettings } from '../db/schema'
import { audit } from './admin/audit'

// Cấu hình chỉnh được lúc chạy từ trang quản trị (F18). Mỗi khóa là một dòng `app_settings`;
// khóa chưa có dòng (hoặc giá trị không hợp lệ) thì dùng mặc định bên dưới. Đọc trong JS qua
// `getSettings()` (cache ngắn trong isolate); trong SQL dùng các biểu thức `*Sql` để đọc thẳng
// từ bảng (vd thời gian dùng thử trong `publicUserColumns`).

export const announcementSchema = z.object({
  active: z.boolean(),
  message: z.string().trim().max(300),
  tone: z.enum(['info', 'warning']),
})

export const settingsSchema = z.object({
  /** Giá một lần mua Premium (VND) */
  premiumPriceVnd: z.number().int().min(1_000).max(10_000_000),
  /** Số ngày Premium mỗi lần mua */
  premiumDays: z.number().int().min(1).max(365),
  /** Thời gian dùng thử Premium của mỗi tài khoản (phút sử dụng) */
  trialMinutes: z.number().int().min(0).max(1440),
  /** Số bộ từ tối đa của gói miễn phí */
  freeDeckLimit: z.number().int().min(0).max(1000),
  /** Số lượt gọi AI thành công mỗi ngày / người */
  aiDailyLimit: z.number().int().min(0).max(10_000),
  /** Tắt thì mọi tính năng AI trả 503 `ai_unavailable` (kể cả chấm độ khó chạy nền) */
  aiEnabled: z.boolean(),
  /** Đơn giá token Gemini (USD / 1 triệu token) để ước tính chi phí; 0 = chưa đặt */
  aiInputPricePerMillion: z.number().min(0).max(1000),
  aiOutputPricePerMillion: z.number().min(0).max(1000),
  /** Banner thông báo cho mọi người dùng */
  announcement: announcementSchema,
})

export type Settings = z.infer<typeof settingsSchema>
export type SettingKey = keyof Settings

export const DEFAULT_SETTINGS: Settings = {
  premiumPriceVnd: 99_000,
  premiumDays: 30,
  trialMinutes: 10,
  freeDeckLimit: 3,
  aiDailyLimit: 50,
  aiEnabled: true,
  aiInputPricePerMillion: 0,
  aiOutputPricePerMillion: 0,
  announcement: { active: false, message: '', tone: 'info' },
}

const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as SettingKey[]

/** Thời gian cache trong isolate. Thay đổi từ trang quản trị xóa cache ngay trong isolate đó. */
const CACHE_MS = 30_000
let cache: { value: Settings; at: number } | null = null

/** Gộp các dòng trong DB với mặc định; giá trị hỏng của một khóa không làm hỏng khóa khác */
export function resolveSettings(rows: { key: string; value: unknown }[]): Settings {
  const result = structuredClone(DEFAULT_SETTINGS) as Record<SettingKey, unknown>
  for (const { key, value } of rows) {
    if (!SETTING_KEYS.includes(key as SettingKey)) continue
    const parsed = settingsSchema.shape[key as SettingKey].safeParse(value)
    if (parsed.success) result[key as SettingKey] = parsed.data
  }
  return result as Settings
}

export async function getSettings(db: Db): Promise<Settings> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value
  const rows = await db.select({ key: appSettings.key, value: appSettings.value }).from(appSettings)
  cache = { value: resolveSettings(rows), at: Date.now() }
  return cache.value
}

/** Phần frontend cần (trang giá, banner, giới hạn hiển thị). Không có đơn giá token. */
export async function getPublicSettings(db: Db) {
  const s = await getSettings(db)
  return {
    premiumPriceVnd: s.premiumPriceVnd,
    premiumDays: s.premiumDays,
    trialMinutes: s.trialMinutes,
    freeDeckLimit: s.freeDeckLimit,
    aiDailyLimit: s.aiDailyLimit,
    aiEnabled: s.aiEnabled,
    announcement: s.announcement.active && s.announcement.message ? s.announcement : null,
  }
}

export const settingsPatchSchema = settingsSchema
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'Nothing to update')

/** Lưu các khóa thay đổi (upsert), ghi nhật ký quản trị với giá trị trước / sau */
export async function updateSettings(db: Db, adminId: string, patch: Partial<Settings>) {
  cache = null
  const before = await getSettings(db)
  const changed = (Object.keys(patch) as SettingKey[]).filter(
    (key) => JSON.stringify(patch[key]) !== JSON.stringify(before[key]),
  )
  if (changed.length > 0) {
    await db.transaction(async (tx) => {
      for (const key of changed) {
        await tx
          .insert(appSettings)
          .values({ key, value: patch[key], updatedBy: adminId })
          .onConflictDoUpdate({
            target: appSettings.key,
            set: { value: patch[key], updatedBy: adminId, updatedAt: new Date() },
          })
        await audit(
          tx,
          adminId,
          'setting.update',
          { type: 'setting', id: key },
          {
            before: before[key],
            after: patch[key],
          },
        )
      }
    })
  }
  cache = null
  return getSettings(db)
}

// --- Đọc trong SQL ---

/** Số giây dùng thử của mỗi tài khoản theo cấu hình hiện tại */
export const trialSecondsSql = sql<number>`(coalesce((
  select (value #>> '{}')::int from app_settings where key = 'trialMinutes'
), ${DEFAULT_SETTINGS.trialMinutes}) * 60)`
