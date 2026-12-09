// #3318: the body of `GET /api/runway`. Pure: the stored readings (#3314), the clock and the OpenRouter week (#3316) come in as arguments; `projectRunway` (#3317) supplies every projection.
import { launchCapsOf, ownerReserve, type OwnerReserve, type ThreadUsageRecord } from './owner-reserve.js'
import { projectAccountRunway, projectRunway, type Runway } from './runway.js'
import type { StoredAccountUsage } from './store.js'
import type { AccountSource, UsageKind, UsageWindow } from './provider.js'

const MIN_MS = 60_000
const HOUR_MS = 3_600_000
/** `series=24h` holds one point per 5 minutes, so at most 24 h / 5 min points per account. */
const SERIES_HOURS = 24
const SERIES_BUCKET_MS = 5 * MIN_MS
const SERIES_MAX_POINTS = (SERIES_HOURS * HOUR_MS) / SERIES_BUCKET_MS

type AccountProjection = Omit<Runway['accounts'][number], 'key' | 'label'>

interface RunwayAccount {
  key: string
  label: string
  /** #3448: `claude-subscription` for a T3 account, `openrouter` for an OpenRouter key. */
  kind: UsageKind
  /** #3448: the machines and T3 instances that read the account, the one whose reading the windows hold first; empty for an OpenRouter key. */
  sources: AccountSource[]
  /** #3452: dollars left in the period of an OpenRouter key's newest reading; null for a Claude account and for a reading stored before the field existed. */
  usdLeft: number | null
  /** The windows of the account's newest reading. */
  windows: UsageWindow[]
  /** Null for an account with no 7-day reading. */
  projection: AccountProjection | null
}

/** #3448: a T3 Claude instance that is not signed in: where it runs and T3's message (no email). */
interface RunwaySignInProblem {
  machineId: string
  instanceId: string
  message: string | null
}

/** The owner, 2026-11-25: an enabled T3 provider instance that is no Claude login, where it runs, T3's state and message. */
export interface RunwayProvider {
  machineId: string
  instanceId: string
  driver: string
  name: string
  status: string | null
  message: string | null
}

/** The owner, 2026-11-25: a machine whose T3 sources give no fresh read, and why. */
export interface RunwayMachineProblem {
  machineId: string
  message: string
}

export interface RunwayResponse {
  accounts: RunwayAccount[]
  /** #3448: instances that are not signed in; they are in no account. */
  signInProblems: RunwaySignInProblem[]
  /** The owner, 2026-11-25: every enabled provider besides the Claude logins, by machine. */
  providers: RunwayProvider[]
  /** The owner, 2026-11-25: the machines whose T3 report is missing or stale; their sources are an error, not a drop-out. */
  machineProblems: RunwayMachineProblem[]
  /** docketship#5026: the owner's average daily use of each Claude account over the last 14 days, the reserve he needs until its reset, and the launch cap that follows (100 minus the reserve once 14 days of usage exist, else 70). */
  reserve: OwnerReserve
  pool: Runway['pool']
  openrouter: Runway['openrouter']
  /** Per account key: `[epoch ms, 7-day used percent]`, oldest first. Empty unless the request asked for `series=24h`. */
  series: Record<string, Array<[number, number]>>
}

interface RunwayResponseInput {
  accounts: readonly StoredAccountUsage[]
  now: Date
  openrouter?: { spendUsd: number; remainingUsd: number; resetsAt: string | null }
  launchCap?: number
  /** Configured baseline cap (Settings `modelSelect.threshold`, else 70) fed into `ownerReserve` and active-hours decay. */
  defaultCap?: number
  /** docketship#5026: every thread's stored usage; absent or empty leaves each account decaying from `defaultCap`. */
  threads?: readonly ThreadUsageRecord[]
  /** #3448: the instances every machine reports as not signed in. */
  signInProblems?: readonly RunwaySignInProblem[]
  providers?: readonly RunwayProvider[]
  machineProblems?: readonly RunwayMachineProblem[]
  /** Add each account's 7-day readings of the last 24 hours. */
  series: boolean
}

