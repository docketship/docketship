import { beforeAll, describe, expect, it } from 'vitest'
import { snoozeUntil, snoozeUntilDate } from '../../src/page/snooze-until.js'

/**
 * PICKER-55: the zone is pinned so the expected strings are literals, not a
 * re-run of the implementation's own `new Date(y, m, d, 9)` construction.
 * America/New_York is -04:00 until 2026-11-01 and -05:00 after.
 */
beforeAll(() => {
  process.env.TZ = 'America/New_York'
  // Guard: the pin took effect (a UTC run would report 0).
  expect(new Date(2026, 6, 1, 12).getTimezoneOffset()).toBe(240)
})

describe('snoozeUntil (PICKER-55)', () => {
  const wednesday = () => new Date(2026, 9, 7, 15, 0, 0)
  const monday = () => new Date(2026, 9, 5, 8, 0, 0)

  it('1 Tomorrow is 09:00 local the next day', () => {
    expect(snoozeUntil(1, wednesday())).toBe('2026-10-08T09:00:00-04:00')
  })

  it('2 Next Monday is the Monday after a midweek day', () => {
    expect(snoozeUntil(2, wednesday())).toBe('2026-10-12T09:00:00-04:00')
  })

  it('2 Next Monday on a Monday is the Monday a week later, never today', () => {
    expect(snoozeUntil(2, monday())).toBe('2026-10-12T09:00:00-04:00')
  })

  it('2 Next Monday on a Sunday is the next day', () => {
    expect(snoozeUntil(2, new Date(2026, 9, 11, 20, 0, 0))).toBe('2026-10-12T09:00:00-04:00')
  })

  it('3 In 2 weeks is 14 days out, across a month boundary', () => {
    expect(snoozeUntil(3, new Date(2026, 9, 25, 10, 0, 0))).toBe('2026-11-08T09:00:00-05:00')
  })

  it('crosses the 2026-11-01 DST change: the offset follows the target day, not today', () => {
    const wed = new Date(2026, 9, 28, 15, 0, 0)
    expect(snoozeUntil(3, wed)).toBe('2026-11-11T09:00:00-05:00')
    expect(snoozeUntil(2, wed)).toBe('2026-11-02T09:00:00-05:00')
    expect(snoozeUntil(1, wed)).toBe('2026-10-29T09:00:00-04:00')
  })

  it('a summer date ends -04:00', () => {
    expect(snoozeUntil(1, new Date(2026, 6, 14, 10, 0, 0))).toBe('2026-07-15T09:00:00-04:00')
  })

  it('5 Until it changes is null', () => {
    expect(snoozeUntil(5, wednesday())).toBeNull()
  })

  it('snoozeUntilDate puts a picked yyyy-mm-dd at 09:00 local, with the offset of that day', () => {
    expect(snoozeUntilDate('2026-12-31')).toBe('2026-12-31T09:00:00-05:00')
    expect(snoozeUntilDate('2026-08-01')).toBe('2026-08-01T09:00:00-04:00')
  })
})
