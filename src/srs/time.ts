// Tính mốc ngày theo múi giờ của người học. TypeScript thuần (chỉ dùng Intl), dùng được cả trong
// Worker lẫn script Node.

const DAY_MS = 24 * 60 * 60 * 1000

/** Độ lệch (ms) giữa giờ địa phương ở `timeZone` và UTC tại thời điểm `date`. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value)
  const localAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  )
  return localAsUtc - Math.floor(date.getTime() / 1000) * 1000
}

/**
 * 0 giờ sáng (giờ địa phương ở `timeZone`) của ngày cách ngày chứa `date` đúng `days` ngày.
 * Vd `startOfLocalDay(20:00 ngày 5, 'Asia/Ho_Chi_Minh', 1)` → 00:00 ngày 6 giờ Việt Nam.
 */
export function startOfLocalDay(date: Date, timeZone: string, days = 0): Date {
  const local = new Date(date.getTime() + zoneOffsetMs(date, timeZone))
  const midnightAsUtc =
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) + days * DAY_MS
  // Đổi "nửa đêm địa phương" về UTC; tính lại offset tại chính mốc đó vì có thể qua ngày đổi giờ
  const guess = midnightAsUtc - zoneOffsetMs(new Date(midnightAsUtc), timeZone)
  return new Date(midnightAsUtc - zoneOffsetMs(new Date(guess), timeZone))
}
