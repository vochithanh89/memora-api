import { eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { users } from '../db/schema'
import { isPremiumSql, trialSecondsLeftSql } from './premium'

/** Các cột được trả ra client. Không bao giờ trả `passwordHash` hay `abGroup` (A/B test phải ẩn). */
export const publicUserColumns = {
  id: users.id,
  email: users.email,
  name: users.name,
  timezone: users.timezone,
  level: users.level,
  dailyNewLimit: users.dailyNewLimit,
  // false: tài khoản tạo bằng Google, chưa đặt mật khẩu
  hasPassword: sql<boolean>`${users.passwordHash} is not null`.as('has_password'),
  // Ghi rõ "users"."id": trong select một bảng, Drizzle render `${users.id}` thành "id" không
  // kèm tên bảng, và trong subquery nó sẽ bị hiểu thành oauth_accounts.id.
  googleLinked: sql<boolean>`exists (
    select 1 from oauth_accounts
    where oauth_accounts.user_id = "users"."id" and oauth_accounts.provider = 'google'
  )`.as('google_linked'),
  // true: chưa làm (cũng chưa bỏ qua) khảo sát ban đầu → frontend chuyển tới /onboarding
  needsOnboarding: sql<boolean>`not exists (
    select 1 from learner_profiles where learner_profiles.user_id = "users"."id"
  )`.as('needs_onboarding'),
  // Gói Premium (F16)
  isPremium: isPremiumSql.as('is_premium'),
  premiumUntil: users.premiumUntil,
  trialSecondsLeft: trialSecondsLeftSql.as('trial_seconds_left'),
  // 'admin': thấy trang quản trị (F18)
  role: users.role,
  createdAt: users.createdAt,
}

export type PublicUser = {
  id: string
  email: string
  name: string
  timezone: string
  level: string | null
  dailyNewLimit: number
  hasPassword: boolean
  googleLinked: boolean
  needsOnboarding: boolean
  isPremium: boolean
  premiumUntil: Date | null
  trialSecondsLeft: number
  role: 'user' | 'admin'
  createdAt: Date
}

export async function getUserById(db: Db, id: string): Promise<PublicUser | null> {
  const [user] = await db.select(publicUserColumns).from(users).where(eq(users.id, id))
  return user ?? null
}

export type ProfilePatch = Partial<
  Pick<PublicUser, 'name' | 'timezone' | 'level' | 'dailyNewLimit'>
>

export async function updateProfile(
  db: Db,
  id: string,
  patch: ProfilePatch,
): Promise<PublicUser | null> {
  const [user] = await db
    .update(users)
    .set(patch)
    .where(eq(users.id, id))
    .returning(publicUserColumns)
  return user ?? null
}
