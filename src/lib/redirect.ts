/** Chỉ cho phép chuyển hướng về đường dẫn nội bộ của frontend (chặn open redirect). */
export function safeNextPath(next: string | null | undefined, fallback = '/dashboard'): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) {
    return fallback
  }
  return next
}
