// #817: reads a failed run's error text for a provider quota error. Pure; ./work.js and the model selector share it.

/** A provider quota error: the lane that ran out and when it resets, if the error says. */
export interface QuotaError {
  lane: 'claude' | 'openrouter'
  resetAt: string | null
}

const OPENROUTER_CREDIT = /requires more credits|would exceed your available credits|key limit exceeded|usage limit reached/i
const CLAUDE_LIMIT = /hit your (?:weekly|5-hour|usage|session) limit|claude (?:api )?(?:usage limit|rate limit reached)|weekly limit reached/i
const RESET_ISO = /resets\s+(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i
const RESET_CLOCK = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i

/** The next local time after `after` that reads `hour:minute`. */
function nextClock(after: Date, hour: number, minute: number): Date {
  const next = new Date(after)
  next.setHours(hour, minute, 0, 0)
  if (next.getTime() <= after.getTime()) next.setDate(next.getDate() + 1)
  return next
}

/**
 * Reads a failed run's error text. Null when it is not a quota error. `now` is the instant the error happened: a clock-only reset
 * ("resets 8am") resolves to the next 8am after it, or to the ISO instant the text carries (else null) when `now` is an invalid date (#2059).
 */
export function quotaOf(message: string, now: Date): QuotaError | null {
  const iso = RESET_ISO.exec(message)
  if (OPENROUTER_CREDIT.test(message)) return { lane: 'openrouter', resetAt: iso?.[1] ?? null }
  if (!CLAUDE_LIMIT.test(message)) return null
  const clock = RESET_CLOCK.exec(message)
  if (clock?.[1] === undefined || clock[3] === undefined) return { lane: 'claude', resetAt: iso?.[1] ?? null }
  if (Number.isNaN(now.getTime())) return { lane: 'claude', resetAt: iso?.[1] ?? null }
  const hour = (Number(clock[1]) % 12) + (clock[3].toLowerCase() === 'pm' ? 12 : 0)
  return { lane: 'claude', resetAt: nextClock(now, hour, Number(clock[2] ?? 0)).toISOString() }
}


/** docketship#5439: a provider's own quota message ("You have reached your Antigravity quota for this period."), for a provider the lane model (`quotaOf`) has no lane for. */
export interface ProviderQuota {
  provider: string
  /** The ISO instant the message names (`resets 2026-11-30T09:00:00Z`), else null: the Antigravity message carries none. */
  resetAt: string | null
}

const PROVIDER_QUOTA = /you have reached your (\S+(?: \S+)?) quota\b/i

/** Null when the message is not a provider quota message. A lane quota error (`quotaOf`) is not one: the bridge relaunches those on the lane with room. */
export function providerQuotaOf(message: string): ProviderQuota | null {
  const provider = PROVIDER_QUOTA.exec(message)?.[1]
  if (provider === undefined) return null
  return { provider, resetAt: RESET_ISO.exec(message)?.[1] ?? null }
}
