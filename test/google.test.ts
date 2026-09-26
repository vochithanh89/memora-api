import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { sha256Base64Url } from '../src/lib/tokens'
import { fakeIdToken, mockGoogleToken } from './fakes'
import { PASSWORD, registerClient, registerUnverified, TestClient, uniqueEmail } from './helpers'

type Claims = Record<string, unknown>

const validClaims = (overrides: Claims = {}): Claims => ({
  iss: 'https://accounts.google.com',
  aud: env.GOOGLE_CLIENT_ID,
  exp: Math.floor(Date.now() / 1000) + 3600,
  sub: `google-${crypto.randomUUID()}`,
  email: uniqueEmail(),
  email_verified: true,
  name: 'Google User',
  ...overrides,
})

/** Chạy trọn luồng: /start → (Google) → /callback. Trả về response của callback. */
async function signInWithGoogle(client: TestClient, claims: Claims, query = '') {
  const start = await client.request(`/v1/auth/google/start${query}`)
  expect(start.status).toBe(302)
  const authUrl = new URL(start.headers.get('location')!)
  const state = authUrl.searchParams.get('state')!
  const challenge = authUrl.searchParams.get('code_challenge')!

  let verifierMatched = false
  mockGoogleToken(async (body) => {
    verifierMatched = (await sha256Base64Url(body.get('code_verifier') ?? '')) === challenge
    return Response.json({ id_token: fakeIdToken(claims) })
  })

  const callback = await client.request(
    `/v1/auth/google/callback?code=auth-code&state=${encodeURIComponent(state)}`,
  )
  return { callback, authUrl, verifierMatched: () => verifierMatched }
}

describe('Google sign-in', () => {
  it('redirects to Google with PKCE and the proxied callback URL', async () => {
    const client = new TestClient()
    const res = await client.request('/v1/auth/google/start')
    const url = new URL(res.headers.get('location')!)

    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(url.searchParams.get('client_id')).toBe(env.GOOGLE_CLIENT_ID)
    expect(url.searchParams.get('redirect_uri')).toBe(`${env.APP_URL}/api/v1/auth/google/callback`)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(client.cookies.has('oauth_state')).toBe(true)
  })

  it('creates a verified, password-less account and signs in', async () => {
    const client = new TestClient()
    const claims = validClaims()
    const { callback, verifierMatched } = await signInWithGoogle(
      client,
      claims,
      '?next=%2Fdecks&tz=Asia%2FTokyo',
    )

    expect(callback.status).toBe(302)
    expect(callback.headers.get('location')).toBe(`${env.APP_URL}/decks`)
    expect(verifierMatched()).toBe(true)
    expect(client.cookies.has('oauth_state')).toBe(false)

    const me = (await (await client.request('/v1/me')).json()) as { user: Record<string, unknown> }
    expect(me.user).toMatchObject({
      email: claims.email,
      name: 'Google User',
      timezone: 'Asia/Tokyo',
      hasPassword: false,
      googleLinked: true,
    })
  })

  it('signs the same Google account into the same user next time', async () => {
    const claims = validClaims()
    const first = new TestClient()
    await signInWithGoogle(first, claims)
    const second = new TestClient()
    await signInWithGoogle(second, { ...claims, email: uniqueEmail() })

    const idOf = async (c: TestClient) =>
      ((await (await c.request('/v1/me')).json()) as { user: { id: string } }).user.id
    expect(await idOf(second)).toBe(await idOf(first))
  })

  it('links to an existing verified account and keeps its password', async () => {
    const { email, user } = await registerClient()
    const client = new TestClient()
    await signInWithGoogle(client, validClaims({ email }))

    const me = (await (await client.request('/v1/me')).json()) as { user: Record<string, unknown> }
    expect(me.user).toMatchObject({ id: user.id, googleLinked: true, hasPassword: true })
    const login = await new TestClient().request('/v1/auth/login', {
      json: { email, password: PASSWORD },
    })
    expect(login.status).toBe(200)
  })

  it('removes the password of an unverified account with the same email (pre-hijack)', async () => {
    const { email } = await registerUnverified()
    await signInWithGoogle(new TestClient(), validClaims({ email }))

    const login = await new TestClient().request('/v1/auth/login', {
      json: { email, password: PASSWORD },
    })
    expect(login.status).toBe(401)
  })

  it('lets a Google-only account set its first password without a current password', async () => {
    const client = new TestClient()
    const claims = validClaims()
    await signInWithGoogle(client, claims)

    const res = await client.request('/v1/me/password', { json: { newPassword: 'first-password' } })
    expect(res.status).toBe(204)
    const login = await new TestClient().request('/v1/auth/login', {
      json: { email: claims.email, password: 'first-password' },
    })
    expect(login.status).toBe(200)
  })

  it('redirects back to login on state mismatch, bad claims or unverified Google email', async () => {
    const mismatch = new TestClient()
    await mismatch.request('/v1/auth/google/start')
    const res = await mismatch.request('/v1/auth/google/callback?code=x&state=forged')
    expect(res.headers.get('location')).toBe(`${env.APP_URL}/login?error=google_failed`)

    const wrongAudience = await signInWithGoogle(
      new TestClient(),
      validClaims({ aud: 'other-app' }),
    )
    expect(wrongAudience.callback.headers.get('location')).toBe(
      `${env.APP_URL}/login?error=google_failed`,
    )

    const unverified = await signInWithGoogle(
      new TestClient(),
      validClaims({ email_verified: false }),
    )
    expect(unverified.callback.headers.get('location')).toBe(
      `${env.APP_URL}/login?error=google_email_unverified`,
    )
  })

  it('ignores an unsafe next parameter', async () => {
    const { callback } = await signInWithGoogle(
      new TestClient(),
      validClaims(),
      '?next=%2F%2Fevil.example',
    )
    expect(callback.headers.get('location')).toBe(`${env.APP_URL}/dashboard`)
  })
})
