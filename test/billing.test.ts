import { eq, sql, type SQL } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { payments, users } from '../src/db/schema'
import type { WorkerEnv } from '../src/env'
import { hmacSha512, signData } from '../src/lib/vnpay'
import { createCheckout, resolveBillingReturnUrl } from '../src/services/billing'
import {
  createDeck,
  PASSWORD,
  registerClient,
  registerOnboardedClient,
  skipOnboarding,
  testDb,
  TestClient,
} from './helpers'

// Trùng với vitest.config.ts
const HASH_SECRET = 'test-vnpay-secret'

type Me = { isPremium: boolean; premiumUntil: string | null; trialSecondsLeft: number }

async function me(client: TestClient) {
  const res = await client.request('/v1/me')
  return ((await res.json()) as { user: Me }).user
}

type UserInsert = typeof users.$inferInsert

async function setUser(userId: string, values: { [K in keyof UserInsert]?: UserInsert[K] | SQL }) {
  const { db, close } = testDb()
  await db.update(users).set(values).where(eq(users.id, userId))
  await close()
}

/** Hết thời gian dùng thử, chưa mua: gói miễn phí */
const expireTrial = (userId: string) => setUser(userId, { trialUsedSeconds: 600 })

/** Dữ liệu VNPay gửi về cho một đơn, ký bằng hash secret test */
async function vnpayCallback(
  txnRef: string,
  overrides: Record<string, string> = {},
  secret = HASH_SECRET,
) {
  const params: Record<string, string> = {
    vnp_TmnCode: 'TESTTMN1',
    vnp_Amount: '9900000',
    vnp_BankCode: 'NCB',
    vnp_OrderInfo: `Thanh toan Memora Premium 30 ngay ${txnRef}`,
    vnp_PayDate: '20261028103000',
    vnp_ResponseCode: '00',
    vnp_TransactionNo: '14000001',
    vnp_TransactionStatus: '00',
    vnp_TxnRef: txnRef,
    ...overrides,
  }
  params.vnp_SecureHash = await hmacSha512(secret, signData(params))
  return new URLSearchParams(params).toString()
}

async function checkout(client: TestClient) {
  const res = await client.request('/v1/billing/checkout', { method: 'POST' })
  expect(res.status).toBe(201)
  return (await res.json()) as { paymentUrl: string; txnRef: string }
}

async function ipn(client: TestClient, query: string) {
  const res = await client.request(`/v1/billing/vnpay/ipn?${query}`)
  expect(res.status).toBe(200)
  return (await res.json()) as { RspCode: string; Message: string }
}

describe('F16 — dùng thử Premium', () => {
  it('tài khoản mới có 10 phút dùng thử, chưa Premium', async () => {
    const { client } = await registerClient()
    expect(await me(client)).toMatchObject({
      isPremium: false,
      premiumUntil: null,
      trialSecondsLeft: 600,
    })
  })

  it('heartbeat chỉ tính khoảng giữa hai nhịp gần nhau, tối đa 60 giây mỗi nhịp', async () => {
    const { client, user } = await registerOnboardedClient()
    const beat = async () => {
      const res = await client.request('/v1/me/trial/heartbeat', { method: 'POST' })
      expect(res.status).toBe(200)
      return ((await res.json()) as Me).trialSecondsLeft
    }
    // Nhịp đầu chỉ bắt đầu tính giờ
    expect(await beat()).toBe(600)

    await setUser(user.id, { trialBeatAt: sql`now() - interval '30 seconds'` })
    expect(await beat()).toBe(570)

    // Nhịp trước cách 90 giây: chỉ tính 60
    await setUser(user.id, { trialBeatAt: sql`now() - interval '90 seconds'` })
    expect(await beat()).toBe(510)

    // Rời app lâu (> 2 phút): không tính khoảng nghỉ
    await setUser(user.id, { trialBeatAt: sql`now() - interval '1 hour'` })
    expect(await beat()).toBe(510)

    // Không bao giờ âm
    await setUser(user.id, {
      trialUsedSeconds: 590,
      trialBeatAt: sql`now() - interval '30 seconds'`,
    })
    expect(await beat()).toBe(0)
  })

  it('gọi tính năng Premium trong lúc dùng thử cũng được tính giờ', async () => {
    const { client, user } = await registerOnboardedClient()
    await setUser(user.id, { trialBeatAt: sql`now() - interval '40 seconds'` })
    const res = await client.request('/v1/stats/timeline')
    expect(res.status).toBe(200)
    expect((await me(client)).trialSecondsLeft).toBe(560)
  })
})

