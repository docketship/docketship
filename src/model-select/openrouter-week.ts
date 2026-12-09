/** #3316: the OpenRouter key's weekly allowance and this week's spend against it. Pure: the clock, the stored baseline and the config come in as arguments. */

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const
type Weekday = (typeof WEEKDAYS)[number]

/** One week's allowance and spend in USD. `key` reads the key's own weekly budget; `config` is `openrouter.weeklyAllowanceUsd` against the stored baseline. */
export interface WeeklyBudget {
  source: 'key' | 'config'
  allowanceUsd: number
  spendUsd: number
  /** Allowance minus spend, floored at 0. */
  remainingUsd: number
  /** The instant the week ends (ISO), or null when the key does not report one. */
  resetsAt: string | null
}

/** The key's `usage` (USD) at the start of a week, stored at the first reading after that week's boundary. */
export interface WeekBaseline {
  /** ISO instant of the week boundary this baseline belongs to. */
  weekStart: string
  usage: number
}

/** `openrouter.weeklyAllowanceUsd` and `openrouter.weekStarts` (default Monday 00:00 local). */
export interface WeeklyConfig {
  allowanceUsd: number
  weekStarts: Weekday
}

/** The latest 00:00 local on `weekStarts` at or before `now`. */
export function weekStartOf(now: Date, weekStarts: Weekday): Date {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
  const back = (start.getDay() - WEEKDAYS.indexOf(weekStarts) + 7) % 7
  start.setDate(start.getDate() - back)
  return start
}

/** The baseline for the week `now` falls in: the stored one while its boundary is the current one, else a new one at `usage` (the first reading after the boundary). */
export function advanceBaseline(stored: WeekBaseline | null, usage: number, now: Date, weekStarts: Weekday): WeekBaseline {
  const boundary = weekStartOf(now, weekStarts).toISOString()
  if (stored !== null && stored.weekStart === boundary) return stored
  return { weekStart: boundary, usage }
}

/** The config fallback for a key with no weekly reset of its own: spend is `usage` minus the baseline's usage, remaining is the allowance minus spend, floored at 0. */
export function weeklyFromConfig(config: WeeklyConfig, usage: number, baseline: WeekBaseline, now: Date): { budget: WeeklyBudget; baseline: WeekBaseline } {
  const current = advanceBaseline(baseline, usage, now, config.weekStarts)
  const spendUsd = Math.max(0, usage - current.usage)
  const resetsAt = new Date(current.weekStart)
  resetsAt.setDate(resetsAt.getDate() + 7)
  return {
    baseline: current,
    budget: { source: 'config', allowanceUsd: config.allowanceUsd, spendUsd, remainingUsd: Math.max(0, config.allowanceUsd - spendUsd), resetsAt: resetsAt.toISOString() },
  }
}
