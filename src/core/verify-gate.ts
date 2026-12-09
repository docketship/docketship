// docketship#4089 (reqts/policy-guards.md, "Verify gate on a settle"): a repo that sets `verify` has each done claim checked by its own command before the hub settles the thread. Pure: no I/O.
// The gate is folded from the thread's `verify-gate` automation records. A record's `key` is the done claim (the id of the thread's newest assistant message) and its `value` the state below.
import { isAttemptSubject } from './attempt-launch.js'
import type { AutomationRecord, IssueFacts, LaunchRecord, SubjectKey, ThreadFacts } from './model.js'
import { activeRun, claimsStoryDone, classifyEnding, currentThread, lastActivityAt, newestAssistantMessage, settledClaim, subjectOf } from './work.js'

/** The lines of output the agent keeps and the send-back quotes. The agent's tail runner keeps the same count (`reqts/policy-guards.md`). */
export const VERIFY_TAIL_LINES = 40

/** A repo's `verify` policy: the shell command, run in the thread's worktree, and how long it may take. */
export interface VerifyPolicy {
  cmd: string
  timeoutMs: number
}

export type VerifyNotRunWhy = 'agent-offline' | 'no-worktree' | 'timeout'

/** One gate state as a record holds it. `headSha` is the worktree's HEAD when the command ran; `by` is the ISO deadline of a run in flight. */
export type VerifyState =
  | { kind: 'running'; attempt: 1 | 2; by: string }
  | { kind: 'passed'; headSha: string }
  | { kind: 'sent-back'; headSha: string; code: number | null; cutLines: number; tail: string }
  | { kind: 'failed'; headSha: string | null; tail: string }
  | { kind: 'not-run'; why: VerifyNotRunWhy }

/** What the settle rule does with a done claim. */
type VerifyStep =
  /** The repo sets no `verify`: the claim settles as it always did. */
  | { kind: 'none' }
  /** The command passed for this claim: the claim settles. */
  | { kind: 'passed' }
  /** Run the command (attempt 2 carries the first run's head sha, so the agent refuses a claim that changed nothing). */
  | { kind: 'run'; attempt: 1 | 2; previousSha: string | null }
  /** A run's deadline passed with no result: record `not-run` (`timeout`). */
  | { kind: 'expire'; attempt: 1 | 2 }
  /** The first failure's output goes to the thread once. */
  | { kind: 'feedback'; text: string; headSha: string }
  /** A run or a send-back is in flight; the thread has nothing for the hub to do yet. */
  | { kind: 'wait' }
  /** The gate failed or never ran: the claim does not settle and the row reads `needs-owner` need `verify-failed`. */
  | { kind: 'stop' }

const NOT_RUN: readonly VerifyNotRunWhy[] = ['agent-offline', 'no-worktree', 'timeout']

/** The record `value` for a gate state. The first line names the state; a failure's output follows it. */
export function formatVerifyValue(state: VerifyState): string {
  switch (state.kind) {
    case 'running': return `running:${state.attempt}:${state.by}`
    case 'passed': return `passed:${state.headSha}`
    case 'sent-back': return `sent-back:${state.headSha}:${state.code ?? '-'}:${state.cutLines}\n${state.tail}`
    case 'failed': return `failed:${state.headSha ?? '-'}\n${state.tail}`
    case 'not-run': return `not-run:${state.why}`
  }
}

/** The state a record `value` holds; null for a value this module did not write. */
export function parseVerifyValue(value: string | null): VerifyState | null {
  if (value === null) return null
  const split = value.indexOf('\n')
  const head = split < 0 ? value : value.slice(0, split)
  const tail = split < 0 ? '' : value.slice(split + 1)
  const colon = head.indexOf(':')
  if (colon < 0) return null
  const kind = head.slice(0, colon)
  const rest = head.slice(colon + 1)
  if (kind === 'running') {
    const match = /^([12]):(.+)$/.exec(rest)
    return match?.[1] === undefined || match[2] === undefined ? null : { kind, attempt: match[1] === '1' ? 1 : 2, by: match[2] }
  }
  if (kind === 'passed' && rest !== '') return { kind, headSha: rest }
  if (kind === 'sent-back' && rest !== '') return sentBackOf(rest, tail)
  if (kind === 'failed' && rest !== '') return { kind, headSha: rest === '-' ? null : rest, tail }
  if (kind === 'not-run') {
    const why = NOT_RUN.find((w) => w === rest)
    return why === undefined ? null : { kind, why }
  }
  return null
}

