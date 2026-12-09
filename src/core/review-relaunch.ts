// docketship#4984: a red PR row busy on a Review launch that read `failed: not-listed` gets one relaunch in place, 30 minutes after the failure (the docketship#1967 rule for a Fix launch, applied to a Review launch).
// The relaunch is a Retry: the launcher keeps the launch's thread id, command id and machine after `not-listed` (docketship#4405), so a thread that landed late comes back as the same thread.
// Before this, no code path retried a failed Review launch on a PR row, and the row sat in the Fix section until a Retry press.
// Pure: it reads rows, launch records and automation records, and writes nothing.
import { CONFIG_FAULT_PAUSE_MS } from './config-block.js'
import type { AutomationRecord, LaunchRecord, PrSnapshot, RepoPolicy, Row, SubjectKey } from './model.js'

export const REVIEW_RELAUNCH_RULE = 'review-relaunch'

/** docketship#5521: how long after an `internal` failure the Review relaunch runs (the `internal-retry` delay for a Fix launch). */
const INTERNAL_RELAUNCH_DELAY_MS = 10 * 60_000

interface ReviewRelaunchInput {
  rows: readonly Row[]
  /** This hub's launch records. */
  launches: readonly LaunchRecord[]
  automation: readonly AutomationRecord[]
  /** The PR snapshots: an `internal` failure's relaunch is once per head sha. */
  prs: readonly PrSnapshot[]
  /** The records of one PR row, when the caller keeps them by row (the hub's automation index); absent: `automation` is filtered. */
  recordsOf?: (key: SubjectKey) => readonly AutomationRecord[]
  /** The repo's autostart gate: undefined or a null `autostart` leaves the repo out, as for every automatic launch. */
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart'> | undefined
  nowMs: number
  queued: (key: SubjectKey) => boolean
  /** The most rows this tick may relaunch; absent or null: no limit. */
  slotBudget?: number | null
}

interface ReviewRelaunchPick {
  key: SubjectKey
  /** The failed Review launch's thread id. */
  threadId: string
  /** The `key` of the `review-relaunch` record: the launch's thread id after `not-listed`, `<head sha>:internal` after `internal`. */
  recordKey: string
}

/**
 * docketship#5521: the `key` of the `review-relaunch` record that spends the one relaunch of a failed Review launch, or null for a failure no relaunch covers.
 * A Retry of a `not-listed` launch keeps its thread id, so that id names the launch. A Retry of an `internal` launch mints a new thread id, so the head sha names it: one relaunch per head sha.
 */
export function reviewRelaunchKeyOf(row: Row, headSha: string | null): string | null {
  if (row.state.kind !== 'busy' || row.state.work.kind !== 'failed' || row.state.work.launch.kind !== 'review') return null
  if (row.state.work.why === 'not-listed') return row.state.work.launch.threadId
  return row.state.work.why === 'internal' && headSha !== null ? `${headSha}:internal` : null
}

/**
 * The `review-relaunch` records are written with the PR row's subject key as `threadId` and {@link reviewRelaunchKeyOf} as `key`. A Retry of a `not-listed` launch keeps the thread id,
 * so a second `not-listed` reads the same launch and finds its relaunch spent; a second `internal` failure on the head finds the head's.
 */
export function reviewRelaunchSpent(records: readonly AutomationRecord[], key: SubjectKey, recordKey: string): boolean {
  return records.some((r) => r.rule === REVIEW_RELAUNCH_RULE && r.threadId === key && r.key === recordKey)
}

/** The red PR rows busy on a Review launch T3 never listed, or one that failed `internal`, whose one relaunch is due, oldest failure first. */
export function pickReviewRelaunches(input: ReviewRelaunchInput): ReviewRelaunchPick[] {
  const recordOf = new Map(input.launches.map((l) => [l.threadId, l]))
  const headOf = new Map(input.prs.map((pr) => [pr.key, pr.headSha]))
  const picks: Array<ReviewRelaunchPick & { failedAt: number }> = []
  for (const row of input.rows) {
    if (row.kind !== 'pr') continue
    if (row.state.kind !== 'busy' || row.state.work.kind !== 'failed' || row.state.work.launch.kind !== 'review') continue
    if (row.state.facts.kind !== 'red') continue
    const work = row.state.work
    const internal = work.why === 'internal'
    if (!internal && work.why !== 'not-listed') continue
    const failedAt = Date.parse(work.at)
    if (!Number.isFinite(failedAt) || input.nowMs - failedAt < (internal ? INTERNAL_RELAUNCH_DELAY_MS : CONFIG_FAULT_PAUSE_MS)) continue
    // `not-listed` records no error code, so a launch with one failed for another reason, and that one is not retried here; an `internal` launch records exactly that code.
    const launch = recordOf.get(work.launch.threadId)
    if (launch === undefined || launch.kind !== 'review' || launch.errorCode !== (internal ? 'internal' : null) || launch.dismissedAt !== null) continue
    const recordKey = reviewRelaunchKeyOf(row, headOf.get(row.key) ?? null)
    if (recordKey === null) continue
    if (reviewRelaunchSpent(input.recordsOf === undefined ? input.automation : input.recordsOf(row.key), row.key, recordKey)) continue
    if (input.queued(row.key)) continue
    // The gate every automatic launch has: the repo lists an `autostart`.
    if ((input.policyOf(row.repo.toLowerCase())?.autostart ?? null) === null) continue
    picks.push({ key: row.key, threadId: launch.threadId, recordKey, failedAt })
  }
  const oldestFirst = picks.sort((a, b) => a.failedAt - b.failedAt).map(({ failedAt: _failedAt, ...pick }) => pick)
  return input.slotBudget == null ? oldestFirst : oldestFirst.slice(0, Math.max(0, input.slotBudget))
}
