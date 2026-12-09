// docketship#4934: the weekly-use pace of the Claude subscription accounts, as a pure function of their stored readings and the clock.
import { describe, expect, it } from 'vitest'
import { usagePace } from '../../src/limits/usage-pace.js'
import { autostartBudget, effectiveLimits } from '../../src/limits/effective.js'
import type { StoredAccountUsage } from '../../src/usage/store.js'

const NOW = new Date('2026-11-30T12:00:00.000Z')
const DAY = 86_400_000
/** An account read `ageMin` minutes ago whose 7-day window is `elapsed` of its week gone and `used` percent used. */
const account = (key: string, used: number, elapsed: number, ageMin = 5, kind: StoredAccountUsage['kind'] = 'claude-subscription'): StoredAccountUsage => {
  const resetAt = new Date(NOW.getTime() + (1 - elapsed) * 7 * DAY).toISOString()
  const at = NOW.getTime() - ageMin * 60_000
  return { key, label: key, kind, points: [{ at, lastAt: at, windows: [{ name: '7d', usedPct: used, resetAt }] }] }
}

describe('usagePace (docketship#4934)', () => {
  it('no accounts, or accounts with no 7-day reading, is null', () => {
    expect(usagePace([], NOW)).toBeNull()
    expect(usagePace([{ key: 'a', label: 'a', kind: 'claude-subscription', points: [] }], NOW)).toBeNull()
    expect(usagePace([account('o', 90, 0.1, 5, 'openrouter')], NOW)).toBeNull()
  })

  it('an account behind its pace leaves the rate alone', () => {
    expect(usagePace([account('a', 20, 0.5)], NOW)).toEqual({ factor: 1, out: false, reason: '' })
  })

  it('every account ahead of pace scales by the largest (1 - used / cap) / (1 - elapsed)', () => {
    // The pace runs to the 70% launch cap. a: 60% used at 20% elapsed leaves (1 - 60/70) / 0.8; b: 65% leaves (1 - 65/70) / 0.8. The account with the most room sets the factor.
    const p = usagePace([account('a', 60, 0.2), account('b', 65, 0.2)], NOW)
    expect(p?.out).toBe(false)
    expect(p?.factor).toBeCloseTo((1 - 60 / 70) / 0.8, 5)
    expect(p?.reason).toContain('60%')
  })

  it('an account under pace against 100% but ahead against the 70% cap is slowed', () => {
    // 40% used at 50% elapsed: behind pace for the whole allowance, ahead for the launch cap (40/70 = 0.57).
    expect(usagePace([account('a', 40, 0.5)], NOW)?.factor).toBeCloseTo((1 - 40 / 70) / 0.5, 5)
  })

  it('one account at the pace with room keeps the whole rate', () => {
    expect(usagePace([account('a', 60, 0.2), account('b', 10, 0.9)], NOW)?.factor).toBe(1)
  })

  it('every account at or over the launch cap is out', () => {
    expect(usagePace([account('a', 70, 0.9), account('b', 95, 0.5)], NOW)).toMatchObject({ out: true, factor: 0 })
  })

  it('an account with a reading older than an hour counts as no room', () => {
    expect(usagePace([account('a', 10, 0.9, 61)], NOW)).toMatchObject({ out: true })
    // The stale account is skipped; the fresh one sets the factor.
    expect(usagePace([account('a', 10, 0.9, 61), account('b', 60, 0.2)], NOW)?.factor).toBeCloseTo((1 - 60 / 70) / 0.8, 5)
  })

  it('a window with no reset time counts as no room', () => {
    const a = account('a', 10, 0.5)
    a.points[0]!.windows[0]!.resetAt = null
    expect(usagePace([a], NOW)).toMatchObject({ out: true })
  })

  it('the rate in force is the saved rate times the factor, rounded down', () => {
    const pace = usagePace([account('a', 42, 0.2)], NOW)
    const limits = effectiveLimits({ stored: { machine: { autostartsPerHour: 20 } }, usage: pace })
    expect(limits.machineAutostartsPerHour).toBe(10)
    expect(limits.savedMachineAutostartsPerHour).toBe(20)
    expect(autostartBudget(limits, 0, null)).toBe(10)
    const out = effectiveLimits({ stored: { machine: { autostartsPerHour: 20 } }, usage: usagePace([account('a', 80, 0.5)], NOW) })
    expect(out.usageHold).toContain('launch cap')
    expect(autostartBudget(out, 0, null)).toBe(0)
  })
})

/** An account that burns `slope` percent points an hour: a reading 90 minutes ago and one now, with its week `elapsed` gone. */
const burning = (key: string, used: number, elapsed: number, slope: number): StoredAccountUsage => {
  const resetAt = new Date(NOW.getTime() + (1 - elapsed) * 7 * DAY).toISOString()
  const point = (minutesAgo: number, usedPct: number) => ({ at: NOW.getTime() - minutesAgo * 60_000, lastAt: NOW.getTime() - minutesAgo * 60_000, windows: [{ name: '7d' as const, usedPct, resetAt }] })
  return { key, label: key, kind: 'claude-subscription', points: [point(90, used - slope * 1.5), point(0, used)] }
}

describe('usagePace pool term (docketship#5012)', () => {
  it('slows to poolHours / hoursUntilReset while the pool reaches the launch cap before the first reset, and the reason names the pool', () => {
    // 43% and 50% used, 2 points an hour each: 27 + 20 = 47 points of headroom at 4 points an hour is 11.75 h. The first reset is 0.8 x 168 = 134.4 h away.
    const accounts = [burning('a', 43, 0.2, 2), burning('b', 50, 0.2, 2)]
    const p = usagePace(accounts, NOW)
    expect(p?.out).toBe(false)
    expect(p?.factor).toBeCloseTo(11.75 / 134.4, 3)
    expect(p?.reason).toBe('Starts slowed: the pool reaches the 70% launch cap in 12 h, 123 h before the first weekly reset')
    // #4934 alone would allow (1 - 50/70) / 0.8 at most.
    expect(p!.factor).toBeLessThan((1 - 43 / 70) / 0.8)
  })

  it('keeps the #4934 factor when the pool projection is unknown', () => {
    // One reading each: no slope, so the pool is unknown.
    expect(usagePace([account('a', 60, 0.2), account('b', 65, 0.2)], NOW)?.factor).toBeCloseTo((1 - 60 / 70) / 0.8, 5)
    expect(usagePace([account('a', 20, 0.5)], NOW)).toEqual({ factor: 1, out: false, reason: '' })
  })

  it('keeps the #4934 factor when the pool lasts past the first reset', () => {
    expect(usagePace([burning('a', 20, 0.5, 0.2), burning('b', 20, 0.5, 0.2)], NOW)).toEqual({ factor: 1, out: false, reason: '' })
  })

  it('takes the lower of the pool factor and the per-account factor', () => {
    // One account is at its pace (factor 1); the pool still runs out first.
    const p = usagePace([burning('a', 60, 0.2, 1.5), burning('b', 10, 0.5, 1.5)], NOW)
    expect(p?.factor).toBeLessThan(1)
    expect(p?.reason).toContain('the pool reaches the 70% launch cap')
  })
})
