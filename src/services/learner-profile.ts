import { eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { learnerProfiles, users } from '../db/schema'
import {
  DAILY_MINUTES_TO_NEW_LIMIT,
  type AgeGroup,
  type Interest,
  type LearningGoal,
  type Level,
} from '../lib/schemas'
import { publicUserColumns, type PublicUser } from './users'

const profileColumns = {
  level: learnerProfiles.level,
  targetLevel: learnerProfiles.targetLevel,
  goals: learnerProfiles.goals,
  interests: learnerProfiles.interests,
  dailyMinutes: learnerProfiles.dailyMinutes,
  ageGroup: learnerProfiles.ageGroup,
  completedAt: learnerProfiles.completedAt,
  skippedAt: learnerProfiles.skippedAt,
}

export type LearnerProfile = {
  level: string | null
  targetLevel: string | null
  goals: string[]
  interests: string[]
  dailyMinutes: number | null
  ageGroup: string | null
  completedAt: Date | null
  skippedAt: Date | null
}

export type LearnerProfileInput = {
  level: Level
  targetLevel: Level
  goals: LearningGoal[]
  interests: Interest[]
  dailyMinutes: keyof typeof DAILY_MINUTES_TO_NEW_LIMIT
  /** Nhóm tuổi (F15); không bắt buộc */
  ageGroup?: AgeGroup | null
}

export async function getLearnerProfile(db: Db, userId: string): Promise<LearnerProfile | null> {
  const [profile] = await db
    .select(profileColumns)
    .from(learnerProfiles)
    .where(eq(learnerProfiles.userId, userId))
  return profile ?? null
}

/**
 * Lưu kết quả khảo sát. Trình độ và số từ mới mỗi ngày được áp luôn vào hồ sơ người dùng;
 * làm lại khảo sát thì ghi đè kết quả cũ.
 */
export async function saveLearnerProfile(
  db: Db,
  userId: string,
  input: LearnerProfileInput,
): Promise<{ user: PublicUser; profile: LearnerProfile }> {
  return db.transaction(async (tx) => {
    const values = { ...input, completedAt: new Date(), skippedAt: null }
    const [profile] = await tx
      .insert(learnerProfiles)
      .values({ userId, ...values })
      .onConflictDoUpdate({ target: learnerProfiles.userId, set: values })
      .returning(profileColumns)
    const [user] = await tx
      .update(users)
      .set({ level: input.level, dailyNewLimit: DAILY_MINUTES_TO_NEW_LIMIT[input.dailyMinutes] })
      .where(eq(users.id, userId))
      .returning(publicUserColumns)
    return { user: user!, profile: profile! }
  })
}

/** Bỏ qua khảo sát: không hỏi lại. Đã làm khảo sát rồi thì không đổi gì. */
export async function skipLearnerProfile(db: Db, userId: string) {
  await db
    .insert(learnerProfiles)
    .values({ userId, skippedAt: new Date() })
    .onConflictDoNothing({ target: learnerProfiles.userId })
}
