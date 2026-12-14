import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { oauthAccounts, users } from '../db/schema'
import { AppError } from '../lib/errors'
import { base64UrlDecode } from '../lib/tokens'
import { abGroupFor, revokeAllSessions } from './auth'
import { getUserById, type PublicUser } from './users'

// OpenID Connect của Google: https://developers.google.com/identity/openid-connect/openid-connect
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const JWKS_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/certs'
const DEFAULT_JWKS_TTL_MS = 5 * 60 * 1000
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com'])
const PROVIDER = 'google'

export class GoogleAuthError extends Error {
  constructor(
    /** Mã lỗi trả về trang /login?error=… */
    public readonly code: 'google_failed' | 'google_email_unverified',
    message: string,
  ) {
    super(message)
  }
}

export type GoogleProfile = { sub: string; email: string; name: string }

type GoogleTokenClaims = {
  iss?: string
  aud?: string
  exp?: number
  sub?: string
  email?: string
  email_verified?: boolean
  name?: string
}

type GoogleJwk = JsonWebKey & { kid?: string; kty?: string; alg?: string; use?: string }

let jwksCache: { keys: GoogleJwk[]; expiresAt: number } | null = null

export function resetGoogleJwksCache() {
  jwksCache = null
}

function parseMaxAgeMs(cacheControl: string | null): number {
  const match = cacheControl?.match(/max-age=(\d+)/i)
  if (!match) return DEFAULT_JWKS_TTL_MS
  const seconds = Number(match[1])
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_JWKS_TTL_MS
}

async function fetchGoogleJwks(forceRefresh = false): Promise<GoogleJwk[]> {
  if (!forceRefresh && jwksCache && jwksCache.expiresAt > Date.now()) {
    return jwksCache.keys
  }
  const res = await fetch(JWKS_ENDPOINT)
  if (!res.ok) {
    throw new GoogleAuthError('google_failed', `Failed to fetch Google JWKS: ${res.status}`)
  }
  const body = (await res.json()) as { keys?: GoogleJwk[] }
  if (!Array.isArray(body.keys)) {
    throw new GoogleAuthError('google_failed', 'Invalid Google JWKS response')
  }
  jwksCache = {
    keys: body.keys,
    expiresAt: Date.now() + parseMaxAgeMs(res.headers.get('cache-control')),
  }
  return jwksCache.keys
}

async function findGoogleJwk(kid: string): Promise<GoogleJwk | null> {
  const matchKey = (keys: GoogleJwk[]) =>
    keys.find((key) => key.kid === kid && key.kty === 'RSA') ?? null

  const cached = matchKey(await fetchGoogleJwks(false))
  if (cached) return cached
  return matchKey(await fetchGoogleJwks(true))
}

function extractGoogleProfile(claims: GoogleTokenClaims, expectedClientId: string): GoogleProfile {
  if (
    !claims.iss ||
    !ISSUERS.has(claims.iss) ||
    claims.aud !== expectedClientId ||
    typeof claims.exp !== 'number' ||
    claims.exp * 1000 <= Date.now() ||
    !claims.sub ||
    !claims.email
  ) {
    throw new GoogleAuthError('google_failed', 'Invalid id_token claims')
  }
  if (claims.email_verified !== true) {
    throw new GoogleAuthError('google_email_unverified', 'Google email is not verified')
  }

  const email = claims.email.trim().toLowerCase()
  return { sub: claims.sub, email, name: claims.name?.trim() || email.split('@')[0]! }
}

/** Redirect URI đi qua proxy của frontend để cookie được đặt đúng origin. */
export const googleRedirectUri = (env: Env) => `${env.APP_URL}/api/v1/auth/google/callback`

export function googleAuthorizationUrl(env: Env, params: { state: string; codeChallenge: string }) {
  const url = new URL(AUTH_ENDPOINT)
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirectUri(env),
    response_type: 'code',
    scope: 'openid email profile',
    state: params.state,
    code_challenge: params.codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString()
  return url.toString()
}

/**
 * Đổi authorization code lấy id_token rồi đọc thông tin user.
 * id_token nhận trực tiếp từ token endpoint của Google qua TLS nên theo OIDC Core §3.1.3.7
 * không cần kiểm tra chữ ký; vẫn kiểm tra iss / aud / exp.
 */
