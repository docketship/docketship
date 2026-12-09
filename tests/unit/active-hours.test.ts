// Active coding hours (Mon–Fri 09:00–18:00 America/New_York) for reserve decay toward weekly reset.
import { describe, expect, it } from 'vitest'
import { activeHoursBetween, DEFAULT_ACTIVE_HOURS, remainingActiveFraction } from '../../src/usage/active-hours.js'

const DAY = 86_400_000
const WEEK = 7 * DAY

describe('activeHoursBetween & remainingActiveFraction', () => {
  it('counts 45 active coding hours across a standard EST week (Mon–Fri 09:00–18:00 ET)', () => {
    const start = Date.parse('2026-11-30T05:00:00.000Z') // Mon 00:00 EST
    expect(activeHoursBetween(start, start + WEEK)).toBeCloseTo(45, 5)
  })

  it('counts 45 active coding hours across a DST spring-forward week and a fall-back week', () => {
    const springStart = Date.parse('2026-03-08T05:00:00.000Z') // Sun 00:00 EST (DST springs forward at 02:00)
    const fallStart = Date.parse('2026-11-01T04:00:00.000Z') // Sun 00:00 EDT (DST falls back at 02:00)
    expect(activeHoursBetween(springStart, springStart + WEEK)).toBeCloseTo(45, 5)
    expect(activeHoursBetween(fallStart, fallStart + WEEK)).toBeCloseTo(45, 5)
  })

  it('returns 0 active hours across weekends and overnight off-hours', () => {
    // Fri 18:00 EST (23:00Z) to Mon 09:00 EST (14:00Z)
    expect(activeHoursBetween(Date.parse('2026-12-04T23:00:00.000Z'), Date.parse('2026-12-07T14:00:00.000Z'))).toBe(0)
    // Mon 19:00 EST (Tue 00:00Z) to Tue 08:30 EST (Tue 13:30Z)
    expect(activeHoursBetween(Date.parse('2026-12-01T00:00:00.000Z'), Date.parse('2026-12-01T13:30:00.000Z'))).toBe(0)
  })

  it('returns exact fractional active hours across partial days', () => {
    // Wed 13:30 EST (18:30Z) to Fri 18:00 EST (23:00Z) = 4.5h Wed + 9h Thu + 9h Fri = 22.5h = 0.5 of 45h
    const now = Date.parse('2026-12-02T18:30:00.000Z')
    const reset = Date.parse('2026-12-04T23:00:00.000Z')
    expect(activeHoursBetween(now, reset)).toBeCloseTo(22.5, 5)
    expect(remainingActiveFraction(now, reset, DEFAULT_ACTIVE_HOURS)).toBeCloseTo(0.5, 5)
  })

  it('returns 0 when reset is already in the past or no active hours remain before a weekend reset', () => {
    const satMorning = Date.parse('2026-12-05T15:00:00.000Z') // Sat 10:00 EST
    const sunEvening = Date.parse('2026-12-07T01:00:00.000Z') // Sun 20:00 EST
    expect(remainingActiveFraction(satMorning, sunEvening)).toBe(0)
    expect(remainingActiveFraction(sunEvening, satMorning)).toBe(0)
  })
})
