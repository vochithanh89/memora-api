import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { oauthAccounts, users } from '../db/schema'
import { base64UrlDecode } from '../lib/tokens'
import { abGroupFor, revokeAllSessions } from './auth'
import { getUserById, type PublicUser } from './users'

// OpenID Connect của Google: https://developers.google.com/identity/openid-connect/openid-connect
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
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

  const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload))) as {
    iss?: string
    aud?: string
    exp?: number
    sub?: string
    email?: string
    email_verified?: boolean
    name?: string
  }
  if (
    !claims.iss ||
    !ISSUERS.has(claims.iss) ||
    claims.aud !== env.GOOGLE_CLIENT_ID ||
    !claims.exp ||
    claims.exp * 1000 < Date.now() ||
    !claims.sub ||
    !claims.email
  ) {
    throw new GoogleAuthError('google_failed', 'Invalid id_token claims')
  }
  if (!claims.email_verified) {
    throw new GoogleAuthError('google_email_unverified', 'Google email is not verified')
  }

  const email = claims.email.trim().toLowerCase()
  return { sub: claims.sub, email, name: claims.name?.trim() || email.split('@')[0]! }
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
