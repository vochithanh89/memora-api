import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { emailTokens } from '../src/db/schema'
import type { WorkerEnv } from '../src/env'
import { sha256Hex } from '../src/lib/tokens'
import {
  buildPasswordResetUrl,
  buildVerificationUrl,
  resolvePasswordResetBaseUrl,
  resolveVerificationBaseUrl,
} from '../src/services/email-auth'
import { lastEmailToken, sentEmails } from './fakes'
import {
  PASSWORD,
  registerClient,
  registerUnverified,
  TestClient,
  testDb,
  uniqueEmail,
} from './helpers'

const login = (client: TestClient, email: string, password = PASSWORD) =>
  client.request('/v1/auth/login', { json: { email, password } })

describe('email verification', () => {
  it('blocks password login until the email is verified', async () => {
    const { email } = await registerUnverified()
    const res = await login(new TestClient(), email)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: { code: 'email_not_verified' } })
  })

  it('still reports wrong passwords as invalid credentials for unverified accounts', async () => {
    const { email } = await registerUnverified()
    const res = await login(new TestClient(), email, 'wrong-password')
    expect(res.status).toBe(401)
  })

  it('verifies the email, signs the user in and allows password login', async () => {
    const { email } = await registerUnverified()
    const client = new TestClient()
    const res = await client.request('/v1/auth/verify-email', {
      json: { token: lastEmailToken(email, '/verify-email') },
    })
    expect(res.status).toBe(200)
    expect(client.cookies.has('access_token')).toBe(true)
    expect((await login(new TestClient(), email)).status).toBe(200)
  })

  it('builds platform-specific verification URLs and requires MOBILE_APP_URL for mobile', () => {
    const baseEnv = {
      APP_URL: 'http://app.test',
      WEB_APP_URL: 'http://web.test',
      MOBILE_APP_URL: 'memora://verify-email',
    } as unknown as WorkerEnv

    expect(buildVerificationUrl(baseEnv, 'tok-1', 'web')).toBe(
      'http://web.test/verify-email?token=tok-1',
    )
    expect(buildVerificationUrl(baseEnv, 'tok-1', 'mobile')).toBe(
      'memora://verify-email?token=tok-1',
    )

    // Fallback to APP_URL when WEB_APP_URL is unset
    const fallbackEnv = { APP_URL: 'http://app.test' } as unknown as WorkerEnv
    expect(resolveVerificationBaseUrl(fallbackEnv, 'web')).toBe('http://app.test')
    expect(buildVerificationUrl(fallbackEnv, 'tok-2')).toBe(
      'http://app.test/verify-email?token=tok-2',
    )

    // Missing MOBILE_APP_URL throws clear error
    expect(() => resolveVerificationBaseUrl(fallbackEnv, 'mobile')).toThrow(
      'MOBILE_APP_URL is not configured',
    )
  })

  it('rejects reused, unknown and expired tokens', async () => {
    const { email } = await registerUnverified()
    const token = lastEmailToken(email, '/verify-email')
    const verify = (t: string) =>
      new TestClient().request('/v1/auth/verify-email', { json: { token: t } })

    expect((await verify(token)).status).toBe(200)
    const reused = await verify(token)
    expect(reused.status).toBe(400)
    expect(await reused.json()).toMatchObject({ error: { code: 'invalid_token' } })
    expect((await verify('not-a-real-token')).status).toBe(400)

    const other = await registerUnverified()
    const expiredToken = lastEmailToken(other.email, '/verify-email')
    const { db, close } = testDb()
    try {
      await db
        .update(emailTokens)
        .set({ expiresAt: sql`now() - interval '1 minute'` })
        .where(eq(emailTokens.tokenHash, await sha256Hex(expiredToken)))
    } finally {
      await close()
    }
    expect((await verify(expiredToken)).status).toBe(400)
  })
})

