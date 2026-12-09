// A Fix launch that failed with an `internal` error (a JavaScript exception in a launch step) retries once, 10 minutes after the failure, on the build that recorded it (reqts/internal-error-retry.md).
// The ordinary retry (docketship#839) covers `story` rows only and the build-change heal (`cause-cleared.ts`) waits for a deploy and reads story rows only, so a `pr:` row's failed Fix had no retry.
// Pure: it reads rows, launch records and automation records, and writes nothing.
import { isPromotionPr } from './facts.js'
import type { AutomationRecord, LaunchRecord, PrSnapshot, RepoPolicy, Row, SubjectKey } from './model.js'

/** How long after the failure the one retry runs. */
const INTERNAL_RETRY_DELAY_MS = 10 * 60_000

/** A subject with an `internal-retry` record this recent gets no second one, whatever thread id its next failure carries (each launch, and each Retry, mints a thread id). */
const INTERNAL_RETRY_CAP_MS = 24 * 3_600_000

export const INTERNAL_RETRY_RULE = 'internal-retry'

export interface InternalRetryInput {
  rows: readonly Row[]
  /** This hub's launch records. */
  launches: readonly LaunchRecord[]
  automation: readonly AutomationRecord[]
  prs: readonly PrSnapshot[]
  /** The repo's autostart gate: undefined or a null `autostart` leaves the repo out, as for every automatic launch. */
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart'> | undefined
  nowMs: number
  queued: (key: SubjectKey) => boolean
  /** The most rows this tick may retry; absent or null: no limit. */
  slotBudget?: number | null
}

export interface InternalRetryPick {
  key: SubjectKey
  /** The failed launch's thread id, which is also the `threadId` of the `internal-retry` record. */
  threadId: string
  /** The head sha the retried Fix runs on, which gets its `fix` record. */
  headSha: string
}

/** The failed `internal` launches whose retry is due, oldest failure first. */
export function pickInternalRetries(input: InternalRetryInput): InternalRetryPick[] {
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  const recordOf = new Map(input.launches.map((l) => [l.threadId, l]))
  const spentThreads = new Set<string>()
  const spentAt = new Map<SubjectKey, number>()
  for (const r of input.automation) {
    if (r.rule !== INTERNAL_RETRY_RULE) continue
    spentThreads.add(r.threadId)
    if (r.key !== null) spentAt.set(r.key, Math.max(spentAt.get(r.key) ?? -Infinity, Date.parse(r.at)))
  }
  const picks: Array<InternalRetryPick & { failedAt: number }> = []
  for (const row of input.rows) {
    if (row.kind !== 'pr') continue
    if (row.state.kind !== 'busy' || row.state.work.kind !== 'failed' || row.state.work.why !== 'internal') continue
    const work = row.state.work
    const launch = recordOf.get(work.launch.threadId)
    if (launch === undefined || launch.errorCode !== 'internal' || launch.dismissedAt !== null) continue
    const failedAt = Date.parse(work.at)
    if (!Number.isFinite(failedAt) || input.nowMs - failedAt < INTERNAL_RETRY_DELAY_MS) continue
    if (spentThreads.has(launch.threadId) || input.nowMs - (spentAt.get(row.key) ?? -Infinity) < INTERNAL_RETRY_CAP_MS) continue
    if (input.queued(row.key)) continue
    // The gate every automatic launch has: the repo lists an `autostart`.
    const autostart = input.policyOf(row.repo.toLowerCase())?.autostart ?? null
    if (autostart === null) continue
    // A Fix launch on a PR row: the Fix scan's own gates for a PR a Fix may not touch.
    if (work.launch.kind !== 'fix') continue
    const facts = row.state.facts
    const pr = prOf.get(row.key)
    if (facts.kind !== 'red' || facts.stackedOn !== undefined || pr === undefined || pr.headSha === null || isPromotionPr(pr)) continue
    picks.push({ key: row.key, threadId: launch.threadId, headSha: pr.headSha, failedAt })
  }
  const oldestFirst = picks.sort((a, b) => a.failedAt - b.failedAt).map(({ failedAt: _failedAt, ...pick }) => pick)
  return input.slotBudget == null ? oldestFirst : oldestFirst.slice(0, Math.max(0, input.slotBudget))
}
