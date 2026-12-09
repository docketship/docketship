// #3317: the runway projection. Each account's 7-day and 5-hour burn is a least-squares slope over the last 120 minutes of stored readings; the pool and each account then
// project when they run out at the launch cap (70) and at 100, bounded by the 7-day reset.
import { describe, expect, it } from 'vitest'
import { projectRunway } from '../../src/usage/runway.js'
import type { StoredAccountUsage } from '../../src/usage/store.js'

const MIN = 60_000
const HOUR = 3_600_000
const NOW = new Date('2026-11-13T12:00:00.000Z')
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()

interface Spec {
  key: string
  /** 7-day used percent at the start of the series, and its rise per hour. */
  seven: { start: number; perHour: number; resetInMs?: number }
  five?: { start: number; perHour: number; resetInMs: number }
  /** Series length and spacing in minutes; the newest point is at `NOW`. */
  spanMin?: number
  stepMin?: number
}

/** One account whose readings rise linearly: a point every `stepMin` for `spanMin`, the newest at NOW. */
function ramp(spec: Spec): StoredAccountUsage {
  const spanMin = spec.spanMin ?? 120
  const stepMin = spec.stepMin ?? 10
  const points: StoredAccountUsage['points'] = []
  for (let m = -spanMin; m <= 0; m += stepMin) {
    const hours = (m + spanMin) / 60
    const windows: StoredAccountUsage['points'][number]['windows'] = [{ name: '7d', usedPct: spec.seven.start + spec.seven.perHour * hours, resetAt: iso(spec.seven.resetInMs ?? 3 * 24 * HOUR) }]
    if (spec.five !== undefined) windows.push({ name: '5h', usedPct: spec.five.start + spec.five.perHour * hours, resetAt: iso(spec.five.resetInMs) })
    points.push({ at: NOW.getTime() + m * MIN, lastAt: NOW.getTime() + m * MIN, windows })
  }
  return { key: spec.key, label: spec.key, kind: 'claude-subscription', points }
}

describe('projectRunway: pool at the launch cap', () => {
  it('reads 6 h for accounts at 50% and 60% of the 7-day window burning 5% per hour together, at cap 70', () => {
    const accounts = [ramp({ key: 'a', seven: { start: 50 - 2.5 * 2, perHour: 2.5 } }), ramp({ key: 'b', seven: { start: 60 - 2.5 * 2, perHour: 2.5 } })]
    const runway = projectRunway({ accounts, now: NOW })
    expect(runway.pool.launches).toMatchObject({ kind: 'in', label: '6 h' })
    expect(runway.pool.inputs).toMatchObject({ slope7dPctPerH: 5, windowMinutes: 120 })
    expect(runway.pool.interactive).toMatchObject({ kind: 'in', label: '18 h' })
  })

  it('names the readings and window each account projection used', () => {
    const [account] = projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 40, perHour: 5 } })], now: NOW }).accounts
    expect(account?.inputs).toMatchObject({ slope7dPctPerH: 5, readings7d: 13, windowMinutes: 120 })
  })
})

describe('projectRunway: burn', () => {
  it('counts a rise in headroom (a reset) as no negative burn and fits only the readings after it', () => {
    // 5h window: 80 → 90 over the first hour, a reset to 5, then 5 → 15 over the next hour. The slope is the 10%/h after the reset, not the 0 or negative one across it.
    const points: StoredAccountUsage['points'] = []
    const at = (m: number) => NOW.getTime() + m * MIN
    for (let m = -120; m <= -60; m += 10) points.push({ at: at(m), lastAt: at(m), windows: [{ name: '5h', usedPct: 80 + (10 * (m + 120)) / 60, resetAt: iso(-60 * MIN) }, { name: '7d', usedPct: 30, resetAt: iso(3 * 24 * HOUR) }] })
    for (let m = -50; m <= 0; m += 10) points.push({ at: at(m), lastAt: at(m), windows: [{ name: '5h', usedPct: 5 + (10 * (m + 50)) / 50, resetAt: iso(4 * HOUR) }, { name: '7d', usedPct: 30, resetAt: iso(3 * 24 * HOUR) }] })
    const [account] = projectRunway({ accounts: [{ key: 'a', label: 'a', kind: 'claude-subscription', points }], now: NOW }).accounts
    expect(account?.inputs.slope5hPctPerH).toBeCloseTo(12, 5)
    expect(account?.inputs.slope5hPctPerH).toBeGreaterThanOrEqual(0)
    expect(account?.inputs.readings5h).toBe(6)
  })

  it('reads steady for a flat series and for a slope under 1% per hour', () => {
    const flat = projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 40, perHour: 0 } })], now: NOW })
    expect(flat.accounts[0]?.launches).toEqual({ kind: 'steady' })
    expect(flat.pool.launches).toEqual({ kind: 'steady' })
    const slow = projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 40, perHour: 0.9 } })], now: NOW })
    expect(slow.accounts[0]?.interactive).toEqual({ kind: 'steady' })
  })

  it('has no burn and reads unknown with under 30 minutes of readings after the newest reset', () => {
    const [account] = projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 40, perHour: 8 }, spanMin: 20 })], now: NOW }).accounts
    expect(account?.inputs.slope7dPctPerH).toBeNull()
    expect(account?.launches).toEqual({ kind: 'unknown' })
  })

  it('ignores readings older than 120 minutes', () => {
    // 5%/h over the last 2 h, 30%/h before it: only the recent slope counts.
    const accounts = [ramp({ key: 'a', seven: { start: 20, perHour: 5 }, spanMin: 120 })]
    const older = ramp({ key: 'a', seven: { start: 0, perHour: 30 }, spanMin: 240 }).points.filter((p) => p.at < NOW.getTime() - 120 * MIN - 1)
    const [account] = projectRunway({ accounts: [{ ...accounts[0] as StoredAccountUsage, points: [...older.map((p) => ({ ...p, windows: p.windows.map((w) => ({ ...w, usedPct: Math.min(w.usedPct, 20) })) })), ...(accounts[0] as StoredAccountUsage).points] }], now: NOW }).accounts
    expect(account?.inputs.slope7dPctPerH).toBeCloseTo(5, 5)
  })
})

