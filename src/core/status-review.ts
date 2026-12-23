// docketship#303: the daily status review. It reads state the hub already holds (issues, PRs, derived rows) and lists the stalls that no single row shows: an owner-waiting story that holds other stories,
// a red PR whose MoSCoW review names an older head, a row that reads "checks failing" while GitHub reports every check on the head passing, and a ready story no thread has started in a day.
// docketship#316 adds the thread kinds (`status-review-threads.ts`): a thread that outlives its subject, one its row no longer carries, a row whose thread ended with no outcome, an owner step
// that waited over 3 days, and an after-merge step a merged PR left. A launch that failed is `start-failed`, and a ready story that only lacks the `approved` label is `needs-approval`.
// It repairs nothing; each stall names the hub verb or owner step that clears it. Pure: no clock, no I/O.
import type { AutomationRecord, IssueFacts, PrSnapshot, SubjectKey, ThreadFacts, ThreadLaunch } from './model.js'
import { failsMoscowReview } from './process-checks.js'
import { NOT_APPROVED } from './story-state.js'
import { reviewThreadStalls, type StatusReviewRow, type ThreadStallKind } from './status-review-threads.js'

export type { StatusReviewRow }

export type { Stall as ReviewStall }

export { DEFAULT_STATUS_REVIEW, readStatusReviewSetting, STATUS_REVIEW_KEY, statusReviewCron, type StatusReviewRepairKind, type StatusReviewSetting } from './status-review-setting.js'

/** The record rule and the effect-claim subject of the review. */
export const STATUS_REVIEW_RULE = 'status-review'

/** A blocker reports only when it holds at least this many open stories; one story waiting on one blocker is the ordinary case. */
export const STATUS_REVIEW_DEPENDENTS_MIN = 2

/** A ready story reports once it has sat idle (no change to its issue) for more than this long. */
const STATUS_REVIEW_READY_IDLE_MS = 24 * 60 * 60_000

type StallKind = 'owner-blocker' | 'stale-review' | 'checks-disagree' | 'ready-no-thread' | 'needs-approval' | 'start-failed' | ThreadStallKind

interface Stall {
  kind: StallKind
  /** The subject key of the story or PR the stall sits on. */
  subject: SubjectKey
  /** The thread a thread kind is about; absent on every other kind and on an owner step no thread carries. */
  threadId?: string
  /** The repair the hub would make: `settle` or `restart` a thread, or start a `review` on a stale one. docketship#317 makes `settle` and `review` once the owner turns the kind on; `restart` stays a list entry. Absent on every other kind and on an owner step. */
  repair?: 'settle' | 'restart' | 'review' | 'retry'
  /** The PR head a `stale-review` stall names; absent on every other kind. */
  headSha?: string
  /** The failure code a `start-failed` stall's launch ended with; absent on every other kind. */
  failure?: string
  /** How many open stories an `owner-blocker` holds; absent on every other kind. */
  held?: number
  /** docketship#318: the instant (ISO) an owner step began to wait, so the morning card can show its age. Set on `owner-blocker`, `owner-step-waiting` and `after-merge-step`; absent on every other kind. */
  since?: string
  /** One sentence naming what is stuck. */
  detail: string
  /** The hub verb or owner step that clears it. */
  clears: string
}

export interface StatusReviewInput {
  now: Date
  issues: readonly IssueFacts[]
  prs: readonly PrSnapshot[]
  rows: readonly StatusReviewRow[]
  /** docketship#316: every thread the hub holds, its launch records and its automation records. Absent: the thread kinds list nothing. */
  threads?: readonly ThreadFacts[]
  launches?: readonly ThreadLaunch[]
  automation?: readonly AutomationRecord[]
  /**
   * Why each ready story has not started (`readyNote`), by lowercase `owner/repo#N`: null when autostart should have started it. Absent: unknown, and every idle ready story lists as `ready-no-thread`;
   * a story the map does not hold is left out.
   */
  readyNotes?: ReadonlyMap<string, string | null>
}

const PASSING = new Set(['success', 'neutral', 'skipped'])

/** True when every context of the head rollup passes; without a read of the contexts, GitHub's own rollup decides. */
function everyCheckPasses(pr: PrSnapshot): boolean {
  const contexts = pr.checkContexts
  if (contexts !== undefined && contexts.length > 0) return contexts.every((c) => PASSING.has((c.conclusion ?? c.state ?? '').toLowerCase()))
  return pr.checks === 'success' && (pr.failingChecks ?? []).length === 0
}

const refOf = (issue: IssueFacts): string => `${issue.repo.toLowerCase()}#${issue.number}`

