// #3317: when each account and the pool run out at the current pace. Pure: the stored readings (#3314), the clock and the OpenRouter weekly budget (#3316) come in as arguments.
// The burn per account and window is the least-squares slope of the readings in the last 120 minutes, after the newest reset. A 7-day projection is bounded by the window's
// reset ("lasts past reset") and by a cap: each account's launch cap (70, `DEFAULT_THRESHOLD`, until docketship#5026's measured reserve sets it) and 100 for interactive use. The 5-hour window only says "throttled until reset".
import { DEFAULT_THRESHOLD } from '../model-select/table.js'
import type { StoredAccountUsage } from './store.js'

const MIN_MS = 60_000
const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS
/** Readings older than this leave the slope. */
const FIT_WINDOW_MIN = 120
/** A slope needs this much time between its first and last reading after the newest reset. */
const MIN_SPAN_MIN = 30
/** A slope below this many percent points per hour reads `steady`. */
const STEADY_BELOW_PCT_PER_H = 1
const INTERACTIVE_CAP = 100

type Exhaustion =
  | { kind: 'in'; hours: number; at: string; label: string }
  | { kind: 'steady' }
  | { kind: 'out' }
  | { kind: 'lasts past reset'; resetAt: string }
  | { kind: 'unknown' }

type Throttle =
  | { kind: 'throttled'; inHours: number; until: string | null; label: string }
  | { kind: 'after reset' }
  | { kind: 'steady' }
  | { kind: 'unknown' }

/** What an account's projections were fitted from, for the card's "based on the last 2 h" note. */
interface AccountRunwayInputs {
  slope7dPctPerH: number | null
  readings7d: number
  slope5hPctPerH: number | null
  readings5h: number
  windowMinutes: number
}

interface AccountRunway {
  key: string
  label: string
  used7dPct: number
  /** At the launch cap. */
  launches: Exhaustion
  /** At 100% of the 7-day window. */
  interactive: Exhaustion
  throttle: Throttle
  inputs: AccountRunwayInputs
}

interface PoolRunway {
  launches: Exhaustion
  interactive: Exhaustion
  throttle: Throttle
  inputs: {
    /** The sum of the known 7-day slopes; null when no account has one. */
    slope7dPctPerH: number | null
    slope5hPctPerH: number | null
    windowMinutes: number
    /** Accounts with too little history for a 7-day slope; each adds 0 to the pooled slope. */
    accountsWithoutBurn: string[]
  }
}

interface OpenRouterRunway {
  kind: 'in' | 'steady' | 'lasts past reset' | 'unknown'
  usdLeft: number
  /** The week's allowance: the key's spend plus the dollars left (#3428). */
  allowanceUsd: number
  usdPerHour: number | null
  hours: number | null
  label: string
}

export interface Runway {
  at: string
  accounts: AccountRunway[]
  pool: PoolRunway
  openrouter: OpenRouterRunway | null
}

interface RunwayInput {
  accounts: readonly StoredAccountUsage[]
  now: Date
  /** The OpenRouter key's week so far (`WeeklyBudget` in `src/model-select/openrouter-week.ts`); omit when none is configured. */
  openrouter?: { spendUsd: number; remainingUsd: number; resetsAt: string | null }
  /** The launch cap: one number for every account, or (docketship#5026) each account's own cap by key. Default `DEFAULT_THRESHOLD`. */
  launchCap?: number | ((accountKey: string) => number)
}

interface Burn {
  slope: number | null
  readings: number
}

/** The readings of one window in the last 120 minutes, oldest first: each point's `at` and, when the point held, its `lastAt`. */
function windowSeries(account: StoredAccountUsage, name: '5h' | '7d', nowMs: number): Array<{ t: number; used: number }> {
  const since = nowMs - FIT_WINDOW_MIN * MIN_MS
  const series: Array<{ t: number; used: number }> = []
  for (const point of account.points) {
    const used = point.windows.find((w) => w.name === name)?.usedPct
    if (used === undefined) continue
    if (point.at >= since && point.at <= nowMs) series.push({ t: point.at, used })
    if (point.lastAt > point.at && point.lastAt >= since && point.lastAt <= nowMs) series.push({ t: point.lastAt, used })
  }
  return series.sort((a, b) => a.t - b.t)
}