/** A `sent-back` state from the text after its kind: `<sha>:<code>:<cutLines>`, or the bare `<sha>` older records hold (no exit code, no cut count). */
function sentBackOf(rest: string, tail: string): VerifyState | null {
  const [headSha, code, cut, ...extra] = rest.split(':')
  if (headSha === undefined || headSha === '') return null
  if (code === undefined) return { kind: 'sent-back', headSha, code: null, cutLines: 0, tail }
  const exit = code === '-' ? null : Number(code)
  const cutLines = Number(cut)
  if (extra.length > 0 || cut === undefined || (exit !== null && !Number.isInteger(exit)) || !Number.isInteger(cutLines) || cutLines < 0) return null
  return { kind: 'sent-back', headSha, code: exit, cutLines, tail }
}

/** The last `VERIFY_TAIL_LINES` lines of `tail`. */
function lastLines(tail: string): string {
  const lines = tail.replace(/\n+$/, '').split('\n')
  return lines.length <= VERIFY_TAIL_LINES ? lines.join('\n') : lines.slice(-VERIFY_TAIL_LINES).join('\n')
}

/** What the failed run did, in a sentence: the timeout, the exit code, or the absence of both. */
function sawOf(run: { code: number | null; timedOut: boolean }): string {
  if (run.timedOut) return 'the command timed out before it exited.'
  return run.code === null ? 'no exit code (a signal ended the command, or it never started).' : `exit code ${run.code}.`
}

/** The lines cut before the tail, as a clause for the tail's heading; empty when the run cut none. */
function cutNote(cutLines: number): string {
  if (cutLines <= 0) return ''
  return cutLines === 1 ? ' (1 earlier line was cut)' : ` (${cutLines} earlier lines were cut)`
}

/** The message the thread receives after its first failed run (docketship#4270: what the command should have done, what it did, and the Dead ends entry to write before the next edit). */
export function verifyFeedbackText(input: { cmd: string; tail: string; code: number | null; timedOut?: boolean; cutLines: number }): string {
  return [
    `The repo's verify command failed in your worktree: \`${input.cmd}\``,
    '',
    `Expected: \`${input.cmd}\` exits 0.`,
    `Saw: ${sawOf({ code: input.code, timedOut: input.timedOut === true })}`,
    '',
    `The last ${VERIFY_TAIL_LINES} lines of its output${cutNote(input.cutLines)}:`,
    '',
    '```',
    lastLines(input.tail),
    '```',
    '',
    'Before you edit code, add this failure under `## Dead ends` in the story record as `- <approach>: expected <X>, saw <Y>`, so a resumed thread does not repeat it.',
    'Then fix the failure, commit it, and end with the settle block again. The command runs once more; a second failure goes to the owner.',
  ].join('\n')
}

interface Newest {
  record: AutomationRecord
  state: VerifyState
}

/** The newest `verify-gate` record of these threads with a state this module wrote (the last one in record order wins a tie on `at`). */
function newestGate(records: readonly AutomationRecord[], ...threadIds: string[]): Newest | null {
  const threads = new Set(threadIds)
  let newest: Newest | null = null
  for (const record of records) {
    if (!threads.has(record.threadId) || record.rule !== 'verify-gate') continue
    const state = parseVerifyValue(record.value)
    if (state === null) continue
    if (newest === null || Date.parse(record.at) >= Date.parse(newest.record.at)) newest = { record, state }
  }
  return newest
}

