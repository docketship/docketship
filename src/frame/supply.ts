// FRAME-11 (#1725): the supply block of the wall frame: how many stories autostart could start, how fast stories close, and so how many hours the agents keep working.
// It carries counts and one timestamp; it copies no title or body from an issue.
import type { FrameSupply } from '@docketship/contracts'
import type { AutomationRecord, IssueFacts, LaunchRecord, RepoPolicy, Row } from '../core/model.js'
import { cancelledThreadsOf, isAutostartEligible, isChainWaiting, openBlockersOf } from '../launch/autostart.js'
import { runningThreadCount } from '../launch/start-queue.js'

export type { FrameSupply }

const HOUR_MS = 3_600_000
const WINDOW_HOURS = 168

/** The thread states that hold a run slot, the ones {@link runningThreadCount} counts. */
const RUNNING_WORK: readonly string[] = ['starting', 'working', 'delegating']

/** A row key or an issue ref as `owner/repo#n`, lower case, so a `story:` subject key and a `blocked_by` ref compare equal. */
const refOf = (key: string): string => key.replace(/^[a-z]+:/, '').toLowerCase()

/** Hours to drain `queue` at `closesPerHour`, one decimal; null for a rate of 0, never Infinity. */
export function runwayOf(queue: number, closesPerHour: number): number | null {
  return closesPerHour > 0 ? Math.round((queue / closesPerHour) * 10) / 10 : null
}

/** A launch the autostart tick pressed: the parsed record's `autostart`, or the ledger row's args `overrides.autostart`. */
function isAutoLaunch(launch: LaunchRecord): boolean {
  if (launch.autostart === true) return true
  const overrides: unknown = typeof launch.args === 'object' && launch.args !== null && 'overrides' in launch.args ? launch.args.overrides : null
  return typeof overrides === 'object' && overrides !== null && 'autostart' in overrides && overrides.autostart === true
}

/** The launches created since local midnight, split into automatic (`overrides.autostart`) and manual. An adopted binding is not a launch. */
export function startsTodayOf(launches: readonly LaunchRecord[], now: Date): { auto: number; manual: number } {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const counts = { auto: 0, manual: 0 }
  for (const launch of launches) {
    if (launch.kind === 'adopted' || Date.parse(launch.createdAt) < midnight.getTime()) continue
    counts[isAutoLaunch(launch) ? 'auto' : 'manual']++
  }
  return counts
}

export interface SupplyInput {
  rows: readonly Row[]
  issues: readonly IssueFacts[]
  /** The same lookup the autostart tick uses (the allowlist applied). */
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart'> | undefined
  queued: (key: string) => boolean
  automation: readonly AutomationRecord[]
  launches: readonly LaunchRecord[]
  /** The bridge's thread cap, with the peer's usage counted when it is known (`localThreadCap`). */
  cap: number
  /** docketship#2500: the hold reason of `EffectiveLimits.loadHold`; absent when the load is within its limit. */
  loadHold?: string | undefined
  now: Date
}

export function buildSupply(input: SupplyInput): FrameSupply {
  const now = input.now.getTime()
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const cancelled = cancelledThreadsOf(input.automation, now)
  const rowOfRef = new Map(input.rows.map((row) => [refOf(row.key), row]))
  const memo = new Map<string, boolean>()
  const visiting = new Set<string>()

  /** FRAME-18: the story is startable now, or waits only on `blocked_by` links that close without James: each is startable, running, in review, closed, or itself such a story. */
  function counts(row: Row): boolean {
    const known = memo.get(row.key)
    if (known !== undefined) return known
    if (visiting.has(row.key)) return false
    const autostart = input.policyOf(row.repo)?.autostart ?? null
    if (autostart === null) return false
    visiting.add(row.key)
    const issue = issueOf.get(row.key)
    const opts = { queued: input.queued(row.key), cancelledThreads: cancelled.get(row.key)?.size ?? 0, launches: input.launches }
    const result = isAutostartEligible(row, issue, autostart, opts) || (issue !== undefined && isChainWaiting(row, issue, autostart, opts) && openBlockersOf(issue).every(resolves))
    visiting.delete(row.key)
    memo.set(row.key, result)
    return result
  }

  /** FRAME-18: the blocker named by `ref` finishes with no human step. A row no source lists, and a thread that asks, ended or stalled, do not. */
  function resolves(ref: string): boolean {
    const row = rowOfRef.get(refOf(ref))
    if (row === undefined) return false
    if (row.state.kind === 'busy') return RUNNING_WORK.includes(row.state.work.kind) || row.state.facts.kind === 'in-review'
    return row.state.facts.kind === 'closed' || row.state.facts.kind === 'in-review' || counts(row)
  }

  const queue = input.rows.filter(counts).length
  const since = now - WINDOW_HOURS * HOUR_MS
  const closes = input.issues.filter((i) => i.kind === 'story' && i.state === 'closed' && i.stateReason?.toLowerCase() === 'completed' && Date.parse(i.closedAt ?? '') >= since && Date.parse(i.closedAt ?? '') <= now).length
  const closesPerHour = closes / WINDOW_HOURS
  const runwayH = runwayOf(queue, closesPerHour)
  return {
    queue,
    closesPerHour: Math.round(closesPerHour * 100) / 100,
    runwayH,
    dryAt: runwayH === null ? null : new Date(now + runwayH * HOUR_MS).toISOString(),
    autostartFull: runningThreadCount(input.rows) >= input.cap,
    startsToday: startsTodayOf(input.launches, input.now),
    ...(input.loadHold === undefined ? {} : { loadHold: input.loadHold }),
  }
}
