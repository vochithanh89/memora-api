import { env } from 'cloudflare:workers'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { adminAuditLogs, payments, users } from '../src/db/schema'
import { lastEmailToken } from './fakes'
import { PASSWORD, registerClient, TestClient, testDb } from './helpers'

// F18 — quản trị. DB dùng chung giữa các file test chạy song song, nên số liệu tổng hợp chỉ so
// sánh tương đối (>=) hoặc lọc theo dữ liệu của chính test.

/** User mới đã đăng nhập và được nâng lên admin */
async function registerAdmin() {
  const result = await registerClient()
  const { db, close } = testDb()
  await db.update(users).set({ role: 'admin' }).where(eq(users.id, result.user.id))
  await close()
  return result
}

async function json<T>(res: Response, status = 200): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status)
  return (await res.json()) as T
}

type AdminUser = {
  id: string
  plan: string
  premiumUntil: string | null
  trialSecondsLeft: number
  lockedAt: string | null
  role: string
}

async function auditActions(userId: string) {
  const { db, close } = testDb()
  const rows = await db
    .select({ action: adminAuditLogs.action, data: adminAuditLogs.data })
    .from(adminAuditLogs)
    .where(eq(adminAuditLogs.targetId, userId))
  await close()
  return rows
}

describe('F18 — phân quyền', () => {
  it('chưa đăng nhập 401, user thường 403', async () => {
    expect((await new TestClient().request('/v1/admin/overview')).status).toBe(401)
    const { client } = await registerClient()
    const res = await client.request('/v1/admin/overview')
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } })
  })

  it('ADMIN_EMAILS tự thành admin khi đã xác thực email, không bị khóa / gỡ quyền', async () => {
    const email = 'boss@memora.test'
    expect(env.ADMIN_EMAILS).toContain(email)
    const { db, close } = testDb()
    await db.delete(users).where(eq(users.email, email))
    await close()

    const owner = new TestClient()
    await json(
      await owner.request('/v1/auth/register', {
        json: { email, password: PASSWORD, name: 'Owner' },
      }),
      201,
    )
    await json(
      await owner.request('/v1/auth/verify-email', {
        json: { token: lastEmailToken(email, '/verify-email') },
      }),
    )
    const { user } = await json<{ user: AdminUser }>(await owner.request('/v1/me'))
    expect(user.role).toBe('admin')
    await json(await owner.request('/v1/admin/overview'))

    const { client: other } = await registerAdmin()
    const lock = await other.request(`/v1/admin/users/${user.id}/lock`, {
      json: { reason: 'thử khóa chủ' },
    })
    expect(lock.status).toBe(400)
    expect(await lock.json()).toMatchObject({ error: { code: 'cannot_modify_owner' } })
    const demote = await other.request(`/v1/admin/users/${user.id}/role`, {
      method: 'PATCH',
      json: { role: 'user' },
    })
    expect(demote.status).toBe(400)
  })

  it('mọi email trong danh sách ADMIN_EMAILS đều là admin mặc định', async () => {
    // Trong vitest.config.ts ghi "Second-Boss@…" có khoảng trắng: so sánh sau khi chuẩn hóa
    const email = 'second-boss@memora.test'
    const { db, close } = testDb()
    await db.delete(users).where(eq(users.email, email))
    await close()
    const { client } = await registerClient({ email })
    const { user } = await json<{ user: AdminUser }>(await client.request('/v1/me'))
    expect(user.role).toBe('admin')
  })

  it('admin không tự khóa / tự gỡ quyền / tự xóa', async () => {
    const { client, user } = await registerAdmin()
    for (const [path, init] of [
      [`/v1/admin/users/${user.id}/lock`, { json: { reason: 'tự khóa' } }],
      [`/v1/admin/users/${user.id}/role`, { method: 'PATCH', json: { role: 'user' } }],
      [`/v1/admin/users/${user.id}`, { method: 'DELETE', json: { confirmEmail: 'x' } }],
    ] as const) {
      const res = await client.request(path, init)
      expect(res.status, path).toBe(400)
      expect(await res.json()).toMatchObject({ error: { code: 'cannot_modify_self' } })
    }
  })
})

