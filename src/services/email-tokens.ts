import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import type { Db } from '../db/client'
import { emailTokens } from '../db/schema'
import { generateToken, sha256Hex } from '../lib/tokens'

export type EmailTokenPurpose = (typeof emailTokens.$inferSelect)['purpose']

const TTL_MS: Record<EmailTokenPurpose, number> = {
  verify_email: 24 * 60 * 60 * 1000,
  reset_password: 60 * 60 * 1000,
}

/** Không gửi lại email cùng loại cho một user trong khoảng này (chống spam hộp thư). */
export const EMAIL_COOLDOWN_MS = 60 * 1000

/**
 * Tạo token mới và vô hiệu các token cũ cùng loại chưa dùng.
 * Trả về `null` nếu vừa gửi email cùng loại trong `EMAIL_COOLDOWN_MS`.
 */
export async function issueEmailToken(
  db: Db,
  userId: string,
  purpose: EmailTokenPurpose,
): Promise<string | null> {
  const now = Date.now()
  const [latest] = await db
    .select({ createdAt: emailTokens.createdAt })
    .from(emailTokens)
    .where(and(eq(emailTokens.userId, userId), eq(emailTokens.purpose, purpose)))
    .orderBy(desc(emailTokens.createdAt))
    .limit(1)
  if (latest && now - latest.createdAt.getTime() < EMAIL_COOLDOWN_MS) return null

  const token = generateToken()
  await db.transaction(async (tx) => {
    await tx
      .update(emailTokens)
      .set({ usedAt: new Date(now) })
      .where(
        and(
          eq(emailTokens.userId, userId),
          eq(emailTokens.purpose, purpose),
          isNull(emailTokens.usedAt),
        ),
      )
    await tx.insert(emailTokens).values({
      userId,
      purpose,
      tokenHash: await sha256Hex(token),
      expiresAt: new Date(now + TTL_MS[purpose]),
    })
  })
  return token
}

/** Đánh dấu token đã dùng (một lần duy nhất). Trả về userId, hoặc `null` nếu sai / hết hạn / đã dùng. */
export async function consumeEmailToken(
  db: Db,
  token: string,
  purpose: EmailTokenPurpose,
): Promise<string | null> {
  const now = new Date()
  const [row] = await db
    .update(emailTokens)
    .set({ usedAt: now })
    .where(
      and(
        eq(emailTokens.tokenHash, await sha256Hex(token)),
        eq(emailTokens.purpose, purpose),
        isNull(emailTokens.usedAt),
        gt(emailTokens.expiresAt, now),
      ),
    )
    .returning({ userId: emailTokens.userId })
  return row?.userId ?? null
}