describe('F16 — gói miễn phí', () => {
  it('hết dùng thử: tính năng Premium trả 402 premium_required, phần miễn phí vẫn dùng được', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client)
    await expireTrial(user.id)

    const locked = [
      client.request('/v1/ai/autofill', { json: { word: 'apple' } }),
      client.request('/v1/ai/text-to-deck', { json: { text: 'x'.repeat(40) } }),
      client.request(`/v1/decks/${deck.id}/quiz`),
      client.request('/v1/stats/timeline'),
      client.request('/v1/stats/forgetting-curve'),
      client.request(`/v1/library/${crypto.randomUUID()}/add`, { method: 'POST' }),
    ]
    for (const res of await Promise.all(locked)) {
      expect(res.status).toBe(402)
      expect(await res.json()).toMatchObject({ error: { code: 'premium_required' } })
    }

    for (const path of ['/v1/stats/overview', '/v1/ai/quota', '/v1/library', '/v1/decks']) {
      expect((await client.request(path)).status, path).toBe(200)
    }
    expect((await client.request(`/v1/decks/${deck.id}/study`)).status).toBe(200)
  })

  it('giới hạn 3 bộ từ khi không có Premium', async () => {
    const { client, user } = await registerClient()
    await expireTrial(user.id)
    for (let i = 0; i < 3; i++) await createDeck(client, { title: `Deck ${i}` })
    const res = await client.request('/v1/decks', { json: { title: 'Deck 4' } })
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ error: { code: 'free_deck_limit' } })

    await setUser(user.id, { premiumUntil: sql`now() + interval '1 day'` })
    expect((await client.request('/v1/decks', { json: { title: 'Deck 4' } })).status).toBe(201)
  })

  it('Premium còn hạn: dùng được mọi tính năng dù đã hết dùng thử', async () => {
    const { client, user } = await registerClient()
    await setUser(user.id, { trialUsedSeconds: 600, premiumUntil: sql`now() + interval '5 days'` })
    expect((await client.request('/v1/stats/timeline')).status).toBe(200)
    expect(await me(client)).toMatchObject({ isPremium: true, trialSecondsLeft: 0 })

    await setUser(user.id, { premiumUntil: sql`now() - interval '1 minute'` })
    expect((await client.request('/v1/stats/timeline')).status).toBe(402)
  })
})

