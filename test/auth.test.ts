import { env } from 'cloudflare:workers'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { refreshTokens, users } from '../src/db/schema'
import { sha256Hex, signAccessToken } from '../src/lib/tokens'
import { sentEmails } from './fakes'
import {
  PASSWORD,
  registerClient,
  registerUnverified,
  TestClient,
  testDb,
  uniqueEmail,
} from './helpers'

describe('POST /v1/auth/register', () => {
  it('creates an unverified user, sends a verification email and hides private fields', async () => {
    const { client, email, user } = await registerUnverified({ timezone: 'Europe/London' })

    expect(user).toMatchObject({
      email,
      name: 'Test User',
      timezone: 'Europe/London',
      hasPassword: true,
      googleLinked: false,
    })
    expect(user).not.toHaveProperty('passwordHash')
    expect(user).not.toHaveProperty('abGroup')
    // Chưa có phiên cho tới khi xác thực email
    expect(client.cookies.size).toBe(0)

    const [mail] = sentEmails.filter((e) => e.to === email)
    expect(mail?.subject).toContain('Xác thực email')
    expect(mail?.text).toMatch(/^[\s\S]*http:\/\/app\.test\/verify-email\?token=/)
  })

  it('normalizes the email and assigns an A/B group', async () => {
    const email = uniqueEmail()
    const client = new TestClient()
    const res = await client.request('/v1/auth/register', {
      json: { email: `  ${email.toUpperCase()} `, password: PASSWORD, name: 'A' },
    })
    expect(res.status).toBe(201)

    const { db, close } = testDb()
    try {
      const [row] = await db
        .select({ email: users.email, abGroup: users.abGroup })
        .from(users)
        .where(eq(users.email, email))
      expect(row?.email).toBe(email)
      expect(['sm2', 'adaptive']).toContain(row?.abGroup)
    } finally {
      await close()
    }
  })

  it('rejects a duplicate email with 409', async () => {
    const { email } = await registerClient()
    const res = await new TestClient().request('/v1/auth/register', {
      json: { email, password: PASSWORD, name: 'Again' },
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: { code: 'email_taken' } })
  })

  it('returns field errors for invalid input', async () => {
    const res = await new TestClient().request('/v1/auth/register', {
      json: { email: 'not-an-email', password: 'short', name: '', timezone: 'Mars/Base' },
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string; fields: Record<string, string> } }
    expect(body.error.code).toBe('validation_error')
    expect(Object.keys(body.error.fields).sort()).toEqual(['email', 'name', 'password', 'timezone'])
  })
})

describe('POST /v1/auth/login', () => {
  it('logs in with the right password', async () => {
    const { email } = await registerClient()
    const client = new TestClient()
    const res = await client.request('/v1/auth/login', { json: { email, password: PASSWORD } })
    expect(res.status).toBe(200)
    expect(client.cookies.has('access_token')).toBe(true)
  })

  it('returns the same error for a wrong password and an unknown email', async () => {
    const { email } = await registerClient()
    const wrongPassword = await new TestClient().request('/v1/auth/login', {
      json: { email, password: 'wrong-password' },
    })
    const unknownEmail = await new TestClient().request('/v1/auth/login', {
      json: { email: uniqueEmail(), password: PASSWORD },
    })
    for (const res of [wrongPassword, unknownEmail]) {
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ error: { code: 'invalid_credentials' } })
    }
  })

  it('rate limits by IP after 10 attempts per minute', async () => {
    // Rate limiter dùng cửa sổ cố định 60s; nếu cửa sổ reset giữa chừng thì 21 lần thử vẫn
    // đảm bảo có một cửa sổ nhận ≥ 11 request.
    const client = new TestClient()
    const statuses: number[] = []
    for (let i = 0; i < 21 && !statuses.includes(429); i++) {
      const res = await client.request('/v1/auth/login', {
        json: { email: uniqueEmail(), password: PASSWORD },
      })
      statuses.push(res.status)
    }
    expect(statuses.at(-1)).toBe(429)
    expect(statuses.filter((s) => s === 401).length).toBeGreaterThanOrEqual(10)
  })
})

