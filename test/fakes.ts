import { vi } from 'vitest'

// Worker chạy chung isolate với test (vitest-pool-workers) nên chặn `fetch` toàn cục là giả lập
// được các dịch vụ bên ngoài: Resend (gửi email) và token endpoint của Google.

export type SentEmail = { to: string; subject: string; html: string; text: string }
export const sentEmails: SentEmail[] = []

type GoogleTokenHandler = (body: URLSearchParams) => Response | Promise<Response>
let googleTokenHandler: GoogleTokenHandler | null = null

/** Cấu hình phản hồi của `POST https://oauth2.googleapis.com/token` cho test tiếp theo. */
export function mockGoogleToken(handler: GoogleTokenHandler) {
  googleTokenHandler = handler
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

    return realFetch(input, init)
  })
}

export function resetFakes() {
  sentEmails.length = 0
  googleTokenHandler = null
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
