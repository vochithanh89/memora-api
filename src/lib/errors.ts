import type { ContentfulStatusCode } from 'hono/utils/http-status'

/** Lỗi nghiệp vụ; error handler chuyển thành `{ error: { code, message } }`. */
export class AppError extends Error {
  constructor(
    public readonly status: ContentfulStatusCode,
    public readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export const notFound = (what = 'Resource') => new AppError(404, 'not_found', `${what} not found`)

/**
 * Chuyển lỗi thành object thường để ghi log. `Error` không có thuộc tính enumerable nên
 * `console.error({ error })` trên Workers Logs chỉ còn `{}`, mất message và stack.
 */
type ErrorDetails = { error: string; errorName?: string; stack?: string; cause?: ErrorDetails }

export function errorDetails(error: unknown): ErrorDetails {
  if (!(error instanceof Error)) return { error: String(error) }
  return {
    error: error.message,
    errorName: error.name,
    stack: error.stack,
    ...(error.cause === undefined ? {} : { cause: errorDetails(error.cause) }),
  }
}
