// docketship#4096: the pure parts of `docketship digest`: the 14-day window of `rates` and the wait format of `duration`.
import { describe, expect, it } from 'vitest'
import { duration } from '../../src/core/digest.ts'
import { rates, shiftDay, type ScorecardDay } from '../../src/core/scorecard.ts'

const row = (day: string, hits: number, total: number): ScorecardDay => ({ repo: 'a/b', day, metric: 'hands-off-merge', hits, total, sumMs: 0 })

describe('rates (docketship#4096)', () => {
  it('pools the 14 UTC days before today into the normal: the 14th day back counts, the 15th and today do not', () => {
    const [handsOff] = rates([row('2026-11-13', 1, 1), row('2026-11-14', 2, 3), row('2026-11-27', 4, 5), row('2026-11-28', 8, 9), row('2026-11-29', 16, 17)], '2026-11-28')
    expect(handsOff?.normal).toEqual({ hits: 6, total: 8, sumMs: 0 })
    expect(handsOff?.today).toEqual({ hits: 8, total: 9, sumMs: 0 })
  })

  it('returns all four metrics in a fixed order, zeroed when a metric has no row', () => {
    expect(rates([], '2026-11-28').map((r) => [r.metric, r.today.total, r.normal.total])).toEqual([
      ['hands-off-merge', 0, 0],
      ['fix-first-try', 0, 0],
      ['answer-time', 0, 0],
      ['merge-reverted', 0, 0],
    ])
  })

  it('shifts a day across a month and a year boundary', () => {
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28')
    expect(shiftDay('2026-01-02', -14)).toBe('2025-12-19')
  })
})

describe('duration', () => {
  it('prints seconds under a minute, minutes under an hour, and hours with two-digit minutes', () => {
    expect([duration(45_000), duration(1_200_000), duration(3_900_000), duration(7_199_000)]).toEqual(['45s', '20m', '1h 05m', '2h 00m'])
  })
})
