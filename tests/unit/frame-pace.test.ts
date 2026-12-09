// FRAME-10 (#1724): `paceOf()` turns story close times into the wall frame's pace figures: closes today, the 7-day median, and the share of a day's closes done by each hour.
import { describe, expect, it } from 'vitest'
import { paceOf } from '../../src/frame/pace.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Local midnight of 2026-11-03 at UTC-5 is 05:00Z. */
const TZ = -300
const MIDNIGHT = Date.parse('2026-11-03T05:00:00.000Z')

/** `n` closes at local hour `hour` of the day `daysAgo` days before the local day starting at MIDNIGHT. */
const closesAt = (daysAgo: number, hour: number, n: number): Array<{ closedAt: string }> =>
  Array.from({ length: n }, (_, i) => ({ closedAt: new Date(MIDNIGHT - daysAgo * DAY + hour * HOUR + (i + 1) * 1000).toISOString() }))

describe('paceOf', () => {
  it('reads the median of seven prior daily totals as median7d', () => {
    const totals = [23, 62, 22, 47, 6, 45, 67]
    const closes = totals.flatMap((n, i) => closesAt(7 - i, 12, n))
    const pace = paceOf(closes, 45, new Date(MIDNIGHT + 9 * HOUR), TZ)
    expect(pace.median7d).toBe(45)
    expect(pace.target).toBe(45)
    expect(pace.closedByHour7d).toHaveLength(7)
    expect(pace.closedByHour7d.map((day) => day.reduce((a, b) => a + b, 0))).toEqual(totals)
    expect(pace.closedByHour7d[0]?.[12]).toBe(23)
  })

  it('counts one close at 00:05 local and keeps due-by-now under 2', () => {
    const closes = [...[23, 62, 22, 47, 6, 45, 67].flatMap((n, i) => closesAt(7 - i, 14, n)), ...closesAt(0, 0, 1)]
    const pace = paceOf(closes, 45, new Date(MIDNIGHT + 5 * 60_000), TZ)
    expect(pace.closedToday).toBe(1)
    expect(pace.medianByHour).toHaveLength(24)
    expect(pace.target * (pace.medianByHour[0] ?? 1)).toBeLessThan(2)
    expect(pace.medianByHour[23]).toBe(1)
  })

  it('splits days at local midnight, not UTC midnight', () => {
    // 03:00Z on 11-03 is 22:00 local on 11-02: yesterday, not today.
    const pace = paceOf([{ closedAt: '2026-11-03T03:00:00.000Z' }], 45, new Date(MIDNIGHT + HOUR), TZ)
    expect(pace.closedToday).toBe(0)
    expect(pace.closedByHour7d[6]?.[22]).toBe(1)
  })

  it('reports zeros for a day with no closes and no history', () => {
    const pace = paceOf([], 45, new Date(MIDNIGHT + HOUR), TZ)
    expect(pace).toMatchObject({ closedToday: 0, median7d: 0, target: 45 })
    expect(pace.medianByHour).toEqual(Array(24).fill(0))
  })
})