describe('F18 — quản lý người dùng', () => {
  it('tìm kiếm và lọc theo gói', async () => {
    const { client: admin } = await registerAdmin()
    const { email, user } = await registerClient()
    const found = await json<{ items: (AdminUser & { email: string })[] }>(
      await admin.request(`/v1/admin/users?q=${encodeURIComponent(email)}`),
    )
    expect(found.items).toEqual([expect.objectContaining({ id: user.id, plan: 'trial', email })])
    expect(
      (
        await json<{ items: unknown[] }>(
          await admin.request(`/v1/admin/users?q=${encodeURIComponent(email)}&plan=premium`),
        )
      ).items,
    ).toHaveLength(0)

    const bad = await admin.request('/v1/admin/users?plan=gold')
    expect(bad.status).toBe(400)
  })

  it('cấp / thu hồi Premium, cấp dùng thử — có ghi nhật ký', async () => {
    const { client: admin } = await registerAdmin()
    const { client, user } = await registerClient()

    const granted = await json<{ user: AdminUser }>(
      await admin.request(`/v1/admin/users/${user.id}/premium`, {
        json: { days: 30, reason: 'Tặng người dùng thử nghiệm' },
      }),
    )
    expect(granted.user.plan).toBe('premium')
    const days = (new Date(granted.user.premiumUntil!).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(29.9)
    const me = await json<{ user: { isPremium: boolean } }>(await client.request('/v1/me'))
    expect(me.user.isPremium).toBe(true)

    const revoked = await json<{ user: AdminUser }>(
      await admin.request(`/v1/admin/users/${user.id}/premium/revoke`, {
        json: { reason: 'Hoàn tiền' },
      }),
    )
    expect(revoked.user.plan).not.toBe('premium')

    const trial = await json<{ user: AdminUser }>(
      await admin.request(`/v1/admin/users/${user.id}/trial`, {
        json: { minutes: 15, reason: 'Gia hạn dùng thử' },
      }),
    )
    expect(trial.user).toMatchObject({ plan: 'trial', trialSecondsLeft: 900 })
    const none = await json<{ user: AdminUser }>(
      await admin.request(`/v1/admin/users/${user.id}/trial`, {
        json: { minutes: 0, reason: 'Hết dùng thử' },
      }),
    )
    expect(none.user).toMatchObject({ plan: 'free', trialSecondsLeft: 0 })

    // Thiếu lý do → 400
    const noReason = await admin.request(`/v1/admin/users/${user.id}/premium`, {
      json: { days: 30, reason: '' },
    })
    expect(noReason.status).toBe(400)

    const actions = (await auditActions(user.id)).map((a) => a.action)
    expect(actions).toEqual(
      expect.arrayContaining(['user.premium.grant', 'user.premium.revoke', 'user.trial.grant']),
    )
    const detail = await json<{ auditLogs: { action: string; adminEmail: string }[] }>(
      await admin.request(`/v1/admin/users/${user.id}`),
    )
    expect(detail.auditLogs).toHaveLength(4)
    expect(detail.auditLogs[0]).toMatchObject({ action: 'user.trial.grant' })
  })

  it('khóa: phiên hiện tại bị chặn ngay, không đăng nhập lại được; mở khóa thì đăng nhập được', async () => {
    const { client: admin } = await registerAdmin()
    const { client, email, user } = await registerClient()
    expect((await client.request('/v1/me')).status).toBe(200)

    const locked = await json<{ user: AdminUser }>(
      await admin.request(`/v1/admin/users/${user.id}/lock`, { json: { reason: 'Spam' } }),
    )
    expect(locked.user.lockedAt).not.toBeNull()
    // Access token vẫn còn hạn nhưng bị chặn
    expect((await client.request('/v1/me')).status).toBe(401)
    expect((await client.request('/v1/auth/refresh', { method: 'POST' })).status).toBe(401)

    const fresh = new TestClient()
    const login = await fresh.request('/v1/auth/login', { json: { email, password: PASSWORD } })
    expect(login.status).toBe(403)
    expect(await login.json()).toMatchObject({ error: { code: 'account_locked' } })

    await json(await admin.request(`/v1/admin/users/${user.id}/unlock`, { method: 'POST' }))
    const again = await fresh.request('/v1/auth/login', { json: { email, password: PASSWORD } })
    expect(again.status).toBe(200)
  })

  it('đổi vai trò có hiệu lực ngay', async () => {
    const { client: admin } = await registerAdmin()
    const { client, user } = await registerClient()
    await json(
      await admin.request(`/v1/admin/users/${user.id}/role`, {
        method: 'PATCH',
        json: { role: 'admin' },
      }),
    )
    expect((await client.request('/v1/admin/overview')).status).toBe(200)
    await json(
      await admin.request(`/v1/admin/users/${user.id}/role`, {
        method: 'PATCH',
        json: { role: 'user' },
      }),
    )
    expect((await client.request('/v1/admin/overview')).status).toBe(403)
  })

  it('xóa user cần gõ đúng email; giao dịch thanh toán được giữ lại', async () => {
    const { client: admin } = await registerAdmin()
    const { client, email, user } = await registerClient()
    const { txnRef } = await json<{ txnRef: string }>(
      await client.request('/v1/billing/checkout', { method: 'POST' }),
      201,
    )

    const wrong = await admin.request(`/v1/admin/users/${user.id}`, {
      method: 'DELETE',
      json: { confirmEmail: 'other@test.local' },
    })
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toMatchObject({ error: { code: 'confirmation_mismatch' } })

    const res = await admin.request(`/v1/admin/users/${user.id}`, {
      method: 'DELETE',
      json: { confirmEmail: email.toUpperCase() },
    })
    expect(res.status).toBe(204)
    expect((await admin.request(`/v1/admin/users/${user.id}`)).status).toBe(404)

    const { db, close } = testDb()
    const [payment] = await db.select().from(payments).where(eq(payments.txnRef, txnRef))
    await close()
    expect(payment).toMatchObject({ userId: null })
    expect((await auditActions(user.id)).map((a) => a.action)).toContain('user.delete')
  })

  it('chi tiết user: 404 với id không hợp lệ', async () => {
    const { client: admin } = await registerAdmin()
    expect((await admin.request('/v1/admin/users/not-a-uuid')).status).toBe(404)
    expect((await admin.request(`/v1/admin/users/${crypto.randomUUID()}`)).status).toBe(404)
  })
})

describe('F18 — tổng quan và doanh thu', () => {
  /** Đơn đã thanh toán cho `user`, ghi thẳng DB */
  async function paidPayment(userId: string, amount = 99_000) {
    const txnRef = `MEMTEST${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    const { db, close } = testDb()
    await db
      .insert(payments)
      .values({ userId, txnRef, amount, status: 'paid', paidAt: new Date(), responseCode: '00' })
    await close()
    return txnRef
  }

  it('tổng quan và chuỗi ngày', async () => {
    const { client: admin } = await registerAdmin()
    const overview = await json<{
      users: { total: number; new7: number }
      activeLearners: { day: number }
      revenue: { thisMonth: number; total: number }
      aiToday: { calls: number }
    }>(await admin.request('/v1/admin/overview'))
    expect(overview.users.total).toBeGreaterThanOrEqual(1)
    expect(overview.users.new7).toBeGreaterThanOrEqual(1)
    expect(typeof overview.revenue.total).toBe('number')

    const { days } = await json<{ days: { date: string; signups: number }[] }>(
      await admin.request('/v1/admin/overview/timeline?days=7'),
    )
    expect(days).toHaveLength(7)
    expect(days.at(-1)!.signups).toBeGreaterThanOrEqual(1)
  })

  it('doanh thu, danh sách giao dịch và xuất CSV', async () => {
    const { client: admin } = await registerAdmin()
    const { user, email } = await registerClient()
    const first = await paidPayment(user.id)
    await paidPayment(user.id)

    const revenue = await json<{
      summary: {
        revenue: number
        paid: number
        payers: number
        firstTime: number
        renewals: number
      }
      timeline: { revenue: number }[]
    }>(await admin.request('/v1/admin/revenue?days=1'))
    expect(revenue.summary.revenue).toBeGreaterThanOrEqual(198_000)
    expect(revenue.summary.renewals).toBeGreaterThanOrEqual(1)
    expect(revenue.timeline).toHaveLength(1)
    expect(revenue.timeline[0]!.revenue).toBeGreaterThanOrEqual(198_000)

    const list = await json<{ items: { txnRef: string; userEmail: string; status: string }[] }>(
      await admin.request(`/v1/admin/payments?q=${encodeURIComponent(email)}&status=paid`),
    )
    expect(list.items).toHaveLength(2)
    expect(list.items.map((p) => p.txnRef)).toContain(first)

    const csv = await admin.request(`/v1/admin/payments/export?q=${first}`)
    expect(csv.status).toBe(200)
    expect(csv.headers.get('content-type')).toContain('text/csv')
    // Đọc byte thô: `text()` tự bỏ BOM khi giải mã
    const bytes = new Uint8Array(await csv.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const text = new TextDecoder().decode(bytes)
    expect(text).toContain('txn_ref,created_at')
    expect(text).toContain(`${first},`)
    expect(text).toContain(email)
  })

  it('đơn pending quá 15 phút hiển thị là expired', async () => {
    const { client: admin } = await registerAdmin()
    const { client, email } = await registerClient()
    const { txnRef } = await json<{ txnRef: string }>(
      await client.request('/v1/billing/checkout', { method: 'POST' }),
      201,
    )
    const pending = await json<{ items: { status: string }[] }>(
      await admin.request(`/v1/admin/payments?q=${txnRef}`),
    )
    expect(pending.items[0]!.status).toBe('pending')

    const { db, close } = testDb()
    await db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 20 * 60 * 1000) })
      .where(eq(payments.txnRef, txnRef))
    await close()
    const expired = await json<{ items: { status: string }[] }>(
      await admin.request(`/v1/admin/payments?q=${encodeURIComponent(email)}&status=expired`),
    )
    expect(expired.items).toEqual([expect.objectContaining({ status: 'expired' })])
  })
})