export async function exchangeGoogleCode(
  env: Env,
  code: string,
  codeVerifier: string,
): Promise<GoogleProfile> {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      code_verifier: codeVerifier,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: googleRedirectUri(env),
      grant_type: 'authorization_code',
    }),
  })
  if (!res.ok) throw new GoogleAuthError('google_failed', `Token exchange failed: ${res.status}`)

  const { id_token: idToken } = (await res.json()) as { id_token?: string }
  const payload = idToken?.split('.')[1]
  if (!payload) throw new GoogleAuthError('google_failed', 'Missing id_token')

  const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload))) as GoogleTokenClaims
  return extractGoogleProfile(claims, env.GOOGLE_CLIENT_ID)
}

/**
 * Xác minh Google ID Token do Mobile gửi lên bằng chữ ký RS256 (Google JWKS) và claims OIDC.
 * Không cần GOOGLE_CLIENT_SECRET; audience phải khớp GOOGLE_CLIENT_ID (Web Client ID).
 */
export async function verifyGoogleIdToken(env: Env, idToken: string): Promise<GoogleProfile> {
  if (!env.GOOGLE_CLIENT_ID) {
    throw new AppError(503, 'google_unavailable', 'Google Sign-In is not configured')
  }

  const parts = idToken.split('.')
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new GoogleAuthError('google_failed', 'Malformed id_token')
  }

  let header: { alg?: string; kid?: string }
  let claims: GoogleTokenClaims
  let signatureBytes: Uint8Array
  try {
    const decoder = new TextDecoder()
    header = JSON.parse(decoder.decode(base64UrlDecode(parts[0]))) as { alg?: string; kid?: string }
    claims = JSON.parse(decoder.decode(base64UrlDecode(parts[1]))) as GoogleTokenClaims
    signatureBytes = base64UrlDecode(parts[2])
  } catch {
    throw new GoogleAuthError('google_failed', 'Invalid id_token encoding')
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw new GoogleAuthError('google_failed', 'Invalid id_token header')
  }

  const jwk = await findGoogleJwk(header.kid)
  if (!jwk) {
    throw new GoogleAuthError('google_failed', 'Unknown Google signing key')
  }

  let verified: boolean
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signatureBytes, signingInput)
  } catch {
    throw new GoogleAuthError('google_failed', 'Invalid id_token signature')
  }
  if (!verified) {
    throw new GoogleAuthError('google_failed', 'Invalid id_token signature')
  }

  return extractGoogleProfile(claims, env.GOOGLE_CLIENT_ID)
}

/**
 * Tìm hoặc tạo user từ tài khoản Google:
 * 1. Đã liên kết (theo `sub`) → dùng user đó.
 * 2. Có user trùng email → liên kết. Nếu user đó chưa xác thực email thì xóa mật khẩu và phiên
 *    cũ: có thể ai đó đã đăng ký trước bằng email của người khác (pre-account hijacking).
 * 3. Chưa có → tạo user mới đã xác thực email, chưa có mật khẩu.
 */
export async function signInWithGoogle(
  db: Db,
  profile: GoogleProfile,
  timezone?: string,
): Promise<PublicUser> {
  const userId = await db.transaction(async (tx) => {
    const [linked] = await tx
      .select({ userId: oauthAccounts.userId })
      .from(oauthAccounts)
      .where(
        and(eq(oauthAccounts.provider, PROVIDER), eq(oauthAccounts.providerUserId, profile.sub)),
      )
    if (linked) return linked.userId

    const [existing] = await tx
      .select({ id: users.id, emailVerifiedAt: users.emailVerifiedAt })
      .from(users)
      .where(eq(users.email, profile.email))

    let id: string
    if (existing) {
      id = existing.id
      if (!existing.emailVerifiedAt) {
        await tx
          .update(users)
          .set({ passwordHash: null, emailVerifiedAt: new Date() })
          .where(eq(users.id, id))
        await revokeAllSessions(tx, id)
      }
    } else {
      id = crypto.randomUUID()
      await tx.insert(users).values({
        id,
        email: profile.email,
        name: profile.name,
        passwordHash: null,
        emailVerifiedAt: new Date(),
        ...(timezone ? { timezone } : {}),
        abGroup: abGroupFor(id),
      })
    }

    await tx.insert(oauthAccounts).values({
      userId: id,
      provider: PROVIDER,
      providerUserId: profile.sub,
      email: profile.email,
    })
    return id
  })

  const user = await getUserById(db, userId)
  if (!user) throw new GoogleAuthError('google_failed', 'User disappeared after sign-in')
  return user
}