/** The step the settle rule takes for the thread's done `claim`. */
export function verifyStepOf(input: { verify: VerifyPolicy | undefined; threadId: string; claim: string; records: readonly AutomationRecord[]; now: Date }): VerifyStep {
  const { verify, threadId, claim, records, now } = input
  if (verify === undefined) return { kind: 'none' }
  const newest = newestGate(records, threadId)
  if (newest === null) return { kind: 'run', attempt: 1, previousSha: null }
  const { record, state } = newest
  if (record.key === claim) {
    switch (state.kind) {
      case 'passed': return { kind: 'passed' }
      case 'running': return Date.parse(state.by) <= now.getTime() ? { kind: 'expire', attempt: state.attempt } : { kind: 'wait' }
      case 'sent-back': return records.some((r) => r.threadId === threadId && r.rule === 'verify-feedback' && r.key === claim) ? { kind: 'wait' } : { kind: 'feedback', text: verifyFeedbackText({ cmd: verify.cmd, tail: state.tail, code: state.code, cutLines: state.cutLines }), headSha: state.headSha }
      case 'failed':
      case 'not-run': return { kind: 'stop' }
    }
  }
  // A newer claim than the newest record: the thread went on after it.
  switch (state.kind) {
    case 'sent-back': return { kind: 'run', attempt: 2, previousSha: state.headSha }
    case 'failed': return { kind: 'stop' }
    case 'running': return Date.parse(state.by) <= now.getTime() ? { kind: 'run', attempt: 1, previousSha: null } : { kind: 'wait' }
    case 'passed':
    case 'not-run': return { kind: 'run', attempt: 1, previousSha: null }
  }
}

/** The `done-claimed` hold of a settled thread whose gate never passed (docketship#4791); `present` reads it to label the row. */
export const VERIFY_UNPASSED_HOLD = 'the verify command did not pass'

/** docketship#4824: the `done-claimed` hold of a thread settled in a repo that set `verify`, with no gate record for its done claim. docketship#4844: the merge lane's hold for a claim no verify run has checked reads the same text. */
export const VERIFY_NOT_RUN_HOLD = 'the verify command has not run'

/** docketship#4824: the subject of a repo's `verify-armed` records. Each says the repo's policy gained (`on`) or dropped (`off`) `verify`, as the hub read it at `at`. */
export const verifyArmedSubject = (repo: string): string => `verify-armed:${repo.toLowerCase()}`

/** The newest of `records` (a repo's `verify-armed` records) written at or before `atMs`. */
function newestArming(records: readonly AutomationRecord[], atMs: number): AutomationRecord | null {
  let newest: AutomationRecord | null = null
  for (const record of records) {
    if (record.rule !== 'verify-armed' || !(Date.parse(record.at) <= atMs)) continue
    if (newest === null || Date.parse(record.at) >= Date.parse(newest.at)) newest = record
  }
  return newest
}

/** docketship#4824: the `verify-armed` value the hub writes now: null while the repo's newest record already says what the policy says. A repo that never set `verify` gets no record. */
export function verifyArmingDue(setsVerify: boolean, records: readonly AutomationRecord[]): 'on' | 'off' | null {
  const held = newestArming(records, Number.POSITIVE_INFINITY)?.value ?? 'off'
  const want = setsVerify ? 'on' : 'off'
  return held === want ? null : want
}

/**
 * docketship#4824: true when the repo set `verify` at `settledAt`. With no `verify-armed` record at all the hub has not yet written when the repo set it, so the policy answers:
 * a claim in a repo that sets `verify` is held until the first record, and one settled before that record is released by it.
 */
function verifySetAt(settledAt: string, setsVerify: boolean, records: readonly AutomationRecord[]): boolean {
  if (!records.some((r) => r.rule === 'verify-armed')) return setsVerify
  return newestArming(records, Date.parse(settledAt))?.value === 'on'
}

/**
 * docketship#4791: why a settled thread's done claim may not close its story. The thread's newest gate is not `passed` (stopped, sent back, or still running): that reads the gate records and no policy,
 * so a repo that dropped `verify` afterwards, or a policy read that fell back to the default, does not release a claim the command did not pass.
 * docketship#4824: with no `passed` record keyed to this `claim`, the claim is held when the repo set `verify` at the settle (`armed`: the repo's `verify-armed` records).
 */
export function verifyCloseHold(input: { threadId: string; claim: string; settledAt: string; setsVerify: boolean; records: readonly AutomationRecord[]; armed: readonly AutomationRecord[] }): string | null {
  const newest = newestGate(input.records, input.threadId)
  if (newest !== null && newest.state.kind !== 'passed') return VERIFY_UNPASSED_HOLD
  if (newest !== null && newest.record.key === input.claim) return null
  return verifySetAt(input.settledAt, input.setsVerify, input.armed) ? VERIFY_NOT_RUN_HOLD : null
}

