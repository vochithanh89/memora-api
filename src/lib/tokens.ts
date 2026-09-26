import { sign, verify } from 'hono/jwt'

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60

export async function signAccessToken(userId: string, secret: string, now = Date.now()) {
  const iat = Math.floor(now / 1000)
  return sign({ sub: userId, iat, exp: iat + ACCESS_TOKEN_TTL_SECONDS }, secret, 'HS256')
}

/** Trả về userId nếu token hợp lệ và chưa hết hạn, ngược lại `null`. */
export async function verifyAccessToken(token: string, secret: string): Promise<string | null> {
  try {
    const payload = await verify(token, secret, 'HS256')
    return typeof payload.sub === 'string' ? payload.sub : null
  } catch {
    return null
  }
}

export function base64UrlEncode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

export function base64UrlDecode(value: string) {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), (c) =>
    c.charCodeAt(0),
  )
}

/**
 * Chuỗi ngẫu nhiên 256 bit, an toàn cho URL. Dùng cho refresh token, token trong email,
 * state / PKCE của OAuth. DB chỉ lưu sha256 của nó.
 */
export function generateToken() {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)))
}

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function sha256Base64Url(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return base64UrlEncode(new Uint8Array(digest))
}
