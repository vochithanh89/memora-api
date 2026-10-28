// SM-2 (SuperMemo 2, Wozniak 1990) — thuật toán lập lịch nền tảng / baseline.
// TypeScript thuần: không import Hono, Drizzle hay API của Workers (dùng lại được trong script Node).

import { startOfLocalDay } from './time'

export type Sm2State = {
  easeFactor: number
  intervalDays: number
  repetitions: number
}

export const INITIAL_SM2_STATE: Sm2State = { easeFactor: 2.5, intervalDays: 0, repetitions: 0 }

/**
 * Trạng thái ban đầu theo độ khó của từ (1–10, do AI chấm — F17): từ khó có hệ số dễ thấp hơn nên
 * được ôn dày hơn ngay từ đầu. `EF₀ = 2,5 − 0,1·(độ khó − 5)`, kẹp trong [2,0; 2,9].
 * Chưa có độ khó thì dùng EF = 2,5 như SM-2 gốc.
 */
export function initialState(difficulty: number | null): Sm2State {
  if (difficulty === null) return INITIAL_SM2_STATE
  const easeFactor = Math.min(2.9, Math.max(2.0, 2.5 - 0.1 * (difficulty - 5)))
  return { ...INITIAL_SM2_STATE, easeFactor: Math.round(easeFactor * 100) / 100 }
}

const MIN_EASE_FACTOR = 1.3
/** Thẻ trả lời sai được đưa lại sau khoảng này để ôn lại ngay trong ngày. */
export const RELEARN_DELAY_MINUTES = 10

/**
 * Quy đổi kết quả "nhớ / chưa nhớ" + thời gian phản hồi ra điểm SM-2 (0–5):
 * chưa nhớ → 1; nhớ nhanh (< 3s) → 5; < 8s → 4; chậm hơn → 3.
 */
export function gradeFromReview(recalled: boolean, responseMs: number): number {
  if (!recalled) return 1
  if (responseMs < 3000) return 5
  if (responseMs < 8000) return 4
  return 3
}

/** Tính trạng thái SM-2 tiếp theo từ điểm `grade` (0–5). */
export function nextSm2(state: Sm2State, grade: number): Sm2State {
  const q = Math.max(0, Math.min(5, Math.round(grade)))
  const easeFactor = Math.max(
    MIN_EASE_FACTOR,
    state.easeFactor + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)),
  )

  if (q < 3) {
    // Quên: học lại từ đầu, ôn lại trong ngày
    return { easeFactor, intervalDays: 0, repetitions: 0 }
  }

  const repetitions = state.repetitions + 1
  const intervalDays =
    repetitions === 1 ? 1 : repetitions === 2 ? 6 : Math.round(state.intervalDays * easeFactor)
  return { easeFactor, intervalDays, repetitions }
}

/**
 * Thời điểm đến hạn ôn tiếp theo.
 * - Ôn theo ngày (`intervalDays` ≥ 1): đến hạn từ 0 giờ sáng của ngày đó theo múi giờ người học,
 *   để sáng hôm sau mở app là thấy thẻ, không phải đợi đúng giờ đã học hôm trước.
 * - Học lại trong ngày (chưa nhớ): đúng `RELEARN_DELAY_MINUTES` phút sau.
 */
export function dueDate(state: Sm2State, reviewedAt: Date, timeZone: string): Date {
  if (state.intervalDays > 0) return startOfLocalDay(reviewedAt, timeZone, state.intervalDays)
  return new Date(reviewedAt.getTime() + RELEARN_DELAY_MINUTES * 60 * 1000)
}