function ownerBlockers(input: StatusReviewInput): Stall[] {
  const byRef = new Map(input.issues.map((issue) => [refOf(issue), issue]))
  const rowOf = new Map(input.rows.map((row) => [row.key, row]))
  const held = new Map<string, IssueFacts[]>()
  for (const issue of input.issues) {
    if (issue.state !== 'open' || issue.kind !== 'story') continue
    for (const blocker of issue.blockedBy) if (blocker.state === 'open') held.set(blocker.ref, [...(held.get(blocker.ref) ?? []), issue])
  }
  const stalls: Stall[] = []
  for (const [ref, dependents] of held) {
    const blocker = byRef.get(ref)
    if (blocker === undefined || blocker.state !== 'open' || dependents.length < STATUS_REVIEW_DEPENDENTS_MIN) continue
    const waiting = blocker.labels.includes('needs-decision') || blocker.parked.length > 0 || rowOf.get(blocker.key)?.presentation.section === 'needs-you'
    if (!waiting) continue
    const names = dependents.map((d) => refOf(d)).join(', ')
    stalls.push({
      kind: 'owner-blocker',
      subject: blocker.key,
      held: dependents.length,
      since: blocker.updatedAt,
      detail: `${ref} waits on the owner and holds ${dependents.length} stories: ${names}`,
      clears: `answer the parked question on ${blocker.url}`,
    })
  }
  return stalls.sort((a, b) => (b.held ?? 0) - (a.held ?? 0) || a.subject.localeCompare(b.subject))
}

function staleReviews(input: StatusReviewInput): Stall[] {
  return input.prs
    .filter((pr) => pr.headSha !== null && pr.reviewedSha !== null && pr.reviewedSha !== pr.headSha && failsMoscowReview(pr))
    .map((pr) => ({
      kind: 'stale-review' as const,
      subject: pr.key,
      repair: 'review' as const,
      ...(pr.headSha === null ? {} : { headSha: pr.headSha }),
      detail: `${pr.repo}#${pr.number} fails moscow-review, and its newest review names ${pr.reviewedSha?.slice(0, 7)} while the head is ${pr.headSha?.slice(0, 7)}`,
      clears: `press Review on ${pr.key} to review the current head`,
    }))
}

function checksDisagree(input: StatusReviewInput): Stall[] {
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  const stalls: Stall[] = []
  for (const row of input.rows) {
    const facts = row.state.facts
    if (row.kind !== 'pr' || facts.kind !== 'red' || !facts.why.includes('checks')) continue
    const pr = prOf.get(row.key)
    if (pr === undefined || !everyCheckPasses(pr)) continue
    stalls.push({
      kind: 'checks-disagree',
      subject: row.key,
      detail: `${pr.repo}#${pr.number} reads "checks failing" while every check on its head passes on GitHub`,
      clears: `press rerun-checks on ${row.key}; the row reason is docketship#95`,
    })
  }
  return stalls
}

function readyNoThread(input: StatusReviewInput): Stall[] {
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const stalls: Stall[] = []
  for (const row of input.rows) {
    if (row.kind !== 'story' || row.presentation.section !== 'ready' || row.state.kind !== 'idle') continue
    const issue = issueOf.get(row.key)
    if (issue === undefined || issue.state !== 'open') continue
    const idleMs = input.now.getTime() - Date.parse(issue.updatedAt)
    if (!(idleMs > STATUS_REVIEW_READY_IDLE_MS)) continue
    const note = input.readyNotes === undefined ? null : input.readyNotes.get(refOf(issue))
    if (note === NOT_APPROVED) {
      stalls.push({ kind: 'needs-approval', subject: row.key, detail: `${refOf(issue)} is ready, and its repo starts only stories labeled approved`, clears: `add the approved label to ${issue.url}` })
      continue
    }
    // Any other reason (slots full, autostart off or paused, a load hold) is one the hub gave on purpose, so the story is not stuck.
    if (note !== null) continue
    stalls.push({
      kind: 'ready-no-thread',
      subject: row.key,
      detail: `${refOf(issue)} has been ready with no thread for ${Math.floor(idleMs / 3_600_000)} hours`,
      clears: `press Start on ${row.key}`,
    })
  }
  return stalls
}

/** Rows whose launch failed. A disabled provider instance is left out: only the owner can enable it, and the hub retries by itself once it is. */
function failedStarts(input: StatusReviewInput): Stall[] {
  return input.rows.flatMap((row): Stall[] => {
    if (!isRetriedNightly(row)) return []
    return [{ kind: 'start-failed', subject: row.key, repair: 'retry', failure: row.state.work.why, detail: `${row.key.slice(row.key.indexOf(':') + 1)} did not start (${row.state.work.why})`, clears: `press Retry on ${row.key}` }]
  })
}

type FailedRow = { state: { kind: 'busy'; work: { kind: 'failed'; why: string } } }

/** True for a row whose launch failed for a reason the nightly review retries. */
export function isRetriedNightly<R extends Pick<StatusReviewRow, 'state'>>(row: R): row is R & FailedRow {
  return row.state.kind === 'busy' && row.state.work.kind === 'failed' && row.state.work.why !== 'config-blocked'
}

/** Every stall in the state, grouped by kind in the order of {@link StallKind}, each group in subject order. */
export function reviewStalls(input: StatusReviewInput): Stall[] {
  const bySubject = (a: Stall, b: Stall): number => a.subject.localeCompare(b.subject)
  return [...ownerBlockers(input), ...staleReviews(input).sort(bySubject), ...checksDisagree(input).sort(bySubject), ...readyNoThread(input).sort(bySubject), ...failedStarts(input).sort(bySubject), ...reviewThreadStalls(input)]
}
