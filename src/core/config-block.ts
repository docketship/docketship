// docketship#1045: a launch T3 refuses because a provider instance is disabled. Pure: the parse of T3's rejection text and the one shared reason the rows read.
import type { AutomationRecord, LaunchFailureCode, LaunchRecord, Row, SubjectKey, ThreadFacts } from './model.js'

export interface ConfigBlock {
  instance: string
  project: string
}

const DISABLED_INSTANCE = /Provider instance "([^"]+)" is disabled for project (\S+)/

/** The disabled instance and project a launch rejection names, or null for any other rejection. */
export function configBlockOf(text: string | null | undefined): ConfigBlock | null {
  const match = DISABLED_INSTANCE.exec(text ?? '')
  return match === null ? null : { instance: match[1]!, project: match[2]! }
}

/** A launch that failed with one of these never reached a working thread, whatever the PR or story: T3 refused or did not answer, or no project holds the repo. */
const CONFIG_FAULT_CODES: ReadonlySet<string> = new Set<LaunchFailureCode>(['t3-rejected', 't3-unreachable', 'no-project', 'config-blocked'])

export const isConfigFault = (code: string | null | undefined): boolean => code !== null && code !== undefined && CONFIG_FAULT_CODES.has(code)

/** How long automatic launches into a repo stop after T3 refused one for a disabled provider instance. */
export const CONFIG_FAULT_PAUSE_MS = 30 * 60_000

/** The one shared reason every row blocked by the same instance and project reads. */
export function configBlockedReason(block: ConfigBlock): string {
  return `provider instance "${block.instance}" is disabled for project ${block.project}`
}

// The bridge's reaction to such a launch: pure, it reads launch records, automation records and T3's thread listing, and writes nothing.
/** The launch records the sweep retries: the subject's row and the blocked record's thread id. */
export interface ConfigRetryPick {
  key: SubjectKey
  threadId: string
}

export interface ConfigRetryInput {
  /** Every launch record, newest first. */
  launches: readonly LaunchRecord[]
  automation: readonly AutomationRecord[]
  /** The threads T3 lists now. */
  threads: readonly ThreadFacts[]
  /** The rows the tick may act on (repo enabled, environment reachable), whose work reads `failed: config-blocked`. */
  rows: readonly Row[]
  queued: (key: SubjectKey) => boolean
  /** How many launches the hourly autostart rate still allows; null or undefined is no rate. */
  slotBudget?: number | null
}

/**
 * The blocked launches to retry on this tick, oldest first: each row whose work reads `failed: config-blocked`, whose record's
 * error text parses as a disabled-instance block, that has no `config-retry` record yet (the one sweep retry is spent), and
 * after whose own send T3 accepted and lists some launch on any instance. A launch since the block shows T3 is taking launches, and
 * the retry falls back to an enabled instance (#1004), so nothing ever launches on the blocked instance again and waiting on that
 * instance would hold the row for good. A row with no accepted launch since the block waits.
 */
export function pickConfigRetries(input: ConfigRetryInput): ConfigRetryPick[] {
  const listed = new Set(input.threads.map((t) => t.threadId))
  // The latest instant T3 accepted a launch that produced a listed thread.
  let lastAcceptedAt = -Infinity
  for (const record of input.launches) {
    if (record.errorCode !== null || !listed.has(record.threadId)) continue
    lastAcceptedAt = Math.max(lastAcceptedAt, Date.parse(record.sentAt ?? record.attemptedAt))
  }
  const swept = new Set(input.automation.filter((r) => r.rule === 'config-retry').map((r) => r.threadId))
  const recordOf = new Map(input.launches.map((l) => [l.threadId, l]))
  const picks: Array<ConfigRetryPick & { at: number }> = []
  for (const row of input.rows) {
    if (row.state.kind !== 'busy' || row.state.work.kind !== 'failed' || row.state.work.why !== 'config-blocked') continue
    if (input.queued(row.key)) continue
    const record = recordOf.get(row.state.work.launch.threadId)
    if (record === undefined || swept.has(record.threadId)) continue
    const block = configBlockOf(record.errorText)
    if (block === null) continue
    if (lastAcceptedAt <= Date.parse(record.sentAt ?? record.attemptedAt)) continue
    picks.push({ key: row.key, threadId: record.threadId, at: Date.parse(record.createdAt) })
  }
  const oldestFirst = picks.sort((a, b) => a.at - b.at).map(({ at: _at, ...pick }) => pick)
  return input.slotBudget == null ? oldestFirst : oldestFirst.slice(0, Math.max(0, input.slotBudget))
}
