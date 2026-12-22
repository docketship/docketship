// docketship#839: the bridge retries a stuck story run once, then asks the owner retry or drop. Pure: reads the row state and the `retry` automation records.
import { CONFIG_FAULT_PAUSE_MS, isConfigFault } from './config-block.js'
import type { AutomationRecord, IssueFacts, LaunchRecord, PresentAnnotations, RepoPolicy, RowState, SubjectKey } from './model.js'

/** What the bridge may retry: where a story run is stuck. `since` is set for a failed launch, which keeps its thread id across a Retry. */
export type Stuck =
  | { kind: 'thread'; threadId: string; since?: string }
  | { kind: 'no-thread' }
  // A story a settle already marked `needs-review` for an infrastructure ending (a run that ended before replying, or a thread with no typed ending). `threadId` is null for the untyped ending, whose marker names no thread.
  | { kind: 'settled'; threadId: string | null }

/** The review marker reason `settle-untyped` writes, and the one `settle-stalled` writes for a run that ended before the thread replied. Both writers and `unrepliedEnding` read these two. */
export const UNTYPED_ENDING_REASON = 'untyped thread ending'
export const unrepliedRunReason = (status: string, threadId: string): string => `run ${status} before replying (thread ${threadId})`
const UNREPLIED_RUN = /^run \S+ before replying \(thread (\S+)\)$/

/** The infrastructure ending a review row's detail names (docketship: a retry once instead of waiting on a Review press), or null for any other review reason. */
function unrepliedEnding(detail: string): { threadId: string | null } | null {
  if (detail === UNTYPED_ENDING_REASON) return { threadId: null }
  const match = UNREPLIED_RUN.exec(detail)
  return match === null ? null : { threadId: match[1] ?? null }
}

/** The stuck kind of a story row's state, or null when the row is not stuck: a run that errored, stalled or failed to launch, a thread that ended `missing` (docketship#1657), or a story marked active with no thread. */
export function stuckOf(state: RowState): Stuck | null {
  if (state.kind === 'idle') {
    if (state.t3 !== 'ok' || state.facts.kind !== 'needs-owner') return null
    if (state.facts.need === 'stopped') return { kind: 'no-thread' }
    // A thread that asked, claimed done or typed WAITING ON writes its own reason, which `unrepliedEnding` does not match.
    const unreplied = state.facts.need === 'review' ? unrepliedEnding(state.facts.detail) : null
    return unreplied === null ? null : { kind: 'settled', threadId: unreplied.threadId }
  }
  const work = state.work
  if (work.kind === 'stalled') return { kind: 'thread', threadId: work.thread.threadId }
  // #1045: a launch refused for a disabled provider instance is not a stuck run; the sweep retries it once the instance works again.
  if (work.kind === 'failed' && work.why === 'config-blocked') return null
  if (work.kind === 'failed') return { kind: 'thread', threadId: work.launch.threadId, since: work.at }
  // #817: a quota failure is not a stuck run; the quota rule relaunches it on the lane with room, or at the reset.
  if (work.kind === 'ended' && work.ending.kind === 'errored' && work.ending.reason !== 'quota') return { kind: 'thread', threadId: work.thread.threadId }
  // docketship#1657: `missing` is `silent` after the nudge cap, so the nudges are spent and the recovery is a Start new.
  if (work.kind === 'ended' && work.ending.kind === 'missing') return { kind: 'thread', threadId: work.thread.threadId }
  return null
}

/**
 * docketship#4856: a story run cut off before its ending line: its run ended `interrupted` (a quota error has its own relaunch), or its thread stopped with no ending after its nudges (`missing`).
 * Nobody else acts on such a run, so it is relaunched once whatever the repo's autostart says, and an open PR of the story is no reason to leave it.
 */
export function isCutOff(state: RowState): boolean {
  if (state.kind !== 'busy' || state.work.kind !== 'ended' || state.work.draining) return false
  const ending = state.work.ending
  return ending.kind === 'missing' || (ending.kind === 'errored' && ending.status === 'interrupted' && ending.reason !== 'quota')
}

/** The thread id a `retry` record names for a stuck row: the stuck thread, or the subject key when the stuck state names none. */
export const stuckThreadId = (stuck: Stuck | null, key: SubjectKey): string => (stuck?.kind === 'thread' ? stuck.threadId : stuck?.kind === 'settled' ? stuck.threadId ?? key : key)

/** The retry records of one subject. */
export const retryRecordsOf = (records: readonly AutomationRecord[], subject: SubjectKey): AutomationRecord[] =>
  records.filter((r) => r.rule === 'retry' && r.key === subject)

