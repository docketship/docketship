// docketship#4934: how fast the Claude subscription accounts use their weekly allowance against the share of the week gone. Pure: the stored readings (`src/usage/store.ts`) and the clock come in.
import { DEFAULT_THRESHOLD } from '../model-select/table.js'
import { projectRunway } from '../usage/runway.js'
import type { StoredAccountUsage } from '../usage/store.js'

const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS
/** A reading whose newest confirmation is older than this is no reading: the account counts as no room. */
const USAGE_READING_MAX_AGE_MS = HOUR_MS

export interface UsagePace {
  /** 0 to 1: the share of the saved autostart rate in force. 1 is the saved rate. */
  factor: number
  /** True when every account is at or over the launch cap (or has no current reading): automation launches nothing. */
  out: boolean
  /** Why the rate is below the saved rate or launches wait; empty when `factor` is 1. */
  reason: string
}

interface Room { usedPct: number; elapsed: number; cap: number }

/** The account's newest 7-day reading as `{ usedPct, elapsed }`, or null when it has none, it is older than an hour, or its window names no reset. `undefined` when the account has no 7-day point at all. */
function roomOf(account: StoredAccountUsage, now: number, cap: number): Room | null | undefined {
  const seven = account.points.flatMap((p) => { const w = p.windows.find((x) => x.name === '7d'); return w === undefined ? [] : [{ lastAt: p.lastAt, w }] })
  const newest = seven.reduce<(typeof seven)[number] | undefined>((best, one) => (best === undefined || one.lastAt > best.lastAt ? one : best), undefined)
  if (newest === undefined) return undefined
  if (now - newest.lastAt > USAGE_READING_MAX_AGE_MS || newest.w.resetAt === null) return null
  const reset = Date.parse(newest.w.resetAt)
  if (Number.isNaN(reset)) return null
  return { usedPct: newest.w.usedPct, elapsed: Math.min(1, Math.max(0, 1 - (reset - now) / WEEK_MS)), cap }
}

/**
 * docketship#4934: the pace of the `claude-subscription` accounts' 7-day windows. Null when no account has a 7-day reading (the saved rate stands).
 * An account with no current reading counts as no room. All accounts without room, or at or over their own launch cap (`capOf`, 70 by default, docketship#5026: 100 minus the owner's reserve), is `out`.
 * Otherwise the factor is the largest `(1 - used / cap) / (1 - elapsed)` among the accounts with room while every one is ahead of its pace to its cap, else 1.
 */
function accountPace(accounts: readonly StoredAccountUsage[], now: Date, capOf: (accountKey: string) => number): UsagePace | null {
  const rooms = accounts.filter((a) => a.kind === 'claude-subscription').map((a) => roomOf(a, now.getTime(), capOf(a.key))).filter((r): r is Room | null => r !== undefined)
  if (rooms.length === 0) return null
  const open = rooms.filter((r): r is Room => r !== null && r.usedPct < r.cap)
  if (open.length === 0) return { factor: 0, out: true, reason: `Starts wait: every Claude account is at or over ${capWords(rooms.flatMap((r) => (r === null ? [] : [r.cap])), 'weekly launch cap')} or has no current reading` }
  // The pace runs to the launch cap, not to 100%: automation stops at the cap, so an account is ahead once used / cap passes the share of the week gone.
  const share = (r: Room): number => r.usedPct / r.cap
  const room = (r: Room): number => (r.elapsed >= 1 ? 1 : (1 - share(r)) / (1 - r.elapsed))
  if (open.some((r) => share(r) <= r.elapsed)) return { factor: 1, out: false, reason: '' }
  const best = open.reduce((a, b) => (room(b) > room(a) ? b : a))
  const factor = Math.max(0, Math.min(1, room(best)))
  return { factor, out: false, reason: `Starts slowed: weekly use is ${Math.round(best.usedPct)}% (launch cap ${Math.round(best.cap)}%) with ${Math.round(best.elapsed * 100)}% of the week gone` }
}

/** `the 70% weekly launch cap` while every account has the same cap (the default case), else `its weekly launch cap`. */
function capWords(caps: readonly number[], noun: string): string {
  const first = caps[0]
  return first !== undefined && caps.every((c) => c === first) ? `the ${Math.round(first)}% ${noun}` : `its ${noun}`
}

/** Hours until the earliest 7-day reset still ahead of `now` among the accounts' newest readings; null when none is. */
function hoursToFirstReset(accounts: readonly StoredAccountUsage[], now: number): number | null {
  const resets = accounts.filter((a) => a.kind === 'claude-subscription').flatMap((a) => {
    const reset = a.points[a.points.length - 1]?.windows.find((w) => w.name === '7d')?.resetAt
    const at = reset == null ? NaN : Date.parse(reset)
    return at > now ? [at] : []
  })
  return resets.length === 0 ? null : (Math.min(...resets) - now) / HOUR_MS
}

/**
 * docketship#5012: {@link accountPace} with a pool term. When the pool's projected time to the launch cap (`projectRunway`) is `in` N hours, before the earliest account reset,
 * the factor is at most N / hours-until-that-reset. An unknown, steady or `lasts past reset` pool projection leaves the per-account pace as it was.
 */
export function usagePace(accounts: readonly StoredAccountUsage[], now: Date, cap?: number | ((accountKey: string) => number)): UsagePace | null {
  // Without a cap argument each account paces to its own `launchCap` (docketship#5026), else the default 70.
  const own = new Map(accounts.map((a) => [a.key, a.launchCap ?? DEFAULT_THRESHOLD]))
  const capOf = typeof cap === 'function' ? cap : cap === undefined ? (key: string): number => own.get(key) ?? DEFAULT_THRESHOLD : (): number => cap
  const base = accountPace(accounts, now, capOf)
  if (base === null || base.out) return base
  const launches = projectRunway({ accounts, now, launchCap: capOf }).pool.launches
  const toReset = hoursToFirstReset(accounts, now.getTime())
  if (launches.kind !== 'in' || toReset === null || toReset <= 0 || launches.hours >= toReset) return base
  const factor = Math.max(0, Math.min(1, launches.hours / toReset))
  if (factor >= base.factor) return base
  const hours = (h: number): string => `${Math.round(h)} h`
  const words = capWords(accounts.filter((a) => a.kind === 'claude-subscription').map((a) => capOf(a.key)), 'launch cap').replace(/^its launch cap$/, 'its launch caps')
  return { factor, out: false, reason: `Starts slowed: the pool reaches ${words} in ${hours(launches.hours)}, ${hours(toReset - launches.hours)} before the first weekly reset` }
}