/** The account's 7-day readings in the last 24 hours, one per 5-minute bucket (the newest in it), at most `SERIES_MAX_POINTS`, oldest first. */
function series24h(account: StoredAccountUsage, now: Date): Array<[number, number]> {
  const nowMs = now.getTime()
  const from = nowMs - SERIES_HOURS * HOUR_MS
  const buckets = new Map<number, [number, number]>()
  const samples = account.points
    .flatMap((point) => {
      const used = point.windows.find((w) => w.name === '7d')?.usedPct
      return used === undefined ? [] : point.lastAt > point.at ? [[point.at, used], [point.lastAt, used]] as const : [[point.at, used]] as const
    })
    .filter(([t]) => t >= from && t <= nowMs)
    .sort((a, b) => a[0] - b[0])
  for (const [t, used] of samples) buckets.set(Math.floor((t - from) / SERIES_BUCKET_MS), [t, used])
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, point]) => point).slice(-SERIES_MAX_POINTS)
}

/** Every stored account (Claude accounts first, then Antigravity, then OpenRouter) with its newest windows, its sources and its projection; the sign-in problems, the Claude pool, the OpenRouter week and, when asked, each account's 24-hour series. */
export function runwayResponse(input: RunwayResponseInput): RunwayResponse {
  const subscriptions = input.accounts.filter((a) => a.kind === 'claude-subscription')
  const antigravity = input.accounts.filter((a) => a.kind === 'antigravity')
  const reserve = ownerReserve({ accounts: subscriptions, threads: input.threads ?? [], now: input.now, ...(input.defaultCap === undefined ? {} : { defaultCap: input.defaultCap }) })
  const runway = projectRunway({ accounts: subscriptions, now: input.now, ...(input.openrouter === undefined ? {} : { openrouter: input.openrouter }), launchCap: input.launchCap ?? launchCapsOf(reserve, input.defaultCap) })
  const projected = new Map<string, AccountProjection>(runway.accounts.map(({ key, label: _label, ...projection }) => [key, projection]))
  for (const a of antigravity) {
    const p = projectAccountRunway(a, input.now)
    if (p !== null) {
      const { key, label: _label, ...projection } = p
      projected.set(key, projection)
    }
  }
  const ordered = [...subscriptions, ...antigravity, ...input.accounts.filter((a) => a.kind !== 'claude-subscription' && a.kind !== 'antigravity')]
  const weeklyAccounts = [...subscriptions, ...antigravity]
  return {
    accounts: ordered.map((a) => ({ key: a.key, label: a.label, kind: a.kind, sources: a.sources ?? [], usdLeft: a.points[a.points.length - 1]?.remainingUsd ?? null, windows: a.points[a.points.length - 1]?.windows ?? [], projection: projected.get(a.key) ?? null })),
    signInProblems: [...(input.signInProblems ?? [])],
    providers: [...(input.providers ?? [])],
    machineProblems: [...(input.machineProblems ?? [])],
    reserve,
    pool: runway.pool,
    openrouter: runway.openrouter,
    series: input.series ? Object.fromEntries(weeklyAccounts.flatMap((a) => ((points) => (points.length === 0 ? [] : [[a.key, points] as const]))(series24h(a, input.now)))) : {},
  }
}

/** An agent sends its T3 report every 5 minutes; a report older than this marks the machine. */
const STALE_REPORT_MS = 15 * MIN_MS

/** `20 min` under two hours, else `3 h`. */
const ageText = (ms: number): string => (ms < 2 * HOUR_MS ? `${Math.max(0, Math.floor(ms / MIN_MS))} min` : `${Math.floor(ms / HOUR_MS)} h`)

/**
 * The owner, 2026-11-25: each machine the hub lists or heard a T3 report from whose sources give no fresh read: its agent is not connected, its newest report is older than
 * {@link STALE_REPORT_MS}, or it sent none since a hub start longer ago than that. Ordered by machine id.
 */
export function machineProblemsOf(input: { machines: readonly string[]; connected: readonly string[]; reportAt: ReadonlyMap<string, string>; now: Date; startedAt: Date }): RunwayMachineProblem[] {
  const now = input.now.getTime()
  const connected = new Set(input.connected)
  const machines = [...new Set([...input.machines, ...input.reportAt.keys()])].sort((a, b) => a.localeCompare(b))
  return machines.flatMap((machineId): RunwayMachineProblem[] => {
    const at = input.reportAt.get(machineId)
    const age = at === undefined ? null : now - Date.parse(at)
    if (!connected.has(machineId)) return [{ machineId, message: age === null ? 'agent not connected' : `agent not connected · last T3 report ${ageText(age)} ago` }]
    if (age !== null) return age > STALE_REPORT_MS ? [{ machineId, message: `no T3 report for ${ageText(age)}` }] : []
    const up = now - input.startedAt.getTime()
    return up > STALE_REPORT_MS ? [{ machineId, message: `no T3 report since the hub started ${ageText(up)} ago` }] : []
  })
}
