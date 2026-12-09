// FRAME-14 (#1728): turns the `cswap list` readings and the retained samples into the wall frame's token outlook.
import type { FrameTokens } from '@docketship/contracts'
import type { ParsedAccount } from './cswap-parse.js'

export interface TokenSample {
  at: string
  /** Pooled 5h headroom in percent points, summed over the accounts that can log in. */
  pooled: number
}

export type { FrameTokens }

export const NO_TOKENS: FrameTokens = { accounts: null, burnPctPerH: null, tokensLastTo: null, sevenDayWarning: false }

const MIN_MS = 60_000
const HOUR_MS = 3_600_000
const MIN_SPAN_MS = 30 * MIN_MS
/** Samples older than this leave the burn rate. */
export const SAMPLE_WINDOW_MS = 3 * HOUR_MS
const SEVEN_DAY_WARN_PCT = 85

export function pooledHeadroomOf(accounts: readonly ParsedAccount[]): number {
  let total = 0
  for (const a of accounts) if (!a.needsLogin && a.fiveHourUsedPct !== null) total += 100 - a.fiveHourUsedPct
  return total
}

/** Headroom spent per hour: the sum of the drops between consecutive samples over the span; a rise (a 5h reset) counts as 0. */
function burnOf(samples: readonly TokenSample[]): number | null {
  const first = samples[0]
  const last = samples[samples.length - 1]
  if (first === undefined || last === undefined) return null
  const span = Date.parse(last.at) - Date.parse(first.at)
  if (!(span >= MIN_SPAN_MS)) return null
  let spent = 0
  for (let i = 1; i < samples.length; i++) spent += Math.max(0, (samples[i - 1]?.pooled ?? 0) - (samples[i]?.pooled ?? 0))
  return Math.round((spent / (span / HOUR_MS)) * 100) / 100
}

export function tokenOutlook(samples: readonly TokenSample[], accounts: readonly ParsedAccount[], now: Date): FrameTokens {
  const nowMs = now.getTime()
  const burnPctPerH = burnOf(samples)
  const pool = accounts.filter((a) => !a.needsLogin)
  const pooled = pooledHeadroomOf(accounts)
  const resets = pool.flatMap((a) => (a.resetAt === null ? [] : [Date.parse(a.resetAt)])).filter((t) => t > nowMs)
  const nextReset = resets.length === 0 ? null : Math.min(...resets)
  let tokensLastTo: string | null = null
  if (burnPctPerH !== null) {
    const hoursToReset = nextReset === null ? Infinity : (nextReset - nowMs) / HOUR_MS
    tokensLastTo = burnPctPerH <= 0 || pooled >= burnPctPerH * hoursToReset ? 'after reset' : new Date(nowMs + (pooled / burnPctPerH) * HOUR_MS).toISOString()
  }
  return {
    accounts: accounts.map((a) => ({
      label: `Account ${a.index}`,
      leftPct: a.needsLogin || a.fiveHourUsedPct === null ? null : 100 - a.fiveHourUsedPct,
      resetAt: a.needsLogin ? null : a.resetAt,
      lastSeenMin: a.needsLogin && a.lastSeenAt !== null ? Math.max(0, Math.round((nowMs - Date.parse(a.lastSeenAt)) / MIN_MS)) : null,
    })),
    burnPctPerH,
    tokensLastTo,
    sevenDayWarning: pool.some((a) => a.sevenDayUsedPct !== null && a.sevenDayUsedPct > SEVEN_DAY_WARN_PCT),
  }
}