describe('projectRunway: bounded by the 7-day reset', () => {
  it('reads lasts past reset when the projected exhaustion falls after the 7-day reset', () => {
    // 20 points of headroom at 5%/h is 4 h; the reset is in 2 h.
    const [account] = projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 40, perHour: 5, resetInMs: 2 * HOUR } })], now: NOW }).accounts
    expect(account?.launches).toEqual({ kind: 'lasts past reset', resetAt: iso(2 * HOUR) })
  })

  it('reads the exhaustion time when it falls before the reset', () => {
    const [account] = projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 40, perHour: 5, resetInMs: 6 * HOUR } })], now: NOW }).accounts
    // start 40 + 10 over the ramp = used 50 now: (70 - 50) / 5 = 4 h at the launch cap, (100 - 50) / 5 = 10 h at 100.
    expect(account?.launches).toMatchObject({ kind: 'in', at: iso(4 * HOUR), label: '4 h' })
    expect(account?.interactive).toEqual({ kind: 'lasts past reset', resetAt: iso(6 * HOUR) })
  })

  it('reads out for an account already at the launch cap', () => {
    const [account] = projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 66, perHour: 2 } })], now: NOW }).accounts
    expect(account?.launches).toEqual({ kind: 'out' })
    expect(account?.interactive.kind).toBe('in')
  })

  it('bounds the pool by the earliest 7-day reset', () => {
    const accounts = [ramp({ key: 'a', seven: { start: 40, perHour: 5, resetInMs: 3 * HOUR } }), ramp({ key: 'b', seven: { start: 40, perHour: 5, resetInMs: 3 * 24 * HOUR } })]
    // headroom at 70: 20 + 20 = 40 over 10%/h = 4 h, past the earliest reset at 3 h.
    expect(projectRunway({ accounts, now: NOW }).pool.launches).toEqual({ kind: 'lasts past reset', resetAt: iso(3 * HOUR) })
  })
})

describe('projectRunway: the 5-hour window', () => {
  it('reads throttled in 2 h for 40% headroom burning 20% per hour with the reset 3 hours away, and after reset with the reset 1 hour away', () => {
    const at = (resetInMs: number) => projectRunway({ accounts: [ramp({ key: 'a', seven: { start: 10, perHour: 0 }, five: { start: 20, perHour: 20, resetInMs } })], now: NOW })
    // newest 5h reading: 20 + 40 = 60% used, so 40% headroom at 20%/h.
    expect(at(3 * HOUR).pool.throttle).toEqual({ kind: 'throttled', inHours: 2, until: iso(3 * HOUR), label: 'throttled in 2 h' })
    expect(at(3 * HOUR).accounts[0]?.throttle).toEqual({ kind: 'throttled', inHours: 2, until: iso(3 * HOUR), label: 'throttled in 2 h' })
    expect(at(1 * HOUR).pool.throttle).toEqual({ kind: 'after reset' })
  })
})

describe('projectRunway: OpenRouter', () => {
  it('reads dollars left and the hours at this week\'s dollars per hour', () => {
    // The week began 100 h ago ($20 spent: $0.20/h) and $10 is left: 50 h, before the reset 68 h away.
    const resetsAt = iso(68 * HOUR)
    const runway = projectRunway({ accounts: [], now: NOW, openrouter: { spendUsd: 20, remainingUsd: 10, resetsAt } })
    expect(runway.openrouter).toMatchObject({ kind: 'in', hours: 50, allowanceUsd: 30, label: "$10.00 left this week; at this week's $0.20/h, 50 h" })
  })

  it('reads lasts past reset when the week ends first, and carries no hours with no spend', () => {
    const lasts = projectRunway({ accounts: [], now: NOW, openrouter: { spendUsd: 2, remainingUsd: 25, resetsAt: iso(68 * HOUR) } })
    expect(lasts.openrouter?.kind).toBe('lasts past reset')
    expect(lasts.openrouter?.label).toBe("$25.00 left this week; lasts past reset at this week's $0.02/h")
    const none = projectRunway({ accounts: [], now: NOW, openrouter: { spendUsd: 0, remainingUsd: 25, resetsAt: iso(68 * HOUR) } })
    expect(none.openrouter).toMatchObject({ kind: 'steady', allowanceUsd: 25, label: '$25.00 left this week; no spend this week' })
  })

  it('is null without a weekly budget', () => {
    expect(projectRunway({ accounts: [], now: NOW }).openrouter).toBeNull()
  })
})
