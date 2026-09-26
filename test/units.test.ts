import { describe, expect, it } from 'vitest'
import { parseCsv } from '../src/lib/csv'
import { computeStreak } from '../src/services/stats'
import {
  dueDate,
  gradeFromReview,
  INITIAL_SM2_STATE,
  nextSm2,
  RELEARN_DELAY_MINUTES,
} from '../src/srs/sm2'

describe('gradeFromReview', () => {
  it.each([
    [false, 1000, 1],
    [true, 2999, 5],
    [true, 3000, 4],
    [true, 7999, 4],
    [true, 8000, 3],
  ])('recalled=%s, %sms → %s', (recalled, ms, grade) => {
    expect(gradeFromReview(recalled, ms)).toBe(grade)
  })
})

describe('nextSm2', () => {
  it('follows the SM-2 interval sequence 1 → 6 → interval × EF', () => {
    const first = nextSm2(INITIAL_SM2_STATE, 5)
    expect(first).toMatchObject({ repetitions: 1, intervalDays: 1 })
    expect(first.easeFactor).toBeCloseTo(2.6)

    const second = nextSm2(first, 5)
    expect(second).toMatchObject({ repetitions: 2, intervalDays: 6 })
    expect(second.easeFactor).toBeCloseTo(2.7)

    const third = nextSm2(second, 5)
    expect(third.intervalDays).toBe(Math.round(6 * 2.8))
  })

  it('lowers the ease factor for hard answers and keeps it at least 1.3', () => {
    expect(nextSm2(INITIAL_SM2_STATE, 3).easeFactor).toBeCloseTo(2.36)
    let state = INITIAL_SM2_STATE
    for (let i = 0; i < 20; i++) state = nextSm2(state, 1)
    expect(state.easeFactor).toBe(1.3)
  })

  it('resets repetitions and interval when forgotten', () => {
    const learned = nextSm2(nextSm2(INITIAL_SM2_STATE, 5), 5)
    expect(nextSm2(learned, 1)).toMatchObject({ repetitions: 0, intervalDays: 0 })
  })

  it('schedules forgotten cards again within the same session', () => {
    const now = new Date('2026-10-01T00:00:00Z')
    const forgotten = nextSm2(INITIAL_SM2_STATE, 1)
    expect(dueDate(forgotten, now).getTime() - now.getTime()).toBe(RELEARN_DELAY_MINUTES * 60_000)
    expect(dueDate({ ...forgotten, intervalDays: 6 }, now).toISOString()).toBe(
      '2026-10-07T00:00:00.000Z',
    )
  })
})

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, commas and newlines inside cells', () => {
    const rows = parseCsv('word,meaning\r\n"hello, world","say ""hi""\nplease"\n')
    expect(rows).toEqual([
      ['word', 'meaning'],
      ['hello, world', 'say "hi"\nplease'],
    ])
  })

  it('detects tab-separated data pasted from spreadsheets and skips blank lines', () => {
    expect(parseCsv('apple\tquả táo\n\nbook\tquyển sách')).toEqual([
      ['apple', 'quả táo'],
      ['book', 'quyển sách'],
    ])
  })

  it('strips the UTF-8 BOM added by Excel', () => {
    expect(parseCsv('﻿word,meaning')).toEqual([['word', 'meaning']])
  })
})

describe('computeStreak', () => {
  it('counts consecutive days ending today or yesterday', () => {
    expect(computeStreak(['2026-10-05', '2026-10-04', '2026-10-03'], '2026-10-05')).toBe(3)
    expect(computeStreak(['2026-10-04', '2026-10-03'], '2026-10-05')).toBe(2)
    expect(computeStreak(['2026-10-05', '2026-10-03'], '2026-10-05')).toBe(1)
  })

  it('is zero when the last study day is older than yesterday', () => {
    expect(computeStreak(['2026-10-02'], '2026-10-05')).toBe(0)
    expect(computeStreak([], '2026-10-05')).toBe(0)
  })
})
