import { and, count, desc, eq } from 'drizzle-orm'
import type { Db, Executor } from '../../db/client'
import { adminAuditLogs, users } from '../../db/schema'

// Nhật ký quản trị (F18): mọi thao tác ghi dữ liệu của admin đều gọi `audit()`, trong cùng
// transaction với thay đổi nếu có. `data` chỉ chứa giá trị trước / sau và lý do, không bao giờ
// chứa mật khẩu hay token.

export const AUDIT_TARGET_TYPES = [
  'user',
  'payment',
  'library_deck',
  'setting',
  'word',
  'ai_cache',
] as const
export type AuditTarget = { type: (typeof AUDIT_TARGET_TYPES)[number]; id: string }

export async function audit(
  db: Executor,
  adminId: string,
  action: string,
  target: AuditTarget,
  data: Record<string, unknown> = {},
) {
  await db
    .insert(adminAuditLogs)
    .values({ adminId, action, targetType: target.type, targetId: target.id, data })
}

export async function listAuditLogs(
  db: Db,
  opts: {
    target?: AuditTarget
    /** Chỉ một loại đối tượng (vd 'user', 'setting') */
    targetType?: AuditTarget['type']
    page: number
    limit: number
  },
) {
  const where = and(
    opts.target ? eq(adminAuditLogs.targetType, opts.target.type) : undefined,
    opts.target ? eq(adminAuditLogs.targetId, opts.target.id) : undefined,
    opts.targetType ? eq(adminAuditLogs.targetType, opts.targetType) : undefined,
  )
  const [items, [total]] = await Promise.all([
    db
      .select({
        id: adminAuditLogs.id,
        action: adminAuditLogs.action,
        targetType: adminAuditLogs.targetType,
        targetId: adminAuditLogs.targetId,
        data: adminAuditLogs.data,
        createdAt: adminAuditLogs.createdAt,
        adminEmail: users.email,
      })
      .from(adminAuditLogs)
      .leftJoin(users, eq(users.id, adminAuditLogs.adminId))
      .where(where)
      .orderBy(desc(adminAuditLogs.createdAt), desc(adminAuditLogs.id))
      .limit(opts.limit)
      .offset((opts.page - 1) * opts.limit),
    db.select({ n: count() }).from(adminAuditLogs).where(where),
  ])
  return { items, total: total?.n ?? 0, page: opts.page, limit: opts.limit }
}
