import { Hono } from 'hono'
import type { AppEnv } from '../env'
import { setAuthCookies, setOAuthCookie, takeOAuthCookie } from '../lib/cookies'
import { AppError } from '../lib/errors'
import { safeNextPath } from '../lib/redirect'
import { timezoneSchema } from '../lib/schemas'
import { generateToken, sha256Base64Url } from '../lib/tokens'
import { issueSession } from '../services/auth'
import {
  exchangeGoogleCode,
  GoogleAuthError,
  googleAuthorizationUrl,
  signInWithGoogle,
} from '../services/google'

/**
 * Đăng nhập Google (OAuth 2.0 authorization code + PKCE). Trình duyệt được điều hướng thẳng
 * tới các route này qua proxy `/api/...` của frontend, nên lỗi được báo bằng redirect về
 * trang `/login?error=<code>` thay vì JSON.
 */
export const googleRoutes = new Hono<AppEnv>()
  .get('/start', async (c) => {
    const loginUrl = (error: string) => `${c.env.APP_URL}/login?error=${error}`
    if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) {
      return c.redirect(loginUrl('google_unavailable'))
    }

    const tz = c.req.query('tz')
    const state = generateToken()
    const codeVerifier = generateToken()
    setOAuthCookie(c, {
      state,
      codeVerifier,
      next: safeNextPath(c.req.query('next')),
      timezone: tz && timezoneSchema.safeParse(tz).success ? tz : undefined,
    })
    const codeChallenge = await sha256Base64Url(codeVerifier)
    return c.redirect(googleAuthorizationUrl(c.env, { state, codeChallenge }))
  })
  .get('/callback', async (c) => {
    const saved = takeOAuthCookie(c)
    const loginUrl = (error: string) => `${c.env.APP_URL}/login?error=${error}`
    const { code, state, error } = c.req.query()

    // Người dùng bấm "Hủy" trên màn hình của Google
    if (error === 'access_denied') return c.redirect(`${c.env.APP_URL}/login`)
    if (!saved || !code || !state || state !== saved.state) {
      return c.redirect(loginUrl('google_failed'))
    }

    try {
      const profile = await exchangeGoogleCode(c.env, code, saved.codeVerifier)
      const user = await signInWithGoogle(c.var.db, profile, saved.timezone)
      setAuthCookies(c, await issueSession(c.var.db, user.id, c.env.JWT_SECRET))
      return c.redirect(`${c.env.APP_URL}${saved.next}`)
    } catch (err) {
      if (err instanceof AppError && err.code === 'account_locked') {
        return c.redirect(loginUrl(err.code))
      }
      if (err instanceof GoogleAuthError) {
        console.warn({ requestId: c.var.requestId, message: err.message })
        return c.redirect(loginUrl(err.code))
      }
      throw err
    }
  })
