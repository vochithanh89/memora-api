import { env } from 'cloudflare:workers'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { refreshTokens, users } from '../src/db/schema'
import { ACCESS_TOKEN_TTL_SECONDS, sha256Hex, signAccessToken } from '../src/lib/tokens'
import { PASSWORD, registerClient, TestClient, testDb, uniqueEmail } from './helpers'

type MobileLoginResponse = {
  user: { id: string; email: string; role: 'user' | 'admin' }
  accessToken: string
  refreshToken: string
  tokenType: 'Bearer'
  expiresIn: number
}

type MobileRefreshResponse = {
  accessToken: string
  refreshToken: string
  tokenType: 'Bearer'
  expiresIn: number
}

async function mobileLogin(email: string, password = PASSWORD) {
  const client = new TestClient()
  const res = await client.request('/v1/auth/mobile/login', {
    json: { email, password },
  })
  return { client, res }
}

describe('Mobile Authentication (/v1/auth/mobile/*)', () => {
  it('1. logs in successfully and returns JSON tokens without setting cookies', async () => {
    const { email } = await registerClient()
    const { client, res } = await mobileLogin(email)

    expect(res.status).toBe(200)
    expect(client.cookies.size).toBe(0)
    const body = (await res.json()) as MobileLoginResponse
    expect(body.tokenType).toBe('Bearer')
    expect(body.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS)
    expect(typeof body.accessToken).toBe('string')
    expect(typeof body.refreshToken).toBe('string')
    expect(body.user.email).toBe(email)
    expect(body.user).not.toHaveProperty('passwordHash')
  })

  it('2 & 3. rejects wrong password and unknown email with 401 invalid_credentials', async () => {
    const { email } = await registerClient()
    const wrong = await mobileLogin(email, 'wrong-password')
    const unknown = await mobileLogin(uniqueEmail(), PASSWORD)

    for (const { res } of [wrong, unknown]) {
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ error: { code: 'invalid_credentials' } })
    }
  })

  it('4. refreshes with a valid refreshToken and rotates it', async () => {
    const { email } = await registerClient()
    const { res: loginRes } = await mobileLogin(email)
    const { refreshToken } = (await loginRes.json()) as MobileLoginResponse

    const res = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as MobileRefreshResponse
    expect(body.tokenType).toBe('Bearer')
    expect(body.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS)
    expect(body.refreshToken).not.toBe(refreshToken)

    // New access token works on /v1/me
    const meRes = await new TestClient().request('/v1/me', {
      headers: { Authorization: `Bearer ${body.accessToken}` },
    })
    expect(meRes.status).toBe(200)
  })

  it('4b. returns 409 refresh_in_progress for a token rotated moments ago, keeping the session', async () => {
    const { email } = await registerClient()
    const { res: loginRes } = await mobileLogin(email)
    const { refreshToken } = (await loginRes.json()) as MobileLoginResponse

    const first = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken },
    })
    expect(first.status).toBe(200)
    const { refreshToken: newRefresh } = (await first.json()) as MobileRefreshResponse

    // Request song song dùng cùng token cũ, vẫn trong thời gian grace
    const second = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken },
    })
    expect(second.status).toBe(409)
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe(
      'refresh_in_progress',
    )

    // Không bị coi là dùng lại token: phiên mới vẫn refresh được
    const third = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: newRefresh },
    })
    expect(third.status).toBe(200)
  })

  it('5.rejects an expired refreshToken with 401', async () => {
    const { email } = await registerClient()
    const { res: loginRes } = await mobileLogin(email)
    const { refreshToken } = (await loginRes.json()) as MobileLoginResponse

    const { db, close } = testDb()
    try {
      await db
        .update(refreshTokens)
        .set({ expiresAt: sql`now() - interval '1 minute'` })
        .where(eq(refreshTokens.tokenHash, await sha256Hex(refreshToken)))
    } finally {
      await close()
    }

    const res = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken },
    })
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_refresh_token' } })
  })

  it('6. rejects an invalid refreshToken with 401', async () => {
    const res = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: 'non-existent-token-value' },
    })
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_refresh_token' } })
  })

  it('7. rejects a revoked/reused refreshToken and revokes all sessions on reuse', async () => {
    const { email } = await registerClient()
    const { res: loginRes } = await mobileLogin(email)
    const { refreshToken: oldRefresh } = (await loginRes.json()) as MobileLoginResponse

    const rotateRes = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: oldRefresh },
    })
    expect(rotateRes.status).toBe(200)
    const { refreshToken: newRefresh } = (await rotateRes.json()) as MobileRefreshResponse

    // Push rotatedAt past reuse grace window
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

    const replayRes = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: oldRefresh },
    })
    expect(replayRes.status).toBe(401)

    // Legitimate rotated token is also revoked due to reuse detection
    const ownerRes = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: newRefresh },
    })
    expect(ownerRes.status).toBe(401)
  })

  it('8 & 9. logs out current mobile session without affecting other sessions', async () => {
    const { email } = await registerClient()
    const session1 = (await (await mobileLogin(email)).res.json()) as MobileLoginResponse
    const session2 = (await (await mobileLogin(email)).res.json()) as MobileLoginResponse

    const logoutRes = await new TestClient().request('/v1/auth/mobile/logout', {
      json: { refreshToken: session1.refreshToken },
    })
    expect(logoutRes.status).toBe(204)

    // Revoked refresh token cannot be used
    const refresh1 = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: session1.refreshToken },
    })
    expect(refresh1.status).toBe(401)

    // Stateless JWT accessToken remains valid until 15m exp unless account is locked
    const meAfterLogout = await new TestClient().request('/v1/me', {
      headers: { Authorization: `Bearer ${session1.accessToken}` },
    })
    expect(meAfterLogout.status).toBe(200)

    // Other device session remains active
    const refresh2 = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: session2.refreshToken },
    })
    expect(refresh2.status).toBe(200)
  })

  it('10. authenticates /v1/me with Bearer token and does not fall back to cookie if Bearer is invalid', async () => {
    const { client, email } = await registerClient()
    const { accessToken } = (await (await mobileLogin(email)).res.json()) as MobileLoginResponse

    const okRes = await new TestClient().request('/v1/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    expect(okRes.status).toBe(200)

    const okBody = (await okRes.json()) as {
      user: { id: string; email: string }
    }

    expect(okBody).toMatchObject({ user: { email } })

    // Invalid Bearer header must fail with 401 even if a valid cookie is also present
    const badBearerWithCookie = await client.request('/v1/me', {
      headers: { Authorization: 'Bearer invalid.jwt.token' },
    })
    expect(badBearerWithCookie.status).toBe(401)

    // Expired Bearer token fails with 401
    const expiredToken = await signAccessToken(
      okBody.user.id,
      env.JWT_SECRET,
      Date.now() - 60 * 60 * 1000,
    )
    const expiredRes = await new TestClient().request('/v1/me', {
      headers: { Authorization: `Bearer ${expiredToken}` },
    })
    expect(expiredRes.status).toBe(401)
  })

  it('11 & 12. enforces admin role on Bearer-authenticated requests', async () => {
    const { email, user } = await registerClient()
    const userTokens = (await (await mobileLogin(email)).res.json()) as MobileLoginResponse

    // Standard user gets 403 on admin endpoint
    const userAdminRes = await new TestClient().request('/v1/admin/overview', {
      headers: { Authorization: `Bearer ${userTokens.accessToken}` },
    })
    expect(userAdminRes.status).toBe(403)

    // Promote user to admin
    const { db, close } = testDb()
    try {
      await db.update(users).set({ role: 'admin' }).where(eq(users.id, user.id))
    } finally {
      await close()
    }

    const adminAdminRes = await new TestClient().request('/v1/admin/overview', {
      headers: { Authorization: `Bearer ${userTokens.accessToken}` },
    })
    expect(adminAdminRes.status).toBe(200)
  })
})

describe('Web Cookie Auth Regression', () => {
  it('preserves cookie login, /v1/me, refresh, and logout', async () => {
    const { email } = await registerClient()
    const webClient = new TestClient()

    const loginRes = await webClient.request('/v1/auth/login', {
      json: { email, password: PASSWORD },
    })
    expect(loginRes.status).toBe(200)
    expect(webClient.cookies.has('access_token')).toBe(true)
    expect(webClient.cookies.has('refresh_token')).toBe(true)

    expect((await webClient.request('/v1/me')).status).toBe(200)
    expect((await webClient.request('/v1/auth/refresh', { method: 'POST' })).status).toBe(204)
    expect((await webClient.request('/v1/auth/logout', { method: 'POST' })).status).toBe(204)
    expect(webClient.cookies.size).toBe(0)
  })
})
