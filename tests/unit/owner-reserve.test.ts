// docketship#5026 + active-hours reserve decay: each account's launch cap respects the saved defaultCap (threshold) and decays the reserve toward MAX_DECAYED_CAP (98%) as Mon–Fri 09:00–18:00 ET active coding hours before reset approach 0.
import { describe, expect, it } from 'vitest'
import { launchCapsOf, MAX_DECAYED_CAP, ownerReserve, type ThreadUsageRecord } from '../../src/usage/owner-reserve.js'
import type { StoredAccountUsage } from '../../src/usage/store.js'

// Mon 2026-11-30 07:00 EST (12:00Z): a full 7-day window ahead has 45 active coding hours; +2d (Wed 07:00 EST) has 18 active hours (18/45 = 0.4).
const NOW = new Date('2026-11-30T12:00:00.000Z')
const DAY = 86_400_000

/** An account read now with `used` percent of its week used and its reset `daysToReset` days ahead, read by machine `m1` on instance `inst`. */
const account = (key: string, used: number, daysToReset: number | null, instanceId = `inst-${key}`, now: Date = NOW): StoredAccountUsage => {
  const resetAt = daysToReset === null ? null : new Date(now.getTime() + daysToReset * DAY).toISOString()
  return { key, label: key, kind: 'claude-subscription', sources: [{ machineId: 'm1', instanceId }], points: [{ at: now.getTime(), lastAt: now.getTime(), windows: [{ name: '7d', usedPct: used, resetAt }] }] }
}

/** One thread that ran on `instanceId` with one turn per `[daysAgo, tokens]` pair. */
const thread = (threadId: string, startedBy: ThreadUsageRecord['startedBy'], instanceId: string, turns: Array<[number, number]>, now: Date = NOW): ThreadUsageRecord => ({
  threadId,
  startedBy,
  machineId: 'm1',
  instanceId,
  turns: turns.map(([daysAgo, tokens], i) => ({ id: `${threadId}-${i}`, at: now.getTime() - daysAgo * DAY, tokens })),
})

