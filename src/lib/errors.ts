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