describe('W-08B — Trial Activation & Premium Access Protection', () => {
  it('chặn quyền Premium Trial, freeDeckLimit và không cập nhật trialBeatAt/trialUsedSeconds trước onboarding', async () => {
    const { client, user } = await registerClient()
    const deck = await createDeck(client, { title: 'Deck 1' })

    // Các API yêu cầu Premium đều bị từ chối với 402
    const locked = [
      client.request('/v1/ai/autofill', { json: { word: 'apple' } }),
      client.request('/v1/ai/text-to-deck', { json: { text: 'x'.repeat(40) } }),
      client.request(`/v1/decks/${deck.id}/quiz`),
      client.request('/v1/stats/timeline'),
      client.request('/v1/stats/forgetting-curve'),
      client.request(`/v1/library/${crypto.randomUUID()}/add`, { method: 'POST' }),
    ]
    for (const res of await Promise.all(locked)) {
      expect(res.status).toBe(402)
      expect(await res.json()).toMatchObject({ error: { code: 'premium_required' } })
    }

    // Không cho vượt freeDeckLimit bằng Trial trước onboarding
    await createDeck(client, { title: 'Deck 2' })
    await createDeck(client, { title: 'Deck 3' })
    const fourthDeck = await client.request('/v1/decks', { json: { title: 'Deck 4' } })
    expect(fourthDeck.status).toBe(402)
    expect(await fourthDeck.json()).toMatchObject({ error: { code: 'free_deck_limit' } })

    // Heartbeat trước onboarding không ghi trialBeatAt và không tăng trialUsedSeconds
    const beat1 = await client.request('/v1/me/trial/heartbeat', { method: 'POST' })
    expect(beat1.status).toBe(200)
    expect(await beat1.json()).toMatchObject({ isPremium: false, trialSecondsLeft: 600 })

    const { db, close } = testDb()
    try {
      const [row] = await db
        .select({ trialUsedSeconds: users.trialUsedSeconds, trialBeatAt: users.trialBeatAt })
        .from(users)
        .where(eq(users.id, user.id))
      expect(row).toEqual({ trialUsedSeconds: 0, trialBeatAt: null })
    } finally {
      await close()
    }
  })

  it('mở khóa Premium Trial và heartbeat ngay sau khi Save learning profile', async () => {
    const { client, user } = await registerClient()

    const saveRes = await client.request('/v1/me/learning-profile', {
      method: 'PUT',
      json: {
        level: 'A2',
        targetLevel: 'B1',
        goals: ['communication'],
        interests: ['daily_life'],
        dailyMinutes: 10,
        ageGroup: 'adults',
      },
    })
    expect(saveRes.status).toBe(200)

    expect((await client.request('/v1/stats/timeline')).status).toBe(200)
    const beat1 = await client.request('/v1/me/trial/heartbeat', { method: 'POST' })
    expect(beat1.status).toBe(200)
    expect(await beat1.json()).toMatchObject({ trialSecondsLeft: 600 })

    await setUser(user.id, { trialBeatAt: sql`now() - interval '25 seconds'` })
    const beat2 = await client.request('/v1/me/trial/heartbeat', { method: 'POST' })
    expect(beat2.status).toBe(200)
    expect(await beat2.json()).toMatchObject({ trialSecondsLeft: 575 })
  })

  it('mở khóa Premium Trial và heartbeat ngay sau khi Skip onboarding', async () => {
    const { client, user } = await registerClient()
    await skipOnboarding(client)

    expect((await client.request('/v1/stats/timeline')).status).toBe(200)
    await client.request('/v1/me/trial/heartbeat', { method: 'POST' })
    await setUser(user.id, { trialBeatAt: sql`now() - interval '20 seconds'` })
    const beat = await client.request('/v1/me/trial/heartbeat', { method: 'POST' })
    expect(await beat.json()).toMatchObject({ trialSecondsLeft: 580 })
  })

  it('giữ nguyên Paid Premium, Admin bypass, không reset khi logout/login và không double-count', async () => {
    // 1. Paid Premium với needsOnboarding=true vẫn hoạt động
    const paid = await registerClient()
    await setUser(paid.user.id, { premiumUntil: sql`now() + interval '3 days'` })
    expect((await paid.client.request('/v1/stats/timeline')).status).toBe(200)

    // 2. Admin với needsOnboarding=true vẫn hoạt động (Admin bypass)
    const admin = await registerClient()
    await setUser(admin.user.id, { role: 'admin' })
    expect((await admin.client.request('/v1/stats/timeline')).status).toBe(200)

    // 3. Logout/login lại không reset trialUsedSeconds & nhiều heartbeat không double-count
    const learner = await registerOnboardedClient()
    await learner.client.request('/v1/me/trial/heartbeat', { method: 'POST' })
    await setUser(learner.user.id, { trialBeatAt: sql`now() - interval '30 seconds'` })
    await Promise.all([
      learner.client.request('/v1/me/trial/heartbeat', { method: 'POST' }),
      learner.client.request('/v1/me/trial/heartbeat', { method: 'POST' }),
    ])
    const afterDoubleBeat = (await me(learner.client)).trialSecondsLeft
    expect(afterDoubleBeat).toBe(570)

    await learner.client.request('/v1/auth/logout', { method: 'POST' })
    const reloginClient = new TestClient()
    const loginRes = await reloginClient.request('/v1/auth/login', {
      json: { email: learner.email, password: PASSWORD },
    })
    expect(loginRes.status).toBe(200)
    expect((await me(reloginClient)).trialSecondsLeft).toBe(570)
  })
})