describe('POST /v1/auth/resend-verification', () => {
  it('responds 204 without revealing whether the account exists', async () => {
    const res = await new TestClient().request('/v1/auth/resend-verification', {
      json: { email: uniqueEmail() },
    })
    expect(res.status).toBe(204)
    expect(sentEmails).toHaveLength(0)
  })

  it('does not resend within the cooldown, then invalidates the old link after resending', async () => {
    const { email, user } = await registerUnverified()
    const firstToken = lastEmailToken(email, '/verify-email')
    const resend = () =>
      new TestClient().request('/v1/auth/resend-verification', { json: { email } })

    expect((await resend()).status).toBe(204)
    expect(sentEmails.filter((e) => e.to === email)).toHaveLength(1)

    // Đẩy thời điểm gửi lần trước ra ngoài cooldown
    const { db, close } = testDb()
    try {
      await db
        .update(emailTokens)
        .set({ createdAt: sql`now() - interval '2 minutes'` })
        .where(eq(emailTokens.userId, user.id))
    } finally {
      await close()
    }

    expect((await resend()).status).toBe(204)
    expect(sentEmails.filter((e) => e.to === email)).toHaveLength(2)
    const stale = await new TestClient().request('/v1/auth/verify-email', {
      json: { token: firstToken },
    })
    expect(stale.status).toBe(400)
  })

  it('does not email already verified accounts', async () => {
    const { email } = await registerClient()
    sentEmails.length = 0
    await new TestClient().request('/v1/auth/resend-verification', { json: { email } })
    expect(sentEmails).toHaveLength(0)
  })
})

describe('password reset', () => {
  it('responds 204 for unknown emails without sending anything', async () => {
    const res = await new TestClient().request('/v1/auth/forgot-password', {
      json: { email: uniqueEmail() },
    })
    expect(res.status).toBe(204)
    expect(sentEmails).toHaveLength(0)
  })

  it('resets the password with the emailed link and signs out every session', async () => {
    const { client, email } = await registerClient()
    await new TestClient().request('/v1/auth/forgot-password', { json: { email } })
    const token = lastEmailToken(email, '/reset-password')

    const res = await new TestClient().request('/v1/auth/reset-password', {
      json: { token, password: 'brand-new-password' },
    })
    expect(res.status).toBe(204)

    expect((await client.request('/v1/auth/refresh', { method: 'POST' })).status).toBe(401)
    expect((await login(new TestClient(), email)).status).toBe(401)
    expect((await login(new TestClient(), email, 'brand-new-password')).status).toBe(200)

    const reused = await new TestClient().request('/v1/auth/reset-password', {
      json: { token, password: 'another-password' },
    })
    expect(reused.status).toBe(400)
  })

  it('also verifies the email of an unverified account', async () => {
    const { email } = await registerUnverified()
    await new TestClient().request('/v1/auth/forgot-password', { json: { email } })
    await new TestClient().request('/v1/auth/reset-password', {
      json: { token: lastEmailToken(email, '/reset-password'), password: 'brand-new-password' },
    })
    expect((await login(new TestClient(), email, 'brand-new-password')).status).toBe(200)
  })

  it('does not accept a verification token as a reset token', async () => {
    const { email } = await registerUnverified()
    const res = await new TestClient().request('/v1/auth/reset-password', {
      json: { token: lastEmailToken(email, '/verify-email'), password: 'brand-new-password' },
    })
    expect(res.status).toBe(400)
  })

  it('builds platform-specific password reset URLs and rejects missing MOBILE_PASSWORD_RESET_URL', async () => {
    const baseEnv = {
      APP_URL: 'http://app.test',
      WEB_APP_URL: 'http://web.test',
      MOBILE_PASSWORD_RESET_URL: 'memora://reset-password',
    } as unknown as WorkerEnv

    expect(buildPasswordResetUrl(baseEnv, 'rtok-1', 'web')).toBe(
      'http://web.test/reset-password?token=rtok-1',
    )
    expect(buildPasswordResetUrl(baseEnv, 'rtok-1', 'mobile')).toBe(
      'memora://reset-password?token=rtok-1',
    )

    const fallbackEnv = { APP_URL: 'http://app.test' } as unknown as WorkerEnv
    expect(buildPasswordResetUrl(fallbackEnv, 'rtok-2')).toBe(
      'http://app.test/reset-password?token=rtok-2',
    )
    expect(() => resolvePasswordResetBaseUrl(fallbackEnv, 'mobile')).toThrow(
      'MOBILE_PASSWORD_RESET_URL is not configured',
    )

    // Route returns 500 when mobile platform is requested without MOBILE_PASSWORD_RESET_URL
    const { email } = await registerClient()
    sentEmails.length = 0
    const mobileRes = await new TestClient().request('/v1/auth/forgot-password', {
      json: { email, platform: 'mobile' },
    })
    expect(mobileRes.status).toBe(500)
    expect(await mobileRes.json()).toMatchObject({
      error: { code: 'mobile_password_reset_unavailable' },
    })
    expect(sentEmails).toHaveLength(0)
  })
})