/** docketship#1876: the `retry` records of every subject in one pass, each subject's in ledger order. A subject with none is absent. The derive and `pickRetries` look rows up here instead of filtering the whole array per row. */
export function retryRecordsBySubject(records: readonly AutomationRecord[]): Map<SubjectKey, AutomationRecord[]> {
  const bySubject = new Map<SubjectKey, AutomationRecord[]>()
  for (const r of records) {
    if (r.rule !== 'retry' || r.key === null) continue
    const own = bySubject.get(r.key)
    if (own === undefined) bySubject.set(r.key, [r])
    else own.push(r)
  }
  return bySubject
}

/**
 * docketship#1686: the instant of the row's launch failure when it failed on a config fault after its last `retry` record; that retry ran no work, so it is not spent.
 * A `failed` record is the marker a throwing retry adds after its launch failed, so only the retry's own record dates the attempt. Null when the row's launch did not fail that way.
 */
function configFaultFailedAt(state: RowState, records: readonly AutomationRecord[]): number | null {
  if (state.kind !== 'busy' || state.work.kind !== 'failed' || !isConfigFault(state.work.why)) return null
  const failedAt = Date.parse(state.work.at)
  const attempted = Math.max(...records.filter((r) => r.value !== 'failed').map((r) => Date.parse(r.at)))
  return failedAt > attempted ? failedAt : null
}

/** Labels that keep a story out of an unattended start, whatever else it carries. `standing` is the audit digest: it never closes, so a thread on it ends and the next tick would start another. */
export const BLOCKING_LABELS = ['needs-decision', 'ready-for-human', 'standing']

/** docketship#5376: how long an `active` marker the hub cannot trace to its own launch holds the story after the issue's last update; `agent-in-progress` lapses after the same 24 h (src/github-writes/label-sync.ts). */
const UNSEEN_CLAIM_MS = 24 * 3_600_000

/**
 * docketship#5376: true when a thread the hub cannot see holds the story. A thread started by hand that files or picks up a story marks it `active` with `issue-status`, and the hub has no launch on
 * it, so its row reads "marked active, no live thread" from the first derive. The claim holds while the issue reads `active`, no hub launch names the story (a cleanup's does not count: it builds
 * nothing) or (docketship#5384) the marker names a thread no hub launch has, and the issue changed in the last {@link UNSEEN_CLAIM_MS}.
 */
export function unseenClaim(issue: Pick<IssueFacts, 'key' | 'marker' | 'updatedAt'>, launches: ReadonlyArray<Pick<LaunchRecord, 'subjectKey' | 'kind' | 'threadId'>>, nowMs: number): boolean {
  if (issue.marker?.status !== 'active') return false
  const key = issue.key.toLowerCase()
  // docketship#5384: an `active` marker that names a thread no hub launch has is a hand-started thread's claim, even when the hub launched the story earlier.
  const thread = issue.marker.thread
  const handStarted = thread !== undefined && !launches.some((launch) => launch.threadId === thread)
  if (!handStarted && launches.some((launch) => launch.kind !== 'cleanup' && launch.subjectKey.toLowerCase() === key)) return false
  return nowMs - Date.parse(issue.updatedAt) < UNSEEN_CLAIM_MS
}

/** What {@link decideRetry} reads besides the row's state and retry records: the story's issue, the repo's `autostart` policy (null: off), and the instant the decision is for. */
interface RetryContext {
  issue: Pick<IssueFacts, 'state' | 'labels' | 'parked' | 'closingPrs'>
  autostart: RepoPolicy['autostart']
  nowMs: number
  /** The row already has a launch queued. */
  queued?: boolean
  /** A Stop request for the errored run is pending, so the interrupt is not a failure to retry. */
  stopRequested?: boolean
  /** docketship#4856: the cut-off thread was not building the story (a discussion, a review), so its end earns no relaunch of its own and an open PR still holds the story. */
  notBuild?: boolean
  /** docketship#5376: {@link unseenClaim} holds the story, so a row with no thread is not stuck: its thread is one the hub did not start. */
  unseenClaim?: boolean
}

/** `act: true`: the bridge retries the row at `nowMs`. `act: false`: it does not, and `reason` says why in words the row's label can carry. */
type RetryDecision = { act: true; reason: null } | { act: false; reason: string }

/**
 * docketship#1935: the one decision whether the bridge retries a story row at an instant. `pickRetries` acts on it, and `retryStateOf` decides the row's "Retrying after T" label with it at T,
 * so the label cannot name a retry the pick skips. `records` are the subject's `retry` records.
 */