describe('ownerReserve and launchCapsOf (docketship#5026 + active-hours decay)', () => {
  it('with no thread usage and a full week ahead, keeps defaultCap (70 by default, or saved threshold like 90)', () => {
    const at70 = ownerReserve({ accounts: [account('a', 40, 7)], threads: [], now: NOW })
    expect(at70.measured).toBe(false)
    expect(launchCapsOf(at70)('a')).toBeCloseTo(70, 5)

    const at90 = ownerReserve({ accounts: [account('a', 40, 7)], threads: [], now: NOW, defaultCap: 90 })
    expect(at90.measured).toBe(false)
    expect(launchCapsOf(at90, 90)('a')).toBeCloseTo(90, 5)
  })

  it('decays the configured reserve by remaining Mon–Fri 09:00–18:00 ET coding hours, reaching 98% on weekend off-hours before reset', () => {
    // Mon 07:00 EST -> Wed 07:00 EST = 18/45 = 0.4 active week left.
    // At defaultCap 90 (full reserve 10): reservePct = 10 * 0.4 = 4 -> launchCap = 96.
    const midweek = ownerReserve({ accounts: [account('a', 40, 2)], threads: [], now: NOW, defaultCap: 90 })
    expect(midweek.accounts[0]?.reservePct).toBeCloseTo(4, 5)
    expect(launchCapsOf(midweek, 90)('a')).toBeCloseTo(96, 5)

    // Sat 10:00 EST -> Sun 20:00 EST: 0 active coding hours left -> reserve decays to 0, launchCap rises to MAX_DECAYED_CAP (98).
    const sat = new Date('2026-12-05T15:00:00.000Z')
    const weekend = ownerReserve({ accounts: [account('a', 85, 1.4, 'inst-a', sat)], threads: [], now: sat, defaultCap: 90 })
    expect(weekend.accounts[0]?.reservePct).toBe(0)
    expect(launchCapsOf(weekend, 90)('a')).toBe(MAX_DECAYED_CAP)

    // Same weekend decay applies from defaultCap 70 too.
    const weekend70 = ownerReserve({ accounts: [account('a', 85, 1.4, 'inst-a', sat)], threads: [], now: sat })
    expect(launchCapsOf(weekend70)('a')).toBe(MAX_DECAYED_CAP)
  })

  it('never decays defaultCap 0 (explicitly disabled) and keeps defaultCap when resetAt is missing', () => {
    const sat = new Date('2026-12-05T15:00:00.000Z')
    const off = ownerReserve({ accounts: [account('a', 10, 1, 'inst-a', sat)], threads: [], now: sat, defaultCap: 0 })
    expect(launchCapsOf(off, 0)('a')).toBe(0)

    const noReset = ownerReserve({ accounts: [account('a', 40, null)], threads: [], now: NOW, defaultCap: 90 })
    expect(launchCapsOf(noReset, 90)('a')).toBe(90)
  })

  it('13 days of usage remain unmeasured and decay from defaultCap', () => {
    const threads = [thread('t1', 'owner', 'inst-a', [[13, 14_000], [1, 1_000]])]
    const reserve = ownerReserve({ accounts: [account('a', 40, 7)], threads, now: NOW, defaultCap: 90 })
    expect(reserve.measured).toBe(false)
    expect(launchCapsOf(reserve, 90)('a')).toBeCloseTo(90, 5)
  })

  it('14 days of usage scale the owner\'s weekly burn by remaining active coding hours to reset', () => {
    // Account a: 40% used, reset in 2 days (Mon 07:00 EST -> Wed 07:00 EST = 18/45 = 0.4 active week).
    // Turns in window: owner 3000 + automation 1000 = 4000 -> 0.01%/token.
    // Owner 14-day total: 14000 tokens -> ownerDailyPct = 10%/day -> weekly = 70%/week.
    // Active fraction 0.4 -> reservePct = 70 * 0.4 = 28 -> launchCap = 100 - 28 = 72.
    const threads = [
      thread('owner-1', 'owner', 'inst-a', [[14, 11_000], [4, 3_000]]),
      thread('auto-1', 'automation', 'inst-a', [[3, 1_000], [10, 5_000]]),
    ]
    const reserve = ownerReserve({ accounts: [account('a', 40, 2)], threads, now: NOW })
    expect(reserve.measured).toBe(true)
    expect(reserve.dataDays).toBe(14)
    const a = reserve.accounts.find((x) => x.key === 'a')
    expect(a?.ownerDailyPct).toBeCloseTo(10, 5)
    expect(a?.reservePct).toBeCloseTo(28, 5)
    expect(launchCapsOf(reserve)('a')).toBeCloseTo(72, 5)

    // On Saturday before a Sunday reset (0 active coding hours left), measured reserve also decays to MAX_DECAYED_CAP (98).
    const sat = new Date('2026-12-05T15:00:00.000Z')
    const satThreads = [
      thread('owner-1', 'owner', 'inst-a', [[14, 11_000], [2, 3_000]], sat),
      thread('auto-1', 'automation', 'inst-a', [[1, 1_000]], sat),
    ]
    const satReserve = ownerReserve({ accounts: [account('a', 40, 1.4, 'inst-a', sat)], threads: satThreads, now: sat })
    expect(satReserve.measured).toBe(true)
    expect(satReserve.accounts[0]?.reservePct).toBe(0)
    expect(launchCapsOf(satReserve)('a')).toBe(MAX_DECAYED_CAP)
  })

  it('an account the owner never used reserves nothing, so its cap is 100', () => {
    const threads = [thread('owner-1', 'owner', 'inst-a', [[14, 11_000], [4, 3_000]]), thread('auto-b', 'automation', 'inst-b', [[2, 500]])]
    const reserve = ownerReserve({ accounts: [account('a', 40, 2), account('b', 30, 2)], threads, now: NOW })
    expect(launchCapsOf(reserve)('b')).toBe(100)
    expect(reserve.accounts.find((x) => x.key === 'b')?.ownerDailyPct).toBe(0)
  })

  it('an account with no thread tokens in its window cannot be calibrated and decays from defaultCap', () => {
    const threads = [thread('owner-1', 'owner', 'inst-a', [[14, 11_000], [4, 3_000]])]
    const reserve = ownerReserve({ accounts: [account('a', 40, 2), account('c', 30, 7)], threads, now: NOW, defaultCap: 90 })
    expect(launchCapsOf(reserve, 90)('c')).toBeCloseTo(90, 5)
    expect(reserve.accounts.find((x) => x.key === 'c')?.ownerDailyPct).toBeNull()
  })

  it('a reserve larger than the week leaves a cap of 0, never below', () => {
    // 22_000 owner tokens over 14d at 0.01%/token = 220% (<= 200 + 40 = 240% physical bound) -> 15.7%/day -> 110%/week -> full workweek (6d left) clamps launchCap to 0.
    const threads = [thread('owner-1', 'owner', 'inst-a', [[14, 19_000], [0.5, 3_000]]), thread('auto-1', 'automation', 'inst-a', [[0.2, 1_000]])]
    const reserve = ownerReserve({ accounts: [account('a', 40, 6)], threads, now: NOW })
    expect(launchCapsOf(reserve)('a')).toBe(0)
  })

  it('skips calibration and falls back to defaultCap right after reset when 7d usedPct is below 10%', () => {
    const threads = [thread('owner-1', 'owner', 'inst-a', [[14, 500_000], [0.5, 1_000]])]
    const reserve = ownerReserve({ accounts: [account('a', 2, 6)], threads, now: NOW, defaultCap: 90 })
    expect(reserve.measured).toBe(true)
    expect(reserve.accounts[0]?.ownerDailyPct).toBeNull()
    expect(launchCapsOf(reserve, 90)('a')).toBeCloseTo(90, 5)
  })

  it('rejects physically impossible calibration (implied 14d burn > 200 + usedPct) and falls back to defaultCap', () => {
    // Reproduces the live blowup: corrupted 14d tokens (1_000_000) vs small current-window tokens (4_000) at 40% used implies 10,040% in 14d.
    const threads = [thread('owner-1', 'owner', 'inst-a', [[14, 1_000_000], [0.5, 3_000]]), thread('auto-1', 'automation', 'inst-a', [[0.2, 1_000]])]
    const reserve = ownerReserve({ accounts: [account('a', 40, 2)], threads, now: NOW, defaultCap: 90 })
    expect(reserve.measured).toBe(true)
    expect(reserve.accounts[0]?.ownerDailyPct).toBeNull()
    expect(launchCapsOf(reserve, 90)('a')).toBeCloseTo(96, 5)
  })

  it('keeps defaultCap 0 disabled even once 14 days of measured usage exist', () => {
    const threads = [thread('owner-1', 'owner', 'inst-a', [[14, 11_000], [4, 3_000]]), thread('auto-1', 'automation', 'inst-a', [[3, 1_000]])]
    const reserve = ownerReserve({ accounts: [account('a', 40, 2)], threads, now: NOW, defaultCap: 0 })
    expect(launchCapsOf(reserve, 0)('a')).toBe(0)
  })

  it('an unknown account key reads defaultCap (70 by default)', () => {
    expect(launchCapsOf(ownerReserve({ accounts: [], threads: [], now: NOW }))('nobody')).toBe(70)
    expect(launchCapsOf(ownerReserve({ accounts: [], threads: [], now: NOW, defaultCap: 90 }), 90)('nobody')).toBe(90)
  })
})
