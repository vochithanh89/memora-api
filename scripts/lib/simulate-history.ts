// Mô phỏng lịch sử ôn tập cho tài khoản demo (chỉ dùng trong db:seed), để dashboard và biểu đồ
// (F9) có dữ liệu ngay. Dùng đúng thuật toán SM-2 của app (src/srs), nên lịch ôn và review_logs
// sinh ra giống như người học thật bấm nút.
import {
  dueDate,
  gradeFromReview,
  INITIAL_SM2_STATE,
  nextSm2,
  type Sm2State,
} from '../../src/srs/sm2'

const DAY_MS = 24 * 60 * 60 * 1000

/** Bộ sinh số ngẫu nhiên có seed (mulberry32): seed lại lần nào cũng ra cùng dữ liệu */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type CardState = Sm2State & {
  dueAt: Date
  lastReviewedAt: Date | null
  reviewCount: number
  lapseCount: number
  streak: number
}

export type SimulatedLog = {
  cardId: string
  reviewedAt: Date
  recalled: boolean
  responseMs: number
  deltaDays: number | null
}

export type SimulatedProgress = CardState & { cardId: string }

/**
 * Học `cardIds` trong `days` ngày trước `now`: mỗi ngày (vài ngày nghỉ) ôn các thẻ đến hạn rồi học
 * tối đa `newPerDay` từ mới, vào khoảng 20:00. Khả năng nhớ theo đường cong quên
 * `p = 0,9^(Δ/I)` (giống quy đổi SM-2 trong docs/hlr.md); học lại trong ngày nhớ với p = 0,85.
 */
export function simulateHistory(
  cardIds: string[],
  opts: { now: Date; days: number; newPerDay: number; timezone: string; seed?: number },
) {
  const rand = random(opts.seed ?? 42)
  const states = new Map<string, CardState>()
  const logs: SimulatedLog[] = []
  const queue = [...cardIds]

  for (let d = opts.days; d >= 1; d--) {
    // Nghỉ khoảng 1/6 số ngày, nhưng 3 ngày gần nhất luôn học (có chuỗi ngày học để hiển thị)
    if (d > 3 && rand() < 0.17) continue
    let t = new Date(opts.now.getTime() - d * DAY_MS + Math.floor(rand() * 3600_000))

    const review = (cardId: string, state: CardState | undefined) => {
      const s = state ?? {
        ...INITIAL_SM2_STATE,
        dueAt: t,
        lastReviewedAt: null,
        reviewCount: 0,
        lapseCount: 0,
        streak: 0,
      }
      const deltaDays = s.lastReviewedAt
        ? (t.getTime() - s.lastReviewedAt.getTime()) / DAY_MS
        : null
      const p =
        deltaDays === null
          ? 0.6 // lần đầu gặp từ: hay chưa nhớ
          : s.intervalDays > 0
            ? 0.9 ** (deltaDays / s.intervalDays)
            : 0.85
      const recalled = rand() < p
      const responseMs = Math.round(recalled ? 1200 + rand() * 7000 : 3000 + rand() * 6000)
      const next = nextSm2(s, gradeFromReview(recalled, responseMs))
      logs.push({ cardId, reviewedAt: t, recalled, responseMs, deltaDays })
      states.set(cardId, {
        ...next,
        dueAt: dueDate(next, t, opts.timezone),
        lastReviewedAt: t,
        reviewCount: s.reviewCount + 1,
        lapseCount: s.lapseCount + (recalled ? 0 : 1),
        streak: recalled ? s.streak + 1 : 0,
      })
      // Mỗi lượt ôn cách nhau 10–40 giây
      t = new Date(t.getTime() + 10_000 + Math.floor(rand() * 30_000))
    }

    const due = [...states.entries()].filter(([, s]) => s.dueAt <= t).map(([id]) => id)
    for (const id of due) review(id, states.get(id))
    for (let n = 0; n < opts.newPerDay && queue.length > 0; n++) review(queue.shift()!, undefined)
    // Thẻ vừa quên được ôn lại trong buổi (sau 10 phút)
    t = new Date(t.getTime() + 11 * 60_000)
    const relearn = [...states.entries()].filter(([, s]) => s.intervalDays === 0 && s.dueAt <= t)
    for (const [id, s] of relearn) review(id, s)
  }

  const progress: SimulatedProgress[] = [...states.entries()].map(([cardId, s]) => ({
    cardId,
    ...s,
  }))
  return { logs, progress }
}
