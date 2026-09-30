import type { z } from 'zod'

// Gọi Gemini (Google AI) qua REST, không cần SDK. Mọi lời gọi LLM trong app đi qua đây.
// Docs: https://ai.google.dev/api/generate-content

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'
/** Thời gian chờ mặc định cho một lần gọi; tác vụ sinh nhiều nội dung truyền `timeoutMs` lớn hơn */
const DEFAULT_TIMEOUT_MS = 20_000
/** Chờ trước mỗi lần thử lại khi Gemini trả 429 / 5xx hoặc lỗi mạng */
const RETRY_DELAYS_MS = [500, 1500]

/** Schema đầu ra theo định dạng của Gemini (tập con OpenAPI 3) */
export type GeminiSchema = {
  type: 'OBJECT' | 'ARRAY' | 'STRING' | 'INTEGER' | 'NUMBER' | 'BOOLEAN'
  description?: string
  properties?: Record<string, GeminiSchema>
  required?: string[]
  items?: GeminiSchema
  enum?: readonly string[]
  nullable?: boolean
  maxItems?: number
}

export type LlmRequest<T> = {
  system: string
  prompt: string
  /** Gemini sinh JSON đúng schema này */
  responseSchema: GeminiSchema
  /** Kiểm tra lại đầu ra; sai thì gọi lại 1 lần */
  parse: z.ZodType<T>
  temperature?: number
  timeoutMs?: number
}

export type LlmResult<T> = {
  data: T
  model: string
  tokensIn: number | null
  tokensOut: number | null
  latencyMs: number
}

/** Lỗi khi gọi LLM: hết thời gian, Gemini lỗi, hoặc đầu ra không đúng schema. */
export class LlmError extends Error {}

type GeminiResponse = {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[]
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const retryable = (status: number) => status === 429 || status >= 500

async function callOnce(
  apiKey: string,
  model: string,
  body: unknown,
  timeoutMs: number,
): Promise<{ text: string; usage: GeminiResponse['usageMetadata'] }> {
  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetch(`${API_BASE}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      // Hết thời gian chờ không thử lại (người dùng đã chờ lâu); lỗi mạng khác thì thử lại
      const timedOut = err instanceof Error && err.name === 'TimeoutError'
      if (timedOut || attempt >= RETRY_DELAYS_MS.length) {
        throw new LlmError(timedOut ? 'Gemini request timed out' : `Gemini request failed: ${err}`)
      }
      await sleep(RETRY_DELAYS_MS[attempt]!)
      continue
    }

    if (!res.ok) {
      if (retryable(res.status) && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]!)
        continue
      }
      throw new LlmError(`Gemini returned ${res.status}: ${(await res.text()).slice(0, 300)}`)
    }

    const json = (await res.json()) as GeminiResponse
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? ''
    if (!text) {
      throw new LlmError(`Gemini returned no content (${json.candidates?.[0]?.finishReason})`)
    }
    return { text, usage: json.usageMetadata }
  }
}

/**
 * Gọi Gemini, ép đầu ra là JSON theo `responseSchema` rồi kiểm tra bằng zod.
 * Retry có backoff khi 429 / 5xx; đầu ra sai schema thì gọi lại đúng 1 lần.
 */
export async function generateJson<T>(
  env: { LLM_API_KEY: string; LLM_MODEL: string },
  request: LlmRequest<T>,
): Promise<LlmResult<T>> {
  const model = env.LLM_MODEL
  const body = {
    systemInstruction: { parts: [{ text: request.system }] },
    contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
    generationConfig: {
      temperature: request.temperature ?? 0.3,
      responseMimeType: 'application/json',
      responseSchema: request.responseSchema,
      // Gemini 2.5 "suy nghĩ" trước khi trả lời: chậm hơn và tốn token, không cần cho việc này
      ...(model.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  }

  const started = Date.now()
  let lastError = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    const { text, usage } = await callOnce(
      env.LLM_API_KEY,
      model,
      body,
      request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    )
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      lastError = 'Gemini output is not valid JSON'
      continue
    }
    const result = request.parse.safeParse(parsed)
    if (result.success) {
      return {
        data: result.data,
        model,
        tokensIn: usage?.promptTokenCount ?? null,
        tokensOut: usage?.candidatesTokenCount ?? null,
        latencyMs: Date.now() - started,
      }
    }
    lastError = `Gemini output does not match the schema: ${result.error.issues[0]?.message}`
  }
  throw new LlmError(lastError)
}