export function decideRetry(records: readonly AutomationRecord[], state: RowState, ctx: RetryContext): RetryDecision {
  const skip = (reason: string): RetryDecision => ({ act: false, reason })
  if (ctx.queued === true) return skip('queued')
  const stuck = stuckOf(state)
  if (stuck === null) return skip('not stuck')
  if (records.length > 0) {
    // docketship#1686: a retry whose launch failed on a config fault ran no work, so it is not spent once the pause ends.
    const failedAt = configFaultFailedAt(state, records)
    if (failedAt === null) return skip('retry spent')
    if (ctx.nowMs - failedAt < CONFIG_FAULT_PAUSE_MS) return skip('config-fault pause')
  }
  const reason = retryEligibilitySkip(state, ctx)
  return reason === null ? { act: true, reason: null } : skip(reason)
}

/**
 * The reason the story behind a row is not eligible for an automatic retry, whatever the row's retry records say; null when it is. docketship#1932 reads it for the failed launches `stuckOf` leaves out
 * (a config-blocked one), so a cause-cleared retry follows the same story rules as the ordinary retry: autostart policy, an open issue, no blocking label, no parked bullet, no open closing PR.
 */
export function retryEligibilitySkip(state: RowState, ctx: RetryContext): string | null {
  const work = state.kind === 'busy' ? state.work : null
  // docketship#1609: a failed launch is retried whoever pressed Start. A press by hand has no `approved` label to match and may sit in a repo with no `autostart`.
  // docketship#1657: a thread that stopped without an ending is the same case: nobody else acts on it, and the owner may have started it by hand. docketship#4856: so is an interrupted run.
  const cutOff = isCutOff(state) && ctx.notBuild !== true
  const anyStart = work?.kind === 'failed' || (work?.kind === 'ended' && work.ending.kind === 'missing') || cutOff
  if (ctx.autostart === null && !anyStart) return 'repo has no autostart'
  if (ctx.issue.state !== 'open') return 'issue closed'
  if (ctx.autostart !== null && !anyStart && !ctx.autostart.labels.every((label) => ctx.issue.labels.includes(label))) return 'missing autostart label'
  const blocking = BLOCKING_LABELS.find((label) => ctx.issue.labels.includes(label))
  if (blocking !== undefined) return `blocking label ${blocking}`
  if (ctx.issue.parked.length > 0) return 'parked'
  if (ctx.unseenClaim === true && stuckOf(state)?.kind === 'no-thread') return 'claimed by a thread the hub did not start'
  // docketship#4856: a cut-off run left its own PR unfinished, so the PR is the relaunch's work.
  if (ctx.issue.closingPrs.length > 0 && !cutOff) return 'open closing PR'
  if (work?.kind === 'ended' && work.ending.kind === 'errored') {
    if (work.ending.status === 'cancelled') return 'run cancelled'
    if (work.ending.status === 'interrupted' && ctx.stopRequested === true) return 'stop requested'
  }
  return null
}

/** A retry that has brought no new launch or thread this long after its record is spent: the start it asked for is not coming. A retry waiting for a slot reads `Queued`, which is drawn over this. */
const RETRY_LIMIT_MS = 30 * 60_000

/** What the page reads of a story's retry: `retry` is the annotation (null: none); `retryAfter` is set with `retrying` when the bridge waits out a config-fault pause; `retrySkip` says why the bridge will not retry a row waiting on that pause. */
interface RetryRead {
  retry: PresentAnnotations['retry'] | null
  retryAfter?: string
  retrySkip?: string
  /** Set with a `retrying` that names no instant: when it reads `exhausted` if nothing changes (ISO). */
  retryUntil?: string
}

/**
 * `retrying`: the bridge has started a retry and the stuck state it retried is still the row's. `exhausted`: the retry is spent
 * (its Start threw, the row is stuck on a different thread, the same launch failed after it, or `RETRY_LIMIT_MS` passed with no new launch) and the owner decides. Null: no retry yet, or the story is closed.
 * docketship#1694: a launch that failed on a config fault waits out its pause. docketship#1935: it reads `retrying` with the retry instant only when {@link decideRetry} acts at that instant;
 * otherwise it reads no retry and carries the skip reason.
 */
export function retryStateOf(records: readonly AutomationRecord[], subject: SubjectKey, state: RowState, ctx: RetryContext): RetryRead {
  const own = retryRecordsOf(records, subject)
  const newest = own[own.length - 1]
  // docketship#4856: the card of a cut-off run waits for the relaunch while `decideRetry` would send it.
  if (newest === undefined) return { retry: isCutOff(state) && decideRetry(own, state, { ...ctx, nowMs: 0 }).act ? 'due' : null }
  const stuck = stuckOf(state)
  if (stuck === null || ctx.issue.state !== 'open') return { retry: null }
  const failedAt = configFaultFailedAt(state, own)
  if (failedAt !== null) {
    const retryAt = failedAt + CONFIG_FAULT_PAUSE_MS
    const decision = decideRetry(own, state, { ...ctx, nowMs: retryAt })
    return decision.act ? { retry: 'retrying', retryAfter: new Date(retryAt).toISOString() } : { retry: null, retrySkip: decision.reason }
  }
  // A settled story is stuck again after a retry, so the retried thread failed too.
  if (own.some((r) => r.value === 'failed') || stuck.kind === 'no-thread' || stuck.kind === 'settled' || stuck.threadId !== newest.threadId) return { retry: 'exhausted' }
  if (stuck.since !== undefined && Date.parse(stuck.since) > Date.parse(newest.at)) return { retry: 'exhausted' }
  const until = Date.parse(newest.at) + RETRY_LIMIT_MS
  return ctx.nowMs >= until ? { retry: 'exhausted' } : { retry: 'retrying', retryUntil: new Date(until).toISOString() }
}

