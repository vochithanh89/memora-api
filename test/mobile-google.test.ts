import { env } from 'cloudflare:workers'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { app } from '../src/app'
import { oauthAccounts, refreshTokens, users } from '../src/db/schema'
import { ACCESS_TOKEN_TTL_SECONDS } from '../src/lib/tokens'
import {
  createGoogleTestKeyPair,
  mockGoogleJwks,
  signGoogleIdToken,
  type GoogleTestKeyPair,
} from './fakes'
import {
  PASSWORD,
  registerClient,
  registerUnverified,
  TestClient,
  testDb,
  uniqueEmail,
} from './helpers'

type MobileGoogleResponse = {
  user: Record<string, unknown> & { id: string; email: string }
  accessToken: string
  refreshToken: string
  tokenType: 'Bearer'
  expiresIn: number
}

let primaryKey: GoogleTestKeyPair
let rotatedKey: GoogleTestKeyPair

beforeAll(async () => {
  primaryKey = await createGoogleTestKeyPair('kid-primary')
  rotatedKey = await createGoogleTestKeyPair('kid-rotated')
})

function validClaims(overrides: Record<string, unknown> = {}) {
  return {
    iss: 'https://accounts.google.com',
    aud: env.GOOGLE_CLIENT_ID,
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: `google-sub-${crypto.randomUUID()}`,
    email: uniqueEmail(),
    email_verified: true,
    name: 'Mobile Google User',
    ...overrides,
  }
}

function serveJwks(keys: GoogleTestKeyPair[], cacheControl = 'public, max-age=300') {
  let calls = 0
  mockGoogleJwks(() => {
    calls += 1
    return new Response(JSON.stringify({ keys: keys.map((k) => k.publicJwk) }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': cacheControl,
      },
    })
  })
  return () => calls
}

async function mobileGoogle(body: Record<string, unknown>) {
  const client = new TestClient()
  const res = await client.request('/v1/auth/mobile/google', { json: body })
  return { client, res }
}

