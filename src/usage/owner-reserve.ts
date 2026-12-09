// docketship#5026 + active-hours reserve decay: the share of each Claude account's week that the owner's own threads will need before the account resets. Pure: the stored account
// readings (`src/usage/store.ts`), the per-thread records (`src/usage/thread-usage-store.ts`), the saved default cap (Settings `modelSelect.threshold`, else 70), the active coding
// schedule (`src/usage/active-hours.ts`), and the clock come in.
// Reserved tokens have no carry-over value after a weekly reset: both the configured reserve (before 14 days of per-thread turns exist) and the measured owner reserve decay
// proportionally to the Mon–Fri 09:00–18:00 America/New_York active coding hours remaining before `resetAt`, approaching `MAX_DECAYED_CAP` (98%) right before off-hours/weekend resets.
import { DEFAULT_THRESHOLD } from '../model-select/table.js'
import { DEFAULT_ACTIVE_HOURS, remainingActiveFraction, type ActiveHoursSchedule } from './active-hours.js'
import type { StoredAccountUsage } from './store.js'

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS
/** The days of per-thread usage the average runs over, and the days that must exist before the measured cap replaces the configured one. */
const OWNER_WINDOW_DAYS = 14
/** Minimum 7-day `usedPct` required before trusting `usedPct / windowTokens` calibration (avoids noisy spikes right after a weekly reset). */
const MIN_CALIBRATION_USED_PCT = 10
/** Target ceiling as active coding hours before reset reach 0: just shy of 100%, keeping a small buffer against hard lockout while maximizing paid usage. */
export const MAX_DECAYED_CAP = 98

/** Who started a thread: the owner (`owner`: a thread he started by hand or with a press) or docketship's automation (a launch record with `autostart`). */
export type StartedBy = 'owner' | 'automation'

/** One turn of a thread: when it completed (epoch ms) and its weighted tokens. */
interface ThreadUsageTurn {
  id: string
  at: number
  tokens: number
}

/** One thread's usage as the hub stores it: its starter, the T3 instance and machine it ran on, and its turns. */
export interface ThreadUsageRecord {
  threadId: string
  startedBy: StartedBy
  machineId: string
  instanceId: string
  turns: ThreadUsageTurn[]
}

interface AccountReserve {
  key: string
  label: string
  /** The owner's average daily use of the account, in percent of its week; null when the account has no reading to calibrate against. */
  ownerDailyPct: number | null
  /** The reserve currently held for remaining active coding hours before reset; null when the account has no reset timestamp to decay against. */
  reservePct: number | null
  /** Effective launch cap (`0..100`) after active-hours reserve decay toward reset. */
  launchCap: number
  resetAt: string | null
}

export interface OwnerReserve {
  windowDays: typeof OWNER_WINDOW_DAYS
  /** Days between the oldest recorded turn and now, at most `OWNER_WINDOW_DAYS`. 0 with no thread usage. */
  dataDays: number
  /** True once `dataDays` reaches `OWNER_WINDOW_DAYS`; the measured owner burn replaces the configured `defaultCap` then. */
  measured: boolean
  accounts: AccountReserve[]
}

/** The account a thread ran on: the one whose sources name the thread's machine and instance. */
function accountOf(accounts: readonly StoredAccountUsage[], thread: ThreadUsageRecord): StoredAccountUsage | undefined {
  return accounts.find((a) => a.kind === 'claude-subscription' && (a.sources ?? []).some((s) => s.machineId === thread.machineId && s.instanceId === thread.instanceId))
}

const sumTokens = (turns: readonly ThreadUsageTurn[], from: number, to: number): number => turns.reduce((sum, t) => (t.at >= from && t.at <= to ? sum + t.tokens : sum), 0)

const clampPct = (n: number): number => Math.max(0, Math.min(100, n))

/** Decays the configured base reserve (`100 - baseCap`) by remaining active coding hours before `resetMs`. `baseCap === 0` stays 0 (explicitly disabled). */
function configuredReserve(baseCap: number, nowMs: number, resetMs: number, schedule: ActiveHoursSchedule): { reservePct: number | null; launchCap: number } {
  if (baseCap <= 0) return { reservePct: 100, launchCap: 0 }
  if (Number.isNaN(resetMs)) return { reservePct: null, launchCap: baseCap }
  const fraction = remainingActiveFraction(nowMs, resetMs, schedule)
  const reservePct = (100 - baseCap) * fraction
  const ceiling = Math.max(baseCap, MAX_DECAYED_CAP)
  return { reservePct, launchCap: Math.min(ceiling, Math.max(baseCap, 100 - reservePct)) }
}