/** Percent points per hour: the least-squares slope of the readings after the newest drop in used percent (a reset). Null under 30 minutes of them. */
function burnOf(series: ReadonlyArray<{ t: number; used: number }>): Burn {
  let start = 0
  for (let i = 1; i < series.length; i++) if ((series[i]?.used ?? 0) < (series[i - 1]?.used ?? 0)) start = i
  const kept = series.slice(start)
  const first = kept[0]
  const last = kept[kept.length - 1]
  if (first === undefined || last === undefined || last.t - first.t < MIN_SPAN_MIN * MIN_MS) return { slope: null, readings: kept.length }
  const xs = kept.map((p) => (p.t - first.t) / HOUR_MS)
  const meanX = xs.reduce((s, x) => s + x, 0) / kept.length
  const meanY = kept.reduce((s, p) => s + p.used, 0) / kept.length
  let num = 0
  let den = 0
  kept.forEach((p, i) => {
    const dx = (xs[i] ?? 0) - meanX
    num += dx * (p.used - meanY)
    den += dx * dx
  })
  // Two decimals, as the frame's burn rate does: the fit's float noise is far below the integer-percent readings it comes from.
  return { slope: den === 0 ? 0 : Math.round(Math.max(0, num / den) * 100) / 100, readings: kept.length }
}

/** `N min` under an hour, else `N h` rounded to the hour. */
function formatHours(hours: number): string {
  return hours < 1 ? `${Math.max(1, Math.round(hours * 60))} min` : `${Math.round(hours)} h`
}

/** Headroom over slope, bounded by the reset: `out` with no headroom, `unknown` with no slope, `steady` under 1%/h, `lasts past reset` when the exhaustion falls after it. */
function exhaustion(headroom: number, slope: number | null, resetAt: string | null, now: Date): Exhaustion {
  if (headroom <= 0) return { kind: 'out' }
  if (slope === null) return { kind: 'unknown' }
  if (slope < STEADY_BELOW_PCT_PER_H) return { kind: 'steady' }
  const hours = headroom / slope
  const at = new Date(now.getTime() + hours * HOUR_MS)
  if (resetAt !== null && at.getTime() > Date.parse(resetAt)) return { kind: 'lasts past reset', resetAt }
  return { kind: 'in', hours, at: at.toISOString(), label: formatHours(hours) }
}

/** `throttled in N h` when the 5-hour headroom is less than the burn times the hours to the earliest reset; `after reset` when it covers them. */
function throttleOf(headroom: number, slope: number | null, resetAt: string | null, now: Date): Throttle {
  if (slope === null) return { kind: 'unknown' }
  if (slope < STEADY_BELOW_PCT_PER_H) return { kind: 'steady' }
  const hoursToReset = resetAt === null ? Infinity : (Date.parse(resetAt) - now.getTime()) / HOUR_MS
  if (headroom >= slope * hoursToReset) return { kind: 'after reset' }
  const inHours = Math.max(0, headroom) / slope
  return { kind: 'throttled', inHours, until: resetAt, label: `throttled in ${formatHours(inHours)}` }
}

interface Reading {
  account: StoredAccountUsage
  used7d: number
  reset7d: string | null
  used5h: number | null
  reset5h: string | null
  burn7d: Burn
  burn5h: Burn
}

/** The account's newest 7-day reading and the burn fitted over both windows; null for an account with no 7-day reading. */
function readingOf(account: StoredAccountUsage, nowMs: number): Reading | null {
  const newest = account.points[account.points.length - 1]
  const seven = newest?.windows.find((w) => w.name === '7d')
  if (seven === undefined) return null
  const five = newest?.windows.find((w) => w.name === '5h')
  return {
    account,
    used7d: seven.usedPct,
    reset7d: seven.resetAt,
    used5h: five?.usedPct ?? null,
    reset5h: five?.resetAt ?? null,
    burn7d: burnOf(windowSeries(account, '7d', nowMs)),
    burn5h: burnOf(windowSeries(account, '5h', nowMs)),
  }
}

/** The earliest of `resets` that is still ahead of `nowMs`; null when none is. */
function earliestAhead(resets: ReadonlyArray<string | null>, nowMs: number): string | null {
  const ahead = resets.flatMap((r) => (r !== null && Date.parse(r) > nowMs ? [r] : []))
  return ahead.length === 0 ? null : ahead.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b))
}

const sumKnown = (slopes: ReadonlyArray<number | null>): number | null => {
  const known = slopes.filter((s): s is number => s !== null)
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0)
}

