import { describe, expect, it } from 'vitest'
import { parseCsv, toCsv } from '../src/lib/csv'
import { errorDetails } from '../src/lib/errors'
import { DEFAULT_SETTINGS, resolveSettings } from '../src/services/settings'
import { computeStreak } from '../src/services/stats'
import {
  dueDate,
  gradeFromReview,
  INITIAL_SM2_STATE,
  nextSm2,
  RELEARN_DELAY_MINUTES,
} from '../src/srs/sm2'
import { startOfLocalDay } from '../src/srs/time'

const TZ = 'Asia/Ho_Chi_Minh'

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
    const now = new Date('2026-10-01T13:00:00Z')
    const forgotten = nextSm2(INITIAL_SM2_STATE, 1)
    expect(dueDate(forgotten, now, TZ).getTime() - now.getTime()).toBe(
      RELEARN_DELAY_MINUTES * 60_000,
    )
  })

  it('makes day-based reviews due from local midnight, not the exact time of day', () => {
    // 20:00 ngày 1/10 giờ Việt Nam (UTC+7)
    const evening = new Date('2026-10-01T13:00:00Z')
    const state = { ...INITIAL_SM2_STATE, intervalDays: 1 }
    // → 00:00 ngày 2/10 giờ Việt Nam = 17:00 ngày 1/10 UTC
    expect(dueDate(state, evening, TZ).toISOString()).toBe('2026-10-01T17:00:00.000Z')
    expect(dueDate({ ...state, intervalDays: 6 }, evening, TZ).toISOString()).toBe(
      '2026-10-06T17:00:00.000Z',
    )
    // 00:30 ngày 2/10 giờ Việt Nam vẫn là "ngày 2/10": 1 ngày sau → 00:00 ngày 3/10
    const earlyMorning = new Date('2026-10-01T17:30:00Z')
    expect(dueDate(state, earlyMorning, TZ).toISOString()).toBe('2026-10-02T17:00:00.000Z')
  })
})

describe('startOfLocalDay', () => {
  it('handles daylight saving time changes', () => {
    // New York đổi giờ ngày 1/11/2026: 00:00 ngày 2/11 là UTC-5 (trước đó UTC-4)
    const beforeChange = new Date('2026-10-31T16:00:00Z') // 12:00 ngày 31/10, UTC-4
    expect(startOfLocalDay(beforeChange, 'America/New_York').toISOString()).toBe(
      '2026-10-31T04:00:00.000Z',
    )
    expect(startOfLocalDay(beforeChange, 'America/New_York', 2).toISOString()).toBe(
      '2026-11-02T05:00:00.000Z',
    )
  })

  it('works for UTC and positive offsets', () => {
    const date = new Date('2026-10-01T23:30:00Z')
    expect(startOfLocalDay(date, 'UTC', 1).toISOString()).toBe('2026-10-02T00:00:00.000Z')
    // 23:30 UTC = 08:30 ngày 2/10 ở Tokyo (UTC+9) → 00:00 ngày 2/10 Tokyo = 15:00 ngày 1/10 UTC
    expect(startOfLocalDay(date, 'Asia/Tokyo').toISOString()).toBe('2026-10-01T15:00:00.000Z')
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

describe('toCsv (F18)', () => {
  it('quotes special characters, guards formulas and adds a BOM', () => {
    const csv = toCsv([
      ['a', 'b,c', 'say "hi"'],
      ['=SUM(A1)', 1, null],
    ])
    expect(csv).toBe('\uFEFFa,"b,c","say ""hi"""\r\n\'=SUM(A1),1,\r\n')
  })
})

describe('resolveSettings (F18)', () => {
  it('uses defaults for missing or invalid keys, keeps valid ones', () => {
    const settings = resolveSettings([
      { key: 'premiumPriceVnd', value: 79_000 },
      { key: 'trialMinutes', value: -5 },
      { key: 'unknownKey', value: 1 },
      { key: 'announcement', value: { active: true, message: 'Hi', tone: 'loud' } },
    ])
    expect(settings.premiumPriceVnd).toBe(79_000)
    expect(settings.trialMinutes).toBe(DEFAULT_SETTINGS.trialMinutes)
    expect(settings.announcement).toEqual(DEFAULT_SETTINGS.announcement)
    expect(settings).not.toHaveProperty('unknownKey')
  })
})

describe('errorDetails', () => {
  it('keeps message and cause so Workers Logs do not show an empty error', () => {
    const details = errorDetails(new Error('Resend responded 403', { cause: new Error('inner') }))
    expect(details).toMatchObject({
      error: 'Resend responded 403',
      errorName: 'Error',
      cause: { error: 'inner' },
    })
    expect(JSON.parse(JSON.stringify(details)).error).toBe('Resend responded 403')
  })

  it('stringifies non-Error values', () => {
    expect(errorDetails('boom')).toEqual({ error: 'boom' })
  })
})