export function ownerReserve(input: {
  accounts: readonly StoredAccountUsage[]
  threads: readonly ThreadUsageRecord[]
  now: Date
  /** Configured baseline cap (Settings `modelSelect.threshold`, else `DEFAULT_THRESHOLD` = 70). */
  defaultCap?: number
  /** Owner's active coding schedule for reserve decay (default: Mon–Fri 09:00–18:00 America/New_York). */
  activeHours?: ActiveHoursSchedule
}): OwnerReserve {
  const nowMs = input.now.getTime()
  const baseCap = clampPct(input.defaultCap ?? DEFAULT_THRESHOLD)
  const schedule = input.activeHours ?? DEFAULT_ACTIVE_HOURS
  const oldest = input.threads.flatMap((t) => t.turns.map((turn) => turn.at)).reduce<number | null>((min, at) => (min === null || at < min ? at : min), null)
  const dataDays = oldest === null ? 0 : Math.min(OWNER_WINDOW_DAYS, Math.floor((nowMs - oldest) / DAY_MS))
  const measured = dataDays >= OWNER_WINDOW_DAYS
  const accounts = input.accounts.filter((a) => a.kind === 'claude-subscription').flatMap((account): AccountReserve[] => {
    const seven = account.points[account.points.length - 1]?.windows.find((w) => w.name === '7d')
    const resetAt = seven?.resetAt ?? null
    const resetMs = resetAt === null ? NaN : Date.parse(resetAt)
    const fallback = (ownerDailyPct: number | null): AccountReserve => {
      const { reservePct, launchCap } = configuredReserve(baseCap, nowMs, resetMs, schedule)
      return { key: account.key, label: account.label, ownerDailyPct, reservePct, launchCap, resetAt }
    }
    if (baseCap <= 0 || seven === undefined) return [fallback(null)]
    const threads = input.threads.filter((t) => accountOf(input.accounts, t)?.key === account.key)
    const windowTokens = Number.isNaN(resetMs) ? 0 : threads.reduce((sum, t) => sum + sumTokens(t.turns, resetMs - WEEK_MS, nowMs), 0)
    if (windowTokens <= 0 || seven.usedPct < MIN_CALIBRATION_USED_PCT) return [fallback(null)]
    const pctPerToken = seven.usedPct / windowTokens
    const total14dTokens = threads.reduce((sum, t) => sum + sumTokens(t.turns, nowMs - OWNER_WINDOW_DAYS * DAY_MS, nowMs), 0)
    // A 14-day span overlaps the current 7d window (`seven.usedPct`) plus at most two prior 7d windows (<= 200%): any higher implied burn means `pctPerToken` or historical turn weights are distorted.
    if (total14dTokens * pctPerToken > 200 + seven.usedPct) return [fallback(null)]
    const ownerTokens = threads.filter((t) => t.startedBy === 'owner').reduce((sum, t) => sum + sumTokens(t.turns, nowMs - OWNER_WINDOW_DAYS * DAY_MS, nowMs), 0)
    const ownerDailyPct = (ownerTokens / OWNER_WINDOW_DAYS) * pctPerToken
    if (!measured) return [fallback(ownerDailyPct)]
    const fraction = remainingActiveFraction(nowMs, resetMs, schedule)
    const reservePct = ownerDailyPct * 7 * fraction
    const ceiling = ownerDailyPct === 0 ? 100 : MAX_DECAYED_CAP
    return [{ key: account.key, label: account.label, ownerDailyPct, reservePct, launchCap: Math.max(0, Math.min(ceiling, 100 - reservePct)), resetAt }]
  })
  return { windowDays: OWNER_WINDOW_DAYS, dataDays, measured, accounts }
}

/** Each account's launch cap: its computed one, else `defaultCap` (`DEFAULT_THRESHOLD` = 70) for an account the reserve does not list. */
export function launchCapsOf(reserve: OwnerReserve, defaultCap: number = DEFAULT_THRESHOLD): (accountKey: string) => number {
  const caps = new Map(reserve.accounts.map((a) => [a.key, a.launchCap]))
  const fallback = clampPct(defaultCap)
  return (key) => caps.get(key) ?? fallback
}
