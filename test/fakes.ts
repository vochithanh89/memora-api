import { vi } from 'vitest'
import { base64UrlEncode } from '../src/lib/tokens'
import { resetGoogleJwksCache } from '../src/services/google'

// Worker chạy chung isolate với test (vitest-pool-workers) nên chặn `fetch` toàn cục là giả lập
// được các dịch vụ bên ngoài: Resend (gửi email), token endpoint của Google và Gemini (F6).

export type SentEmail = { to: string; subject: string; html: string; text: string }
export const sentEmails: SentEmail[] = []

type GoogleTokenHandler = (body: URLSearchParams) => Response | Promise<Response>
let googleTokenHandler: GoogleTokenHandler | null = null

/** Cấu hình phản hồi của `POST https://oauth2.googleapis.com/token` cho test tiếp theo. */
export function mockGoogleToken(handler: GoogleTokenHandler) {
  googleTokenHandler = handler
}

type GoogleJwksHandler = () => Response | Promise<Response>
let googleJwksHandler: GoogleJwksHandler | null = null

/** Cấu hình phản hồi của `GET https://www.googleapis.com/oauth2/v3/certs` cho test tiếp theo. */
export function mockGoogleJwks(handler: GoogleJwksHandler) {
  googleJwksHandler = handler
}

/** Request gửi tới Gemini: header API key + body generateContent */
export type GeminiCall = { url: string; apiKey: string | null; body: GeminiRequestBody }
export type GeminiRequestBody = {
  contents: { parts: { text: string }[] }[]
  generationConfig: Record<string, unknown>
}
export const geminiCalls: GeminiCall[] = []
type GeminiHandler = (call: GeminiCall) => Response | Promise<Response>
let geminiHandler: GeminiHandler | null = null

/** Cấu hình phản hồi của Gemini (`…:generateContent`) cho test tiếp theo. */
export function mockGemini(handler: GeminiHandler) {
  geminiHandler = handler
}

/** Request chấm độ khó (F17): prompt là danh sách "- từ" */
export const isDifficultyCall = (call: GeminiCall) =>
  JSON.stringify(call.body).includes('You rate English vocabulary')

/** Kết quả chấm độ khó giả cho mọi từ trong prompt */
export function difficultyItems(call: GeminiCall, score: number, level: string) {
  const prompt = call.body.contents[0]!.parts[0]!.text
  return prompt
    .split('\n')
    .map((line) => line.replace(/^- /, '').trim())
    .filter(Boolean)
    .map((word) => ({ word, score, level }))
}

/** Phản hồi thành công của Gemini chứa `output` dưới dạng chuỗi JSON (như responseMimeType JSON). */
export function geminiJson(output: unknown) {
  const text = typeof output === 'string' ? output : JSON.stringify(output)
  return Response.json({
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 34 },
  })
}

export function installFetchFakes() {
  const realFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)

    if (request.url === 'https://api.resend.com/emails') {
      const body = (await request.json()) as { to: string[] } & Omit<SentEmail, 'to'>
      sentEmails.push({ to: body.to[0]!, subject: body.subject, html: body.html, text: body.text })
      return Response.json({ id: crypto.randomUUID() })
    }

    if (request.url === 'https://oauth2.googleapis.com/token') {
      if (!googleTokenHandler) return new Response('no handler', { status: 500 })
      return googleTokenHandler(new URLSearchParams(await request.text()))
    }

    if (request.url === 'https://www.googleapis.com/oauth2/v3/certs') {
      if (!googleJwksHandler) return new Response('no jwks handler', { status: 500 })
      return googleJwksHandler()
    }

    if (request.url.startsWith('https://generativelanguage.googleapis.com/')) {
      const call = {
        url: request.url,
        apiKey: request.headers.get('x-goog-api-key'),
        body: (await request.json()) as GeminiRequestBody,
      }
      geminiCalls.push(call)
      if (geminiHandler) return geminiHandler(call)
      // Chấm độ khó (F17) chạy nền sau mỗi lần thêm thẻ: mặc định mọi từ 5 điểm, cấp B1
      if (isDifficultyCall(call)) return geminiJson({ items: difficultyItems(call, 5, 'B1') })
      return new Response('no handler', { status: 500 })
    }

    return realFetch(input, init)
  })
}

export function resetFakes() {
  sentEmails.length = 0
  googleTokenHandler = null
  googleJwksHandler = null
  resetGoogleJwksCache()
  geminiCalls.length = 0
  geminiHandler = null
  vi.restoreAllMocks()
}

/** Lấy token trong link của email gần nhất gửi tới `to` (vd link /verify-email?token=…). */
export function lastEmailToken(to: string, path: '/verify-email' | '/reset-password') {
  const email = [...sentEmails].reverse().find((e) => e.to === to && e.text.includes(path))
  const match = email?.text.match(new RegExp(`${path}\\?token=([^\\s]+)`))
  if (!match) throw new Error(`No ${path} email sent to ${to}`)
  return decodeURIComponent(match[1]!)
}

/** id_token giả của Google (không ký — API không kiểm tra chữ ký, xem services/google.ts). */
export function fakeIdToken(claims: Record<string, unknown>) {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`
}

export type GoogleTestKeyPair = {
  kid: string
  privateKey: CryptoKey
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string; kty: string }
}

/** Tạo cặp khóa RSA RS256 để ký Google ID Token thật trong test. */
export async function createGoogleTestKeyPair(kid = 'test-key-1'): Promise<GoogleTestKeyPair> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair

  const exported = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      ...exported,
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      kid,
    },
  }
}

/** Ký Google ID Token bằng khóa RS256 thật cho `POST /v1/auth/mobile/google`. */
export async function signGoogleIdToken(
  claims: Record<string, unknown>,
  keyPair: GoogleTestKeyPair,
  headerOverrides: Record<string, unknown> = {},
): Promise<string> {
  const encodeJson = (value: unknown) =>
    base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)))
  const header = encodeJson({ alg: 'RS256', typ: 'JWT', kid: keyPair.kid, ...headerOverrides })
  const payload = encodeJson(claims)
  const signingInput = `${header}.${payload}`
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`
}