/** docketship#1609: a `restore` record's value is `failed: <why>` when the bridge's one restore of a missing worktree threw. */
const RESTORE_FAILED = 'failed: '

/** The value a failed restore records. */
export const restoreFailedValue = (why: string): string => `${RESTORE_FAILED}${why}`

/** Why the newest restore of each subject's missing worktree failed, by subject; a subject whose restore has not failed is absent. */
export function restoreFailuresOf(records: readonly AutomationRecord[]): Map<SubjectKey, string> {
  const failures = new Map<SubjectKey, string>()
  for (const r of records) {
    if (r.rule === 'restore' && r.key !== null && r.value?.startsWith(RESTORE_FAILED) === true) failures.set(r.key, r.value.slice(RESTORE_FAILED.length))
  }
  return failures
}

/** docketship#1609: the row label's prefix once a #838 cleanup thread covered the story and the problem is still there. */
export const CLEANUP_RAN_ONCE = 'Cleanup ran once, still: '
/** docketship#4313: the row label's prefix once two cleanups covered the same problem with no edit between and after them; the next step is the owner's. */
export const CLEANUP_RAN_TWICE = 'Waiting on the owner, cleanup ran twice: '

/** docketship#4313: one cleanup that covered a story: when its thread last moved (its launch's attempt while T3 lists no thread) and the problem the row showed when it was sent. */
export interface CleanupCover {
  movedAt: string
  problem: string
}

/** docketship#4313: a row's label without the prefix a cleanup hold adds. This is the problem a cleanup is sent for and compared on. */
export function cleanupProblemOf(label: string): string {
  for (const prefix of [CLEANUP_RAN_ONCE, CLEANUP_RAN_TWICE]) if (label.startsWith(prefix)) return label.slice(prefix.length)
  return label
}

/**
 * docketship#4313: the one test of whether a cleanup covers a story again: `open` (cover it), `ran-once` (a cleanup ran for this problem and nobody edited since) or `owner` (two did). `pickCleanups` skips a row the hold names and the page labels it. A story edited after its newest cover is `open`.
 * Unedited, it stays held when a cleanup was sent for the problem it still shows (`ran-once`), and is `open` when the problem changed. A problem two covers already carried is `owner`
 * whatever the newest cover was for, so A, B, A cannot cycle.
 */
export function cleanupHold(covers: readonly CleanupCover[], problem: string, issueUpdatedAt: string): 'open' | 'ran-once' | 'owner' {
  if (covers.length === 0) return 'open'
  const newest = covers.reduce((a, b) => (Date.parse(b.movedAt) > Date.parse(a.movedAt) ? b : a))
  if (Date.parse(issueUpdatedAt) > Date.parse(newest.movedAt)) return 'open'
  const bare = cleanupProblemOf(problem)
  if (covers.filter((c) => c.problem === bare).length >= 2) return 'owner'
  return newest.problem === bare ? 'ran-once' : 'open'
}

/**
 * docketship#1609: the #838 cleanups that covered `subject`, oldest first, each with the problem it was sent for. A launch that failed ran no work and is left out. `threadMovedAt` reads a thread's
 * last update from T3; a launch T3 does not list moved at its attempt. {@link cleanupHold} reads these, so the row label and the pick agree.
 */
export function cleanupCoversOfSubject(launches: readonly LaunchRecord[], subject: SubjectKey, threadMovedAt: (threadId: string) => string | undefined): CleanupCover[] {
  const covers: CleanupCover[] = []
  for (const l of launches) {
    if (l.kind !== 'cleanup' || l.errorCode !== null) continue
    const at = l.covers?.indexOf(subject) ?? -1
    if (at < 0) continue
    covers.push({ movedAt: threadMovedAt(l.threadId) ?? l.attemptedAt, problem: l.coverProblems?.[at] ?? '' })
  }
  return covers.sort((a, b) => Date.parse(a.movedAt) - Date.parse(b.movedAt))
}