/**
 * docketship#4823: why the merge lane may not merge a PR that closes a story: the newest gate among the story's threads and the PR row's threads is not `passed`.
 * Null when it passed or none of them has a gate record. It reads the gate records and no policy. The owner's own Merge press does not read it.
 */
export function verifyMergeHold(threadIds: readonly string[], records: readonly AutomationRecord[]): string | null {
  const newest = newestGate(records, ...threadIds)
  return newest === null || newest.state.kind === 'passed' ? null : VERIFY_UNPASSED_HOLD
}

/** The open PR the lane reads: its row's subject, and the branch it merges. */
interface ClaimPr { key: SubjectKey; headRef: string }

interface UncheckedClaimInput {
  /** A story the PR closes; its repo sets `verify`. */
  story: Pick<IssueFacts, 'key' | 'repo' | 'number' | 'report'>
  pr: ClaimPr
  /** The threads bound to the story and to the PR row. */
  storyThreads: readonly ThreadFacts[]
  /** The launch records of the story and of the PR row. */
  storyLaunches: readonly LaunchRecord[]
  prLaunches: readonly LaunchRecord[]
  threadOf: (threadId: string) => ThreadFacts | undefined
  records: readonly AutomationRecord[]
}

/**
 * The threads whose done claim answers for the PR's code, each of which the settle rule runs `verify` for: a story launch that claims the story done or built the PR's branch
 * (an attempt's launch only on that branch), a `dk.` thread of the story with no launch record, and a Fix launched on the PR row.
 * A thread the hub runs no `verify` for (a hand-started one, a cleanup) is left out, so its done line holds nothing.
 */
function buildThreads(input: UncheckedClaimInput): ThreadFacts[] {
  const { story, pr, threadOf } = input
  const out = new Map<string, ThreadFacts>()
  const add = (thread: ThreadFacts | undefined): void => {
    if (thread !== undefined) out.set(thread.threadId, thread)
  }
  for (const launch of input.storyLaunches) {
    const onBranch = launch.branch === pr.headRef
    if (launch.kind === 'cleanup' || !(launch.subjectKey === story.key || (isAttemptSubject(launch.subjectKey) && onBranch))) continue
    const thread = threadOf(launch.threadId)
    if (thread !== undefined && (claimsStoryDone(launch.kind, thread, story.number) || thread.branch === pr.headRef)) add(thread)
  }
  const launched = new Set(input.storyLaunches.map((l) => l.threadId))
  for (const thread of input.storyThreads) {
    if (!launched.has(thread.threadId) && subjectOf(thread.threadId) === story.key && claimsStoryDone(undefined, thread, story.number)) add(thread)
  }
  for (const launch of input.prLaunches) {
    if (launch.kind === 'fix' && launch.subjectKey === pr.key) add(threadOf(launch.threadId))
  }
  return [...out.values()]
}

/** A thread created after `older` had `verify` pass after the claim at `claimedAt`: its run read the work that claim left. */
function passedSince(older: ThreadFacts, claimedAt: string, input: UncheckedClaimInput): boolean {
  return input.records.some((r) => {
    if (r.rule !== 'verify-gate' || r.threadId === older.threadId || parseVerifyValue(r.value)?.kind !== 'passed') return false
    const newer = input.threadOf(r.threadId)
    return newer !== undefined && Date.parse(newer.createdAt) > Date.parse(older.createdAt) && Date.parse(r.at) >= Date.parse(claimedAt)
  })
}

/**
 * docketship#4844: the build threads of the story or the PR whose done claim no verify run has checked. Three things end the wait: a gate record keyed to
 * the claim ({@link verifyMergeHold} then reads its state), a newer thread's pass after it, or a `settle-on-done` record covering it, after which the hub runs no `verify` for the claim.
 * A thread settled in T3 before the hub ran `verify` has none of the three, so its PR waits for the owner's own Merge press.
 */
export function uncheckedClaimThreads(input: UncheckedClaimInput): ThreadFacts[] {
  const current = currentThread(input.storyThreads)?.threadId
  return buildThreads(input).filter((thread) => {
    const claim = newestAssistantMessage(thread, false)
    if (claim === null) return false
    if (input.records.some((r) => r.rule === 'verify-gate' && r.threadId === thread.threadId && r.key === claim.id && parseVerifyValue(r.value) !== null)) return false
    if (settledClaim(input.records, thread.threadId, thread) || passedSince(thread, claim.createdAt, input)) return false
    // As the settle rule reads it; the story's typed report speaks for its current thread only.
    const report = thread.threadId === current ? input.story.report : undefined
    return classifyEnding(thread, activeRun(thread), { nudgeCapReached: false, repo: input.story.repo, ...(report === undefined ? {} : { report }) }).kind === 'claims-done'
  })
}