/** OpenRouter's week: dollars left, and the hours they last at this week's dollars per hour (spend over the hours since the week began). */
function openRouterRunway(budget: NonNullable<RunwayInput['openrouter']>, now: Date): OpenRouterRunway {
  const usdLeft = budget.remainingUsd
  const allowanceUsd = budget.spendUsd + budget.remainingUsd
  const left = `$${usdLeft.toFixed(2)} left this week`
  const hoursIn = budget.resetsAt === null ? 0 : (now.getTime() - (Date.parse(budget.resetsAt) - WEEK_MS)) / HOUR_MS
  if (!(hoursIn > 0)) return { kind: 'unknown', usdLeft, allowanceUsd, usdPerHour: null, hours: null, label: left }
  const usdPerHour = budget.spendUsd / hoursIn
  if (usdPerHour <= 0) return { kind: 'steady', usdLeft, allowanceUsd, usdPerHour, hours: null, label: `${left}; no spend this week` }
  const hours = usdLeft / usdPerHour
  const rate = `at this week's $${usdPerHour.toFixed(2)}/h`
  const hoursToReset = budget.resetsAt === null ? Infinity : (Date.parse(budget.resetsAt) - now.getTime()) / HOUR_MS
  if (hours > hoursToReset) return { kind: 'lasts past reset', usdLeft, allowanceUsd, usdPerHour, hours, label: `${left}; lasts past reset ${rate}` }
  return { kind: 'in', usdLeft, allowanceUsd, usdPerHour, hours, label: `${left}; ${rate}, ${formatHours(hours)}` }
}

/** One account's projection from its stored points, or null when it has no 7-day reading. */
function accountRunwayOf(r: Reading, now: Date, launchCap: number): AccountRunway {
  return {
    key: r.account.key,
    label: r.account.label,
    used7dPct: r.used7d,
    launches: exhaustion(launchCap - r.used7d, r.burn7d.slope, r.reset7d, now),
    interactive: exhaustion(INTERACTIVE_CAP - r.used7d, r.burn7d.slope, r.reset7d, now),
    throttle: r.used5h === null ? { kind: 'unknown' } : throttleOf(100 - r.used5h, r.burn5h.slope, r.reset5h, now),
    inputs: { slope7dPctPerH: r.burn7d.slope, readings7d: r.burn7d.readings, slope5hPctPerH: r.burn5h.slope, readings5h: r.burn5h.readings, windowMinutes: FIT_WINDOW_MIN },
  }
}

/** Projects a single stored account's 7-day and 5-hour windows without adding it to the Claude pool. Null when the account has no 7-day reading. */
export function projectAccountRunway(account: StoredAccountUsage, now: Date, launchCap: number = INTERACTIVE_CAP): AccountRunway | null {
  const r = readingOf(account, now.getTime())
  return r === null ? null : accountRunwayOf(r, now, launchCap)
}

/** The runway of every `claude-subscription` account with a 7-day reading, of their pool, and of the OpenRouter key. */
export function projectRunway(input: RunwayInput): Runway {
  const { now } = input
  const nowMs = now.getTime()
  const cap = input.launchCap
  const launchCapOf = typeof cap === 'function' ? cap : (): number => cap ?? DEFAULT_THRESHOLD
  const readings = input.accounts.filter((a) => a.kind === 'claude-subscription').flatMap((a) => readingOf(a, nowMs) ?? [])
  const accounts: AccountRunway[] = readings.map((r) => accountRunwayOf(r, now, launchCapOf(r.account.key)))
  const slope7d = sumKnown(readings.map((r) => r.burn7d.slope))
  const slope5h = sumKnown(readings.map((r) => r.burn5h.slope))
  const reset7d = earliestAhead(readings.map((r) => r.reset7d), nowMs)
  const headroom7d = (capOf: (accountKey: string) => number): number => readings.reduce((sum, r) => sum + Math.max(0, capOf(r.account.key) - r.used7d), 0)
  const fiveHour = readings.filter((r) => r.used5h !== null)
  const headroom5h = fiveHour.reduce((sum, r) => sum + (100 - (r.used5h ?? 100)), 0)
  return {
    at: now.toISOString(),
    accounts,
    pool: {
      launches: readings.length === 0 ? { kind: 'unknown' } : exhaustion(headroom7d(launchCapOf), slope7d, reset7d, now),
      interactive: readings.length === 0 ? { kind: 'unknown' } : exhaustion(headroom7d(() => INTERACTIVE_CAP), slope7d, reset7d, now),
      throttle: fiveHour.length === 0 ? { kind: 'unknown' } : throttleOf(headroom5h, slope5h, earliestAhead(fiveHour.map((r) => r.reset5h), nowMs), now),
      inputs: { slope7dPctPerH: slope7d, slope5hPctPerH: slope5h, windowMinutes: FIT_WINDOW_MIN, accountsWithoutBurn: readings.filter((r) => r.burn7d.slope === null).map((r) => r.account.key) },
    },
    openrouter: input.openrouter === undefined ? null : openRouterRunway(input.openrouter, now),
  }
}