describe('F16 — thanh toán VNPay', () => {
  it('GET /billing/plan trả giá, thời hạn và trạng thái', async () => {
    const { client } = await registerClient()
    const res = await client.request('/v1/billing/plan')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      price: 99000,
      currency: 'VND',
      days: 30,
      freeDeckLimit: 3,
      paymentEnabled: true,
      sandbox: true,
      isPremium: false,
      trialSecondsLeft: 600,
      payments: [],
    })
  })

  it('checkout tạo đơn chờ thanh toán và URL VNPay có chữ ký hợp lệ', async () => {
    const { client, user } = await registerClient()
    const { paymentUrl, txnRef } = await checkout(client)

    const url = new URL(paymentUrl)
    expect(url.origin + url.pathname).toBe('https://sandbox.vnpayment.vn/paymentv2/vpcpay.html')
    const params = Object.fromEntries(url.searchParams)
    expect(params).toMatchObject({
      vnp_Version: '2.1.0',
      vnp_Command: 'pay',
      vnp_TmnCode: 'TESTTMN1',
      vnp_Amount: '9900000',
      vnp_CurrCode: 'VND',
      vnp_TxnRef: txnRef,
      vnp_ReturnUrl: 'http://app.test/billing/return',
    })
    expect(params.vnp_CreateDate).toMatch(/^\d{14}$/)
    expect(params.vnp_SecureHash).toBe(await hmacSha512(HASH_SECRET, signData(params)))

    const { db, close } = testDb()
    const [row] = await db.select().from(payments).where(eq(payments.txnRef, txnRef))
    await close()
    expect(row).toMatchObject({ userId: user.id, amount: 99000, status: 'pending' })
  })

  it('IPN thành công cộng 30 ngày Premium đúng một lần', async () => {
    const { client } = await registerClient()
    const { txnRef } = await checkout(client)
    const query = await vnpayCallback(txnRef)

    expect(await ipn(client, query)).toEqual({ RspCode: '00', Message: 'Confirm Success' })
    const user = await me(client)
    expect(user.isPremium).toBe(true)
    const days = (new Date(user.premiumUntil!).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(29.9)
    expect(days).toBeLessThanOrEqual(30)

    // VNPay gửi lại IPN: báo đã xác nhận, không cộng thêm
    expect((await ipn(client, query)).RspCode).toBe('02')
    expect((await me(client)).premiumUntil).toBe(user.premiumUntil)

    // Mua tiếp khi còn hạn: cộng nối vào ngày hết hạn cũ
    const second = await checkout(client)
    expect((await ipn(client, await vnpayCallback(second.txnRef))).RspCode).toBe('00')
    const extended = new Date((await me(client)).premiumUntil!).getTime()
    expect(extended - new Date(user.premiumUntil!).getTime()).toBe(30 * 86_400_000)
  })

  it('IPN từ chối chữ ký sai, đơn không tồn tại, sai số tiền', async () => {
    const { client } = await registerClient()
    const { txnRef } = await checkout(client)

    expect((await ipn(client, await vnpayCallback(txnRef, {}, 'wrong-secret'))).RspCode).toBe('97')
    // Sửa dữ liệu sau khi ký
    const tampered = (await vnpayCallback(txnRef)).replace('vnp_Amount=9900000', 'vnp_Amount=100')
    expect((await ipn(client, tampered)).RspCode).toBe('97')
    expect((await ipn(client, await vnpayCallback('MEMUNKNOWN'))).RspCode).toBe('01')
    expect((await ipn(client, await vnpayCallback(txnRef, { vnp_Amount: '100' }))).RspCode).toBe(
      '04',
    )
    expect((await me(client)).isPremium).toBe(false)
  })

  it('thanh toán không thành công: đơn failed, không có Premium', async () => {
    const { client } = await registerClient()
    const { txnRef } = await checkout(client)
    const query = await vnpayCallback(txnRef, {
      vnp_ResponseCode: '24',
      vnp_TransactionStatus: '02',
    })
    expect((await ipn(client, query)).RspCode).toBe('00')
    expect((await me(client)).isPremium).toBe(false)

    const plan = (await (await client.request('/v1/billing/plan')).json()) as {
      payments: { txnRef: string; status: string; responseCode: string }[]
    }
    expect(plan.payments).toEqual([
      expect.objectContaining({ txnRef, status: 'failed', responseCode: '24' }),
    ])
  })

  it('return URL xác nhận đơn khi IPN chưa tới; user khác nhận 404', async () => {
    const { client } = await registerClient()
    const { client: other } = await registerClient()
    const { txnRef } = await checkout(client)
    const query = await vnpayCallback(txnRef)

    expect((await other.request(`/v1/billing/vnpay/return?${query}`)).status).toBe(404)

    const res = await client.request(`/v1/billing/vnpay/return?${query}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      payment: { txnRef, status: 'paid', amount: 99000 },
      access: { isPremium: true },
    })
    // IPN tới sau: đã xác nhận rồi
    expect((await ipn(client, query)).RspCode).toBe('02')
    // Mở lại trang return: vẫn trả trạng thái đơn
    expect((await client.request(`/v1/billing/vnpay/return?${query}`)).status).toBe(200)
    expect(
      (await client.request(`/v1/billing/vnpay/return?${await vnpayCallback(txnRef, {}, 'bad')}`))
        .status,
    ).toBe(404)
  })

  it('CP21: checkout platform omitted & platform=web preserve Web Return URL', async () => {
    const { client } = await registerClient()

    const omitted = await checkout(client)
    const omittedUrl = new URL(omitted.paymentUrl)
    expect(omittedUrl.searchParams.get('vnp_ReturnUrl')).toBe('http://app.test/billing/return')

    const explicitWebRes = await client.request('/v1/billing/checkout', {
      method: 'POST',
      json: { platform: 'web' },
    })
    expect(explicitWebRes.status).toBe(201)
    const explicitWeb = (await explicitWebRes.json()) as { paymentUrl: string; txnRef: string }
    expect(new URL(explicitWeb.paymentUrl).searchParams.get('vnp_ReturnUrl')).toBe(
      'http://app.test/billing/return',
    )
  })

  it('CP21: checkout platform=mobile uses configured HTTPS Return URL and rejects missing/non-HTTPS', async () => {
    const { client, user } = await registerClient()
    const res = await client.request('/v1/billing/checkout', {
      method: 'POST',
      json: { platform: 'mobile' },
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { paymentUrl: string; txnRef: string }
    const url = new URL(body.paymentUrl)
    expect(url.searchParams.get('vnp_ReturnUrl')).toBe(
      'https://api.memora.test/v1/billing/vnpay/mobile-redirect',
    )

    expect(() =>
      resolveBillingReturnUrl({ APP_URL: 'http://app.test' } as unknown as WorkerEnv, 'mobile'),
    ).toThrow('MOBILE_BILLING_RETURN_URL must be configured as an absolute HTTPS URL')

    expect(() =>
      resolveBillingReturnUrl(
        {
          APP_URL: 'http://app.test',
          MOBILE_BILLING_RETURN_URL: 'http://localhost:8787/v1/billing/vnpay/mobile-redirect',
        } as unknown as WorkerEnv,
        'mobile',
      ),
    ).toThrow('MOBILE_BILLING_RETURN_URL must be configured as an absolute HTTPS URL')

    expect(() =>
      resolveBillingReturnUrl(
        {
          APP_URL: 'http://app.test',
          MOBILE_BILLING_RETURN_URL: 'memora://billing/return',
        } as unknown as WorkerEnv,
        'mobile',
      ),
    ).toThrow('MOBILE_BILLING_RETURN_URL must be configured as an absolute HTTPS URL')

    const { db, close } = testDb()
    await expect(
      createCheckout(
        db,
        {
          APP_URL: 'http://app.test',
          VNPAY_TMN_CODE: 'TESTTMN1',
          VNPAY_HASH_SECRET: HASH_SECRET,
          VNPAY_PAYMENT_URL: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
          MOBILE_BILLING_RETURN_URL: '',
        } as unknown as WorkerEnv,
        user.id,
        { ipAddr: '127.0.0.1', platform: 'mobile' },
      ),
    ).rejects.toThrow('MOBILE_BILLING_RETURN_URL must be configured as an absolute HTTPS URL')
    await close()
  })

  it('CP21: mobile-redirect bridge preserves vnp_* params, uses fixed memora://billing/return, and does not update DB', async () => {
    const { client } = await registerClient()
    const { txnRef } = await checkout(client)
    const query = await vnpayCallback(txnRef)

    const res = await client.request(
      `/v1/billing/vnpay/mobile-redirect?${query}&redirect=https://evil.example&next=http://bad.test`,
    )
    expect(res.status).toBe(302)
    const location = res.headers.get('location')
    expect(location).toBeTruthy()
    expect(location!.startsWith('memora://billing/return?')).toBe(true)
    const parsed = new URL(location!)
    expect(parsed.searchParams.get('vnp_TxnRef')).toBe(txnRef)
    expect(parsed.searchParams.get('vnp_SecureHash')).toBeTruthy()
    expect(parsed.searchParams.get('redirect')).toBeNull()
    expect(parsed.searchParams.get('next')).toBeNull()

    const html = await res.text()
    expect(html).toContain('memora://billing/return')

    // Bridge must not confirm payment or grant Premium
    expect((await me(client)).isPremium).toBe(false)
    const statusRes = await client.request(`/v1/billing/payments/${txnRef}`)
    expect(statusRes.status).toBe(200)
    expect((await statusRes.json()) as { payment: { status: string } }).toMatchObject({
      payment: { txnRef, status: 'pending' },
    })
  })

  it('CP21: GET /v1/billing/payments/:txnRef returns pending/paid/failed for owner and 404 for others or unknown', async () => {
    const { client } = await registerClient()
    const { client: other } = await registerClient()

    // 1. Pending payment
    const pendingCheckout = await checkout(client)
    const pendingRes = await client.request(`/v1/billing/payments/${pendingCheckout.txnRef}`)
    expect(pendingRes.status).toBe(200)
    expect(await pendingRes.json()).toMatchObject({
      payment: { txnRef: pendingCheckout.txnRef, status: 'pending', amount: 99000 },
      access: { isPremium: false },
    })

    // 2. Another user & unknown txnRef -> 404
    expect((await other.request(`/v1/billing/payments/${pendingCheckout.txnRef}`)).status).toBe(404)
    expect((await client.request('/v1/billing/payments/MEMDOESNOTEXIST')).status).toBe(404)

    // 3. Paid payment
    const paidQuery = await vnpayCallback(pendingCheckout.txnRef)
    expect((await ipn(client, paidQuery)).RspCode).toBe('00')
    const paidRes = await client.request(`/v1/billing/payments/${pendingCheckout.txnRef}`)
    expect(paidRes.status).toBe(200)
    expect(await paidRes.json()).toMatchObject({
      payment: { txnRef: pendingCheckout.txnRef, status: 'paid' },
      access: { isPremium: true },
    })

    // 4. Failed payment
    const failedCheckout = await checkout(client)
    const failedQuery = await vnpayCallback(failedCheckout.txnRef, {
      vnp_ResponseCode: '24',
      vnp_TransactionStatus: '02',
    })
    expect((await ipn(client, failedQuery)).RspCode).toBe('00')
    const failedRes = await client.request(`/v1/billing/payments/${failedCheckout.txnRef}`)
    expect(failedRes.status).toBe(200)
    expect(await failedRes.json()).toMatchObject({
      payment: { txnRef: failedCheckout.txnRef, status: 'failed', responseCode: '24' },
    })
  })

  it('CP21: concurrent IPN and Return never grant Premium twice', async () => {
    const { client } = await registerClient()
    const { txnRef } = await checkout(client)
    const query = await vnpayCallback(txnRef)

    const [ipnRes, returnRes] = await Promise.all([
      client.request(`/v1/billing/vnpay/ipn?${query}`),
      client.request(`/v1/billing/vnpay/return?${query}`),
    ])

    expect(ipnRes.status).toBe(200)
    expect(returnRes.status).toBe(200)
    const user = await me(client)
    expect(user.isPremium).toBe(true)
    const days = (new Date(user.premiumUntil!).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(29.9)
    expect(days).toBeLessThanOrEqual(30)
  })
})