/**
 * docketship#4863: true when no thread in `threads` is still live, so `due()` plans no `verify-gate` for any of their claims (it plans one only for a live thread's ended run) and nothing releases the hold.
 * A thread settled in T3 or by a hub rule other than `settle-on-done`, an archived thread and a deleted one are not live.
 */
export function noRunComesFor(threads: readonly ThreadFacts[]): boolean {
  return threads.length > 0 && threads.every((t) => t.settledAt !== null || t.archivedAt !== null || t.deletedAt !== null)
}

/** The run statuses of a thread that is working: T3 prepares, queues, starts or runs it. A `waiting` run waits on someone else's answer, so it does not count. */
const WORKING_RUN_STATUSES: readonly string[] = ['preparing', 'queued', 'starting', 'running']

interface WorkingBuildInput extends UncheckedClaimInput {
  now: Date
  /** The policy's `stallLimitMs`: a thread quiet for this long no longer holds the PR. */
  stallLimitMs: number
}

/**
 * docketship#4864: the epoch ms at which the hold on a PR lapses, when a build thread of the story or the PR still works; null when none does. A build thread works while it is not
 * settled, archived or deleted, its newest run is preparing, queued, starting or running, and its newest message (or its open subagents') is younger than `stallLimitMs`. A thread whose
 * run ended, waits on an answer or went quiet holds nothing, so no stalled thread keeps a PR without an owner action. A passed or failed gate keyed to the thread's newest message
 * ends the wait too: {@link verifyMergeHold} then reads that gate. Callers re-derive at the returned time.
 */
export function workingBuildThreadUntil(input: WorkingBuildInput): number | null {
  let until: number | null = null
  for (const thread of buildThreads(input)) {
    if (thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null) continue
    const run = activeRun(thread)
    if (run === null || !WORKING_RUN_STATUSES.includes(run.status)) continue
    const claim = newestAssistantMessage(thread, false)
    if (claim !== null && input.records.some((r) => r.rule === 'verify-gate' && r.threadId === thread.threadId && r.key === claim.id && parseVerifyValue(r.value) !== null)) continue
    const stallAt = Date.parse(lastActivityAt(thread, { get: input.threadOf })) + input.stallLimitMs
    if (!(stallAt > input.now.getTime())) continue
    until = until === null ? stallAt : Math.max(until, stallAt)
  }
  return until
}

/** A stopped gate as its row shows it: why it stopped, the command, and the output tail (empty when the command never ran). A `failed` gate adds the head it read and when its output went to the thread. */
export interface VerifyFailure { why: 'failed' | VerifyNotRunWhy; tail: string; cmd: string; headSha?: string; sentAt?: string }

/** The row's detail for a stopped gate: what happened, the command, and the output tail. */
export function verifyFailureDetail(failure: VerifyFailure): string {
  const what = failure.why === 'failed' ? 'verify failed' : `verify did not run (${failure.why})`
  return failure.tail === '' ? `${what}: ${failure.cmd}` : `${what}: ${failure.cmd}\n${failure.tail}`
}

/** The failure the row shows: the newest gate's output and command when the gate stopped. Null when the gate did not stop. */
export function verifyFailureOf(input: { verify: VerifyPolicy | undefined; threadId: string; records: readonly AutomationRecord[] }): VerifyFailure | null {
  if (input.verify === undefined) return null
  const newest = newestGate(input.records, input.threadId)
  if (newest === null) return null
  const { state } = newest
  if (state.kind === 'failed') {
    const sent = input.records.find((r) => r.threadId === input.threadId && r.rule === 'verify-feedback')
    return { why: 'failed', tail: lastLines(state.tail), cmd: input.verify.cmd, ...(state.headSha === null ? {} : { headSha: state.headSha }), ...(sent === undefined ? {} : { sentAt: sent.at }) }
  }
  if (state.kind === 'not-run') return { why: state.why, tail: '', cmd: input.verify.cmd }
  return null
}
