import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { CookieOptions } from 'hono/utils/cookie'
import type { AppEnv } from '../env'
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS } from './tokens'

export const ACCESS_COOKIE = 'access_token'
export const REFRESH_COOKIE = 'refresh_token'

// Path=/ vì trình duyệt thấy API dưới prefix `/api` của frontend (proxy cùng origin),
// API không biết prefix đó nên không giới hạn path được.
function baseOptions(c: Context<AppEnv>): CookieOptions {
  return {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: c.env.APP_ENV !== 'development' && c.env.APP_ENV !== 'test',
  }
}

export function setAuthCookies(
  c: Context<AppEnv>,
  tokens: { accessToken: string; refreshToken: string },
) {
  const base = baseOptions(c)
  setCookie(c, ACCESS_COOKIE, tokens.accessToken, { ...base, maxAge: ACCESS_TOKEN_TTL_SECONDS })
  setCookie(c, REFRESH_COOKIE, tokens.refreshToken, { ...base, maxAge: REFRESH_TOKEN_TTL_SECONDS })
}

export function clearAuthCookies(c: Context<AppEnv>) {
  const base = baseOptions(c)
  deleteCookie(c, ACCESS_COOKIE, base)
  deleteCookie(c, REFRESH_COOKIE, base)
}

export const getAccessToken = (c: Context<AppEnv>) => getCookie(c, ACCESS_COOKIE)
export const getRefreshToken = (c: Context<AppEnv>) => getCookie(c, REFRESH_COOKIE)

// --- OAuth: lưu state + PKCE verifier giữa lúc chuyển sang Google và lúc quay về ---

export const OAUTH_COOKIE = 'oauth_state'
const OAUTH_COOKIE_TTL_SECONDS = 10 * 60

export type OAuthState = { state: string; codeVerifier: string; next: string; timezone?: string }

export function setOAuthCookie(c: Context<AppEnv>, value: OAuthState) {
  // SameSite=Lax vẫn được gửi khi Google redirect về (điều hướng GET cấp cao nhất).
  setCookie(c, OAUTH_COOKIE, btoa(JSON.stringify(value)), {
    ...baseOptions(c),
    maxAge: OAUTH_COOKIE_TTL_SECONDS,
  })
}

/** Đọc rồi xóa cookie (chỉ dùng được một lần). */
export function takeOAuthCookie(c: Context<AppEnv>): OAuthState | null {
  const raw = getCookie(c, OAUTH_COOKIE)
  deleteCookie(c, OAUTH_COOKIE, baseOptions(c))
  if (!raw) return null
  try {
    const value = JSON.parse(atob(raw)) as Partial<OAuthState>
    if (typeof value.state !== 'string' || typeof value.codeVerifier !== 'string') return null
    return {
      state: value.state,
      codeVerifier: value.codeVerifier,
      next: typeof value.next === 'string' ? value.next : '/dashboard',
      timezone: typeof value.timezone === 'string' ? value.timezone : undefined,
    }
  } catch {
    return null
  }
}