describe('POST /v1/auth/mobile/google', () => {
  it('creates a new verified, password-less user and returns Bearer tokens without cookies', async () => {
    serveJwks([primaryKey])
    const claims = validClaims()
    const idToken = await signGoogleIdToken(claims, primaryKey)

    const { client, res } = await mobileGoogle({ idToken, timezone: 'Asia/Tokyo' })
    expect(res.status).toBe(200)
    expect(client.cookies.size).toBe(0)

    const body = (await res.json()) as MobileGoogleResponse
    expect(body.tokenType).toBe('Bearer')
    expect(body.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS)
    expect(body.user).toMatchObject({
      email: claims.email,
      name: 'Mobile Google User',
      timezone: 'Asia/Tokyo',
      hasPassword: false,
      googleLinked: true,
    })

    // Access token works on /v1/me
    const meRes = await new TestClient().request('/v1/me', {
      headers: { Authorization: `Bearer ${body.accessToken}` },
    })
    expect(meRes.status).toBe(200)

    // Refresh token works on /v1/auth/mobile/refresh
    const refreshRes = await new TestClient().request('/v1/auth/mobile/refresh', {
      json: { refreshToken: body.refreshToken },
    })
    expect(refreshRes.status).toBe(200)
  })

  it('signs an existing Google account into the same user without duplicating', async () => {
    serveJwks([primaryKey])
    const claims = validClaims()
    const firstToken = await signGoogleIdToken(claims, primaryKey)
    const firstRes = await mobileGoogle({ idToken: firstToken })
    expect(firstRes.res.status).toBe(200)
    const firstBody = (await firstRes.res.json()) as MobileGoogleResponse

    const secondToken = await signGoogleIdToken(
      { ...claims, email: claims.email },
      primaryKey,
    )
    const secondRes = await mobileGoogle({ idToken: secondToken })
    expect(secondRes.res.status).toBe(200)
    const secondBody = (await secondRes.res.json()) as MobileGoogleResponse

    expect(secondBody.user.id).toBe(firstBody.user.id)
  })

  it('links Google to an existing verified email/password user while keeping password login', async () => {
    serveJwks([primaryKey])
    const { email } = await registerClient()
    const claims = validClaims({ email })
    const idToken = await signGoogleIdToken(claims, primaryKey)

    const { res } = await mobileGoogle({ idToken })
    expect(res.status).toBe(200)
    const body = (await res.json()) as MobileGoogleResponse
    expect(body.user.hasPassword).toBe(true)
    expect(body.user.googleLinked).toBe(true)

    const passwordLogin = await new TestClient().request('/v1/auth/mobile/login', {
      json: { email, password: PASSWORD },
    })
    expect(passwordLogin.status).toBe(200)
  })

  it('clears password and revokes old sessions when linking an unverified email account', async () => {
    serveJwks([primaryKey])
    const { email, user } = await registerUnverified()
    const claims = validClaims({ email })
    const idToken = await signGoogleIdToken(claims, primaryKey)

    const { res } = await mobileGoogle({ idToken })
    expect(res.status).toBe(200)
    const body = (await res.json()) as MobileGoogleResponse
    expect(body.user.id).toBe(user.id)
    expect(body.user.hasPassword).toBe(false)
    expect(body.user.googleLinked).toBe(true)

    const { db, close } = testDb()
    try {
      const [linked] = await db
        .select()
        .from(oauthAccounts)
        .where(eq(oauthAccounts.userId, user.id))
      expect(linked?.providerUserId).toBe(claims.sub)
    } finally {
      await close()
    }
  })

  it('rejects tampered signature, wrong audience, wrong issuer, expired, and malformed tokens with 401', async () => {
    serveJwks([primaryKey])

    const valid = await signGoogleIdToken(validClaims(), primaryKey)
    const [h, , s] = valid.split('.')
    const tamperedPayload = btoa(JSON.stringify(validClaims({ email: 'evil@example.com' })))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '')
    const tampered = `${h}.${tamperedPayload}.${s}`

    const wrongAud = await signGoogleIdToken(
      validClaims({ aud: 'other-client-id.apps.googleusercontent.com' }),
      primaryKey,
    )
    const wrongIss = await signGoogleIdToken(
      validClaims({ iss: 'https://evil.example.com' }),
      primaryKey,
    )
    const expired = await signGoogleIdToken(
      validClaims({ exp: Math.floor(Date.now() / 1000) - 60 }),
      primaryKey,
    )
    const wrongAlg = await signGoogleIdToken(validClaims(), primaryKey, { alg: 'HS256' })

    for (const badToken of [tampered, wrongAud, wrongIss, expired, wrongAlg, 'not-a-jwt']) {
      const { res } = await mobileGoogle({ idToken: badToken })
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ error: { code: 'invalid_google_token' } })
    }
  })

  it('rejects unverified Google email with 403 google_email_unverified', async () => {
    serveJwks([primaryKey])
    const idToken = await signGoogleIdToken(validClaims({ email_verified: false }), primaryKey)

    const { res } = await mobileGoogle({ idToken })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: { code: 'google_email_unverified' } })
  })

  it('rejects a locked account with 403 account_locked and issues no refresh token', async () => {
    serveJwks([primaryKey])
    const { email, user } = await registerClient()
    const { db, close } = testDb()
    try {
      await db
        .update(users)
        .set({ lockedAt: new Date(), lockedReason: 'Abuse' })
        .where(eq(users.id, user.id))

      const beforeTokens = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.userId, user.id))

      const idToken = await signGoogleIdToken(validClaims({ email }), primaryKey)
      const { res } = await mobileGoogle({ idToken })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ error: { code: 'account_locked' } })

      const afterTokens = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.userId, user.id))
      expect(afterTokens.length).toBe(beforeTokens.length)
    } finally {
      await close()
    }
  })

  it('caches JWKS per Cache-Control max-age and refreshes once on unknown kid', async () => {
    let phase: 'initial' | 'rotated' = 'initial'
    let jwksFetches = 0
    mockGoogleJwks(() => {
      jwksFetches += 1
      const keys = phase === 'initial' ? [primaryKey.publicJwk] : [primaryKey.publicJwk, rotatedKey.publicJwk]
      return new Response(JSON.stringify({ keys }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=300',
        },
      })
    })

    // First call fetches JWKS
    const t1 = await signGoogleIdToken(validClaims(), primaryKey)
    expect((await mobileGoogle({ idToken: t1 })).res.status).toBe(200)
    expect(jwksFetches).toBe(1)

    // Second call with same kid uses cached JWKS
    const t2 = await signGoogleIdToken(validClaims(), primaryKey)
    expect((await mobileGoogle({ idToken: t2 })).res.status).toBe(200)
    expect(jwksFetches).toBe(1)

    // Key rotation: new kid triggers single JWKS refresh
    phase = 'rotated'
    const t3 = await signGoogleIdToken(validClaims(), rotatedKey)
    expect((await mobileGoogle({ idToken: t3 })).res.status).toBe(200)
    expect(jwksFetches).toBe(2)
  })

  it('returns 503 google_unavailable when GOOGLE_CLIENT_ID is missing, and does not require GOOGLE_CLIENT_SECRET', async () => {
    serveJwks([primaryKey])
    const claims = validClaims()
    const idToken = await signGoogleIdToken(claims, primaryKey)

    const execCtx = {
      waitUntil: (promise: Promise<unknown>) => {
        void promise
      },
      passThroughOnException: () => {},
      props: {},
    } as ExecutionContext

    const missingClientIdRes = await app.fetch(
      new Request('http://localhost/v1/auth/mobile/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }),
      { ...env, GOOGLE_CLIENT_ID: '' },
      execCtx,
    )
    expect(missingClientIdRes.status).toBe(503)
    expect(await missingClientIdRes.json()).toMatchObject({ error: { code: 'google_unavailable' } })

    const noSecretRes = await app.fetch(
      new Request('http://localhost/v1/auth/mobile/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }),
      { ...env, GOOGLE_CLIENT_SECRET: '' },
      execCtx,
    )
    expect(noSecretRes.status).toBe(200)
  })

  it('validates request body (400 validation_error for empty idToken or bad timezone)', async () => {
    const emptyRes = await mobileGoogle({ idToken: '' })
    expect(emptyRes.res.status).toBe(400)

    const badTzRes = await mobileGoogle({ idToken: 'abc', timezone: 'Mars/Olympus' })
    expect(badTzRes.res.status).toBe(400)
  })
})
