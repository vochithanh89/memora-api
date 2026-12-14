import { env, exports } from 'cloudflare:workers'
import { createDb } from '../src/db/client'
import { lastEmailToken } from './fakes'

/**
 * Client giả lập trình duyệt: tự lưu cookie từ `Set-Cookie` và gửi lại ở request sau.
 * Mỗi client có IP riêng để không đụng rate limit của nhau.
 */
export class TestClient {
  readonly cookies = new Map<string, string>()

  constructor(readonly ip = `10.${rand()}.${rand()}.${rand()}`) {}

  async request(
    path: string,
    init: { method?: string; json?: unknown; headers?: Record<string, string> } = {},
  ) {
    const headers = new Headers(init.headers)
    headers.set('cf-connecting-ip', this.ip)
    if (this.cookies.size) {
      headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '))
    }
    if (init.json !== undefined) headers.set('content-type', 'application/json')

    const res = await exports.default.fetch(`http://api.test${path}`, {
      method: init.method ?? (init.json !== undefined ? 'POST' : 'GET'),
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
      // Giữ nguyên 302 (vd redirect sang Google) để test kiểm tra được header Location.
      redirect: 'manual',
    })
    this.storeCookies(res)
    return res
  }

  private storeCookies(res: Response) {
    for (const header of res.headers.getSetCookie()) {
      const [pair = '', ...attrs] = header.split(';')
      const eq = pair.indexOf('=')
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      const expired = !value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))
      if (expired) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }
}

const rand = () => Math.floor(Math.random() * 254) + 1

export const uniqueEmail = () => `user-${crypto.randomUUID()}@test.local`

export const PASSWORD = 'correct-horse-battery'

/** Đăng ký nhưng chưa xác thực email (chưa có phiên đăng nhập). */
export async function registerUnverified(overrides: Record<string, unknown> = {}) {
  const client = new TestClient()
  const email = (overrides.email as string | undefined) ?? uniqueEmail()
  const res = await client.request('/v1/auth/register', {
    json: { email, password: PASSWORD, name: 'Test User', ...overrides },
  })
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${await res.text()}`)
  const { user } = (await res.json()) as { user: { id: string; email: string } }
  return { client, email, user }
}

/** Đăng ký + bấm link xác thực trong email → user đã xác thực và đang đăng nhập. */
export async function registerClient(overrides: Record<string, unknown> = {}) {
  const { client, email, user } = await registerUnverified(overrides)
  const res = await client.request('/v1/auth/verify-email', {
    json: { token: lastEmailToken(email, '/verify-email') },
  })
  if (res.status !== 200) throw new Error(`verify failed: ${res.status} ${await res.text()}`)
  return { client, email, user }
}

/** Bỏ qua onboarding cho client test. */
export async function skipOnboarding(client: TestClient) {
  const res = await client.request('/v1/me/learning-profile/skip', { method: 'POST' })
  if (res.status !== 204) throw new Error(`skip onboarding failed: ${res.status} ${await res.text()}`)
}

/** Đăng ký + xác thực email + bỏ qua onboarding để kích hoạt Trial khi test tính năng sau onboarding. */
export async function registerOnboardedClient(overrides: Record<string, unknown> = {}) {
  const result = await registerClient(overrides)
  await skipOnboarding(result.client)
  return result
}

export type TestDeck = { id: string; title: string; cardCount: number }

/** Tạo deck cho client đang đăng nhập. */
export async function createDeck(client: TestClient, body: Record<string, unknown> = {}) {
  const res = await client.request('/v1/decks', { json: { title: 'Test deck', ...body } })
  if (res.status !== 201) throw new Error(`create deck failed: ${res.status} ${await res.text()}`)
  return ((await res.json()) as { deck: TestDeck }).deck
}

export type TestCard = { id: string; word: string; meaning: string; status: string }

/** Thêm các từ `words` (nghĩa tự sinh) vào deck. */
export async function addCards(client: TestClient, deckId: string, words: string[]) {
  const res = await client.request(`/v1/decks/${deckId}/cards`, {
    json: { cards: words.map((word) => ({ word, meaning: `nghĩa của ${word}` })) },
  })
  if (res.status !== 201) throw new Error(`add cards failed: ${res.status} ${await res.text()}`)
  return ((await res.json()) as { created: TestCard[] }).created
}

/** Gửi một lượt ôn. */
export function review(
  client: TestClient,
  cardId: string,
  recalled: boolean,
  extra: Record<string, unknown> = {},
) {
  return client.request('/v1/reviews', {
    json: { cardId, recalled, responseMs: 2000, clientReviewId: crypto.randomUUID(), ...extra },
  })
}

/** Truy cập DB test trực tiếp để chuẩn bị / kiểm tra dữ liệu. Nhớ gọi `close()`. */
export function testDb() {
  const { db, client } = createDb(env.HYPERDRIVE.connectionString)
  return { db, close: () => client.end() }
}