describe('access token', () => {
  it('rejects requests without a token', async () => {
    const res = await new TestClient().request('/v1/me')
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: { code: 'unauthorized' } })
  })

  it('rejects an expired token', async () => {
    const { client, user } = await registerClient()
    const oneHourAgo = Date.now() - 60 * 60 * 1000
    client.cookies.set('access_token', await signAccessToken(user.id, env.JWT_SECRET, oneHourAgo))
    expect((await client.request('/v1/me')).status).toBe(401)
  })

  it('rejects a token signed with another secret', async () => {
    const { client, user } = await registerClient()
    client.cookies.set('access_token', await signAccessToken(user.id, 'another-secret'))
    expect((await client.request('/v1/me')).status).toBe(401)
  })
})

describe('POST /v1/auth/refresh', () => {
  it('rotates the refresh token and issues a new access token', async () => {
    const { client } = await registerClient()
    const oldRefresh = client.cookies.get('refresh_token')
    client.cookies.delete('access_token')

    const res = await client.request('/v1/auth/refresh', { method: 'POST' })
    expect(res.status).toBe(204)
    expect(client.cookies.get('refresh_token')).not.toBe(oldRefresh)
    expect((await client.request('/v1/me')).status).toBe(200)
  })

  it('tolerates a concurrent reuse within the grace period', async () => {
    const { client } = await registerClient()
    const oldRefresh = client.cookies.get('refresh_token')!
    await client.request('/v1/auth/refresh', { method: 'POST' })

    const otherTab = new TestClient()
    otherTab.cookies.set('refresh_token', oldRefresh)
    const res = await otherTab.request('/v1/auth/refresh', { method: 'POST' })
    expect(res.status).toBe(204)
    expect(res.headers.getSetCookie()).toEqual([])

    // Phiên mới của tab đầu vẫn còn hiệu lực
    expect((await client.request('/v1/auth/refresh', { method: 'POST' })).status).toBe(204)
  })

  it('revokes every session when an old refresh token is reused', async () => {
    const { client } = await registerClient()
    const oldRefresh = client.cookies.get('refresh_token')!
    await client.request('/v1/auth/refresh', { method: 'POST' })

    // Đẩy thời điểm thu hồi ra ngoài khoảng grace
    const { db, close } = testDb()
    try {
      await db
        .update(refreshTokens)
        .set({
          revokedAt: sql`now() - interval '1 minute'`,
          rotatedAt: sql`now() - interval '1 minute'`,
        })
        .where(eq(refreshTokens.tokenHash, await sha256Hex(oldRefresh)))
    } finally {
      await close()
    }

    const attacker = new TestClient()
    attacker.cookies.set('refresh_token', oldRefresh)
    const res = await attacker.request('/v1/auth/refresh', { method: 'POST' })
    expect(res.status).toBe(401)

    // Token hợp lệ của chủ tài khoản cũng bị thu hồi
    const ownerRes = await client.request('/v1/auth/refresh', { method: 'POST' })
    expect(ownerRes.status).toBe(401)
    expect(client.cookies.has('refresh_token')).toBe(false)
  })

  it('returns 401 without a refresh cookie', async () => {
    const res = await new TestClient().request('/v1/auth/refresh', { method: 'POST' })
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_refresh_token' } })
  })
})

describe('POST /v1/auth/logout', () => {
  it('clears cookies and revokes the refresh token', async () => {
    const { client } = await registerClient()
    const refresh = client.cookies.get('refresh_token')!

    const res = await client.request('/v1/auth/logout', { method: 'POST' })
    expect(res.status).toBe(204)
    expect(client.cookies.size).toBe(0)

    const replay = new TestClient()
    replay.cookies.set('refresh_token', refresh)
    expect((await replay.request('/v1/auth/refresh', { method: 'POST' })).status).toBe(401)
  })
})
