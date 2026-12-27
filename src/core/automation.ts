// Row lifecycle (reqts/row-lifecycle.md §5.3): which automation is due. Pure: the runtime writes the ledger
// record and sends the message; this module only decides.

import { spentMergeRecord } from './merge-spent.js'
import { baseKeyOf, updatedHeads, updateHolds as updateHoldsOf, updateHoldReason, UPDATING_REASON } from './merge-update-hold.js'
import { clearedAtOf } from './merge-refusal.js'
import type {
  AutomationAction,
  AutomationRecord,
  Budgets,
  Ending,
  Facts,
  IssueFacts,
  LaunchRecord,
  MessageFacts,
  PolicySnapshot,
  PrSnapshot,
  Row,
  SubjectKey,
  ThreadFacts,
} from './model.js'
import { RECOMMENDATION_NUDGE } from './recommendation-line.js'
import { DEFAULT_REPO_POLICY, isLiveRun, isSettledRun, NO_STORIES_HEADING, OWNER_WAIT } from './model.js'
import { closedAsOf, openBaseOf, supersededHold } from './facts.js'
import { reportsPassedVerification } from './epic-verified.js'
import { attemptHoldOf, isAttemptSubject, storyOfSubject } from './attempt-launch.js'
import { parseGoalLine } from './goal.js'
import { guardActions, type StoryTurns } from './provider-guard.js'
import type { ProviderProfile } from './provider-profile.js'
import { activeRun, classifyEnding, currentThread, newestAssistantMessage, newestMessage, nudgeCountOf, openSubagents, claimsStoryDone, lastNudgeSinceOwnerReply, ownerRepliedSinceNudge, parkedDecision, settledClaim, settledClaimsDone, subjectOf } from './work.js'
import { overlapCount } from './pr-overlap.js'
import { fingerprintOfValue, nextActor, nudgeFingerprintOfValue, progressFingerprint, wakeVerdict } from './wake-gate.js'
import { deferredEnd, isCalendarDate } from '../../packages/core/src/story-rows.js'
import { prClosesStory, storyNumberOfBranch } from './story-branch.js'
import { currentOwner, ownerName } from './owner.js'
import { isBriefCurrent, type Brief } from './brief.js'
import { rewriteInstruction, storedBriefProblems } from './brief-rewrite.js'
import { conflictAsked, conflictMergeHoldRebasable, conflictWaitRebasable, redAsked } from './present.js'
import { closedRefText, rebaseHeldText, rebaseText, redFixText } from './rebase-text.js'
import { heldConflictFixOwed, isConflictOnly } from './held-conflict.js'
import { readyChecks, withReadyChecks } from './checks.js'
import { doneCheckWaitOf } from './done-check-gate.js'
import { DEFAULT_FIX_SKIP_CHECKS, processWaitOf } from './process-checks.js'
import { approvalNudgeKey, approvalNudgesOfPr, approvalNudgesOfStory, type ApprovalNudge } from './approval-nudge.js'
import { OWNER_ONLY_DEFAULT } from './answer-pass.js'
import { endedAutoAnswer } from './ended-answer.js'
import { reviewerNudgeOf } from './reviewer-nudge.js'
import { VERIFY_NOT_RUN_HOLD, VERIFY_UNPASSED_HOLD, verifyStepOf } from './verify-gate.js'
import { laneHoldOf } from './merge-pause.js'

export const NUDGE_DEADLINE_MS = 2 * 60 * 60_000
/** #1166: how long after a PR opens `checks: 'none'` or an `UNKNOWN` mergeability still means GitHub has not caught up. */
const PR_SETTLE_MS = 10 * 60_000
export const WAKE_TIMEOUT_MS = 30 * 60_000

/** A PR's brief while it was written at the PR's current head; a stale brief is not the card's brief. */
function currentPrBrief(pr: PrSnapshot | undefined): Brief | null {
  return pr?.brief !== undefined && pr.brief !== null && isBriefCurrent(pr.brief, pr.headSha) ? pr.brief : null
}

/**
 * The idle deadline after the most recent successfully sent nudge and any later assistant reply. docketship#4416: a nudge on the newest reply that was dropped
 * (ending nudges off, or its sends spent) never reached the thread, so the deadline runs from that reply, as #1652's idle deadline does for a thread no nudge can reach.
 */
export function nudgeDeadline(thread: ThreadFacts, records: readonly AutomationRecord[]): number | null {
  return nudgeDeadlineOf(thread, records.filter((r) => r.threadId === thread.threadId))
}

/** The same deadline from one thread's own records (`own`, in ledger order). */
export function nudgeDeadlineOf(thread: ThreadFacts, own: readonly AutomationRecord[]): number | null {
  const latest = newestAssistantMessage(thread, true)
  if (latest === null || !Number.isFinite(Date.parse(latest.createdAt))) return null
  const sentIds = new Set(own.flatMap((r) => r.messageId != null ? [r.messageId] : []))
  const lastUser = thread.messages.filter((m) => m.role === 'user' && m.createdBy !== 'docketship' && !sentIds.has(m.id)).reduce<number | null>((at, m) => at === null ? ms(m.createdAt) : Math.max(at, ms(m.createdAt)), null)
  const sent = own.filter((r) => r.rule === 'nudge' && r.status !== 'pending' && r.status !== 'dropped' && Number.isFinite(Date.parse(r.attemptedAt ?? r.at)) && (lastUser === null || ms(r.at) > lastUser)).sort((a, b) => ms(b.attemptedAt ?? b.at) - ms(a.attemptedAt ?? a.at))[0]
  if (sent !== undefined) return Math.max(ms(sent.attemptedAt ?? sent.at), ms(latest.createdAt)) + NUDGE_DEADLINE_MS
  const newest = newestAssistantMessage(thread, false)
  const dropped = newest !== null && own.some((r) => r.rule === 'nudge' && r.status === 'dropped' && r.key === newest.id)
  return dropped ? ms(latest.createdAt) + NUDGE_DEADLINE_MS : null
}

export type ExternalWait = { kind: 'person'; login: string } | { kind: 'until'; date: string } | { kind: 'merge'; ref: string; trigger: 'close' }

export function validExternalWait(wait: ExternalWait): boolean {
  if (wait.kind === 'person') return /^[a-z\d][a-z\d-]{0,38}$/i.test(wait.login)
  if (wait.kind === 'merge') return /^(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*$/.test(wait.ref)
  return isCalendarDate(wait.date.slice(0, 10)) && (/^\d{4}-\d{2}-\d{2}$/.test(wait.date) || Number.isFinite(Date.parse(wait.date)))
}

export function waitReason(wait: ExternalWait, threadId: string): string {
  return `WAITING ON ${wait.kind === 'person' ? `PERSON @${wait.login}` : wait.kind === 'until' ? `UNTIL ${wait.date}` : wait.ref} (thread ${threadId})`
}

export function parseWaitReason(reason: string | null): ExternalWait | null {
  const person = /^WAITING ON PERSON @([a-z\d-]+) \(thread .+\)$/i.exec(reason ?? '')
  const until = /^WAITING ON UNTIL (\S+) \(thread .+\)$/.exec(reason ?? '')
  const ref = /^WAITING ON ((?:[\w.-]+\/[\w.-]+)?#\d+) \(thread .+\)$/.exec(reason ?? '')
  const wait: ExternalWait | null = person?.[1] ? { kind: 'person', login: person[1] } : until?.[1] ? { kind: 'until', date: until[1] } : ref?.[1] ? { kind: 'merge', ref: ref[1], trigger: 'close' } : null
  return wait !== null && validExternalWait(wait) ? wait : null
}

export function waitUntilTime(date: string): number {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? deferredEnd(date) : Date.parse(date)
}

export interface DueInput {
  rows: readonly Row[]
  /**
   * docketship#2648: a runner that evaluates a subset passes only those rows in `rows`; this reads any row by key, so a rule that looks at another subject's facts (a wake reads its PR row) sees the same row as with the whole list.
   * Absent: a scan of `rows`.
   */
  rowOf?: (key: SubjectKey) => Row | undefined
  bound: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>
  allThreads: ReadonlyMap<string, ThreadFacts>
  launches: readonly LaunchRecord[]
  automation: readonly AutomationRecord[]
  /** #1944: `automation` grouped by thread, in record order. `explainDue` builds it once per call when a caller leaves it unset. docketship#4728, docketship#4743: a runner that holds the index of this same list (`SettleReads.byThread`, `LedgerFacts`) passes it, so `due()` does not walk the ledger to index it again. */
  automationIndex?: { get(threadId: string): readonly AutomationRecord[] | undefined }
  /** #2095: each thread id's subjects in `bound` order, one entry per occurrence. `explainDue` builds it once per call; callers leave it unset. */
  subjectsByThread?: ReadonlyMap<string, readonly SubjectKey[]>
  prs: readonly PrSnapshot[]
  /** reqts/reviewer-nudge-72h.md: each repo's resolved policy, keyed `owner/repo` lowercase. Absent: the `reviewer-nudge` rule is never due. The hub's github runner passes it; the bridge does not. */
  policy?: PolicySnapshot
  /** The story issues; `settle-blocked` reads a story's `blocked_by` links from them. */
  issues: readonly IssueFacts[]
  budgets: Budgets
  /** docketship#1076: the capability profile of each thread's provider, by thread id; a thread with no entry is left to its own hooks. */
  providers?: ReadonlyMap<string, ProviderProfile>
  /** docketship#1097: each story's turn count and turn budget from the shared store, for the guard. */
  storyTurns?: ReadonlyMap<SubjectKey, StoryTurns>
  /** PRs whose merge claim another runner holds this pass: the merge lane skips them, so the repo's one merge goes to the next candidate. A held claim lasts minutes, so a later pass offers the PR again. */
  mergeSkip?: ReadonlySet<SubjectKey>
  /** docketship#4702: the shared `autostart:repos` allowlist the done-check pick reads. Null or absent: each repo's policy says whether it has autostart. */
  autostartRepos?: readonly string[] | null
  now: Date
}

/** #1013: one rule's verdict for one thread, and the first condition that refused it. */
interface RuleDecision {
  threadId: string
  rule: string
  verdict: 'due' | 'skipped'
  reason: string
}

/** Collects verdicts while the rules run, so `due()` and `explainDue()` share one set of conditions. */
type DecisionSink = (rule: string, reason: string | null) => void

type ThreadRule = 'settle-on-done' | 'verify-gate' | 'verify-feedback' | 'settle-superseded' | 'settle-blocked' | 'settle-untyped' | 'stop-wakes' | 'goal' | 'wake' | 'nudge'

/** Lower wins when one thread has several due rules. */
const PRIORITY: Readonly<Record<ThreadRule, number>> = {
  'settle-on-done': 0,
  'verify-gate': 0,
  'verify-feedback': 0,
  'settle-superseded': 1,
  'settle-blocked': 2,
  'settle-untyped': 3,
  'stop-wakes': 4,
  goal: 5,
  wake: 6,
  nudge: 7,
}

interface Candidate {
  rank: number
  threadId: string
  action: AutomationAction
  /** docketship#5286: due although T3's idle compaction is the thread's newest message. */
  pastCompaction?: true
}


/**
 * The newest message the bridge did not author. `#997` must not read its own nudge, goal or wake as the user's unanswered
 * message: the wire marks every bridge turn `createdBy: user`, and only an automation record names the message it sent.
 */
function newestOwnMessage(thread: ThreadFacts, own: readonly AutomationRecord[]): MessageFacts | null {
  const sent = new Set(own.flatMap((r) => (r.messageId != null ? [r.messageId] : [])))
  let newest: MessageFacts | null = null
  for (const message of thread.messages) {
    if (sent.has(message.id) || message.createdBy === 'docketship') continue
    if (newest === null || ms(message.createdAt) > ms(newest.createdAt)) newest = message
  }
  return newest
}

/** The first-reply boundary for an unanswered, fully drained top-level thread, or null when it is still working. */
/** How long a thread sits unchanged before a stalled settle reads its facts as final. */
const STALLED_QUIET_MS = 60_000

/**
 * docketship#3231: the slash commands whose run ends with no assistant message. A thread whose newest user message is one of them has nothing unanswered, so `settle-stalled`
 * must not read the empty run as a missed first reply (a `/compact` settled a pinned thread on 2026-11-09 and again on 2026-11-12).
 */
const NO_REPLY_COMMANDS: ReadonlySet<string> = new Set(['/compact', '/clear', '/context'])

/** The no-reply slash command a user message opens with (its first word), or null. */
function noReplyCommandOf(message: MessageFacts | null): string | null {
  const word = message?.text.trim().split(/\s+/, 1)[0] ?? ''
  return NO_REPLY_COMMANDS.has(word) ? word : null
}

/**
 * docketship#4257: T3 writes a user-role message with this id prefix when it compacts an idle thread (`idle-compact:<threadId>:run:thread:<threadId>:ordinal:N`, `createdBy: agent`).
 * No person typed it and no reply follows it, so `settle-stalled` must not read it as an unanswered user message.
 */
function isIdleCompactMessage(message: MessageFacts | null): boolean {
  return message !== null && message.id.startsWith('idle-compact:')
}

/** The thread's newest message, T3's idle compactions left out. */
function newestUncompacted(thread: ThreadFacts): MessageFacts | null {
  return newestMessage({ ...thread, messages: thread.messages.filter((m) => !isIdleCompactMessage(m)) })
}

/** docketship#5286: the snapshot's open lists do not hold `ref`, so the runner may read whether it has closed. Null for a ref the snapshot shows open or an unreadable one. */
function unlistedRef(ref: string, row: Row, input: DueInput): { repo: string; number: number } | null {
  const match = /^(?:([\w.-]+\/[\w.-]+))?#([1-9]\d*)$/.exec(ref)
  if (match === null) return null
  const repo = match[1] ?? row.repo
  const number = Number(match[2])
  const same = (other: { repo: string; number: number }): boolean => other.number === number && other.repo.toLowerCase() === repo.toLowerCase()
  return input.issues.some((i) => i.state === 'open' && same(i)) || input.prs.some(same) ? null : { repo, number }
}

function stalledDeadlineOf(thread: ThreadFacts, budgets: Budgets, own: readonly AutomationRecord[]): number | null {
  if (thread.relationshipToParent === 'subagent' || thread.parentThreadId !== null || currentThread([thread]) === null) return null
  // #1351: the facts of a failed environment read are not confirmed, so a deadline off them would settle a thread that may have replied.
  if (thread.lastGoodAt !== undefined) return null
  if (thread.openUserInput !== null || thread.openTool != null || openSubagents(thread).length > 0) return null
  if (thread.messages.some((m) => m.streaming || !Number.isFinite(Date.parse(m.createdAt))) || newestOwnMessage(thread, own)?.role !== 'user') return null
  if (noReplyCommandOf(newestOwnMessage(thread, own)) !== null || isIdleCompactMessage(newestOwnMessage(thread, own))) return null
  const run = activeRun(thread)
  if (thread.runs.length === 0 || !thread.runs.every((r) => isSettledRun(r.status)) || run === null) return null
  if (classifyEnding(thread, run, { nudgeCapReached: false }).kind === 'question-cancelled') return null
  const created = Date.parse(thread.createdAt)
  if (!Number.isFinite(created)) return null
  // A reader can see the run finished before it sees the run's reply (the hub's agent reports, 2026-11-08: a settle-stalled 6 s after a run that replied). The thread must sit unchanged for a minute first.
  const updated = Date.parse(thread.updatedAt)
  return Math.max(created + budgets.firstReplyMs, Number.isFinite(updated) ? updated + STALLED_QUIET_MS : 0)
}

function stalledReason(thread: ThreadFacts, input: DueInput): string {
  if (thread.relationshipToParent === 'subagent' || thread.parentThreadId !== null) return 'it is a subagent thread'
  if (currentThread([thread]) === null) return 'a newer thread owns the subject, or the thread is settled'
  if (thread.lastGoodAt !== undefined) return 'its environment did not answer the latest read, so its facts are the last good read'
  if (thread.openUserInput !== null || thread.openTool != null || openSubagents(thread).length > 0) return 'the thread has an open question, tool call or subagent'
  if (thread.messages.some((m) => m.streaming || !Number.isFinite(Date.parse(m.createdAt)))) return 'a message is streaming or has no readable time'
  if (newestOwnMessage(thread, ownOf(input, thread.threadId))?.role !== 'user') return 'the newest message is not one the user sent'
  const command = noReplyCommandOf(newestOwnMessage(thread, ownOf(input, thread.threadId)))
  if (command !== null) return `the newest user message is ${command}, which ends with no assistant reply`
  if (isIdleCompactMessage(newestOwnMessage(thread, ownOf(input, thread.threadId)))) return 'the newest message is an idle-compact message T3 wrote, which ends with no assistant reply'
  const run = activeRun(thread)
  if (thread.runs.length === 0 || !thread.runs.every((r) => isSettledRun(r.status)) || run === null) return 'a run is still live'
  if (classifyEnding(thread, run, { nudgeCapReached: false }).kind === 'question-cancelled') return 'the thread\'s question was cancelled'
  const deadline = stalledDeadlineOf(thread, input.budgets, ownOf(input, thread.threadId))
  if (deadline === null) return 'the first-reply deadline cannot be computed'
  if (input.now.getTime() < deadline) return `the first-reply deadline is ${new Date(deadline).toISOString()}`
  return 'it already settled once for this message and run'
}

function stalledActions(input: DueInput): AutomationAction[] {
  const subjects = subjectsOf(input)
  const out: AutomationAction[] = []
  for (const thread of input.allThreads.values()) {
    const own = ownOf(input, thread.threadId)
    const deadline = stalledDeadlineOf(thread, input.budgets, own)
    const message = newestOwnMessage(thread, own)
    const run = activeRun(thread)
    if (deadline === null || input.now.getTime() < deadline || message === null || run === null || own.some((r) => r.rule === 'settle-stalled' && r.key === `${message.id}:${run.ordinal}` && r.status !== 'dropped')) continue
    if (own.some((r) => r.status === 'pending' && ['nudge', 'goal', 'wake'].includes(r.rule))) continue
    const keys = [...(subjects.get(thread.threadId) ?? [])]
    const launch = input.launches.find((l) => l.threadId === thread.threadId)
    if (launch && !keys.includes(launch.subjectKey)) keys.push(launch.subjectKey)
    for (const pr of input.prs) if (keys.includes(pr.key) && pr.closes.length === 1 && pr.closes[0] !== undefined && !keys.includes(pr.closes[0])) keys.push(pr.closes[0])
    const story = keys.find((key) => key.startsWith('story:'))
    if (story !== undefined && !input.issues.some((i) => i.key === story && i.kind === 'story' && i.state === 'open')) continue
    const subject = story ?? keys[0] ?? `hand:${thread.threadId}`
    out.push({ rule: 'settle-stalled', threadId: thread.threadId, subject, messageId: message.id, ordinal: run.ordinal })
  }
  return out
}

/** #1944: records grouped by thread, in record order. One pass over the ledger; every per-thread lookup reads this instead of scanning it. */
function indexAutomation(records: readonly AutomationRecord[]): Map<string, AutomationRecord[]> {
  const byThread = new Map<string, AutomationRecord[]>()
  for (const r of records) {
    const list = byThread.get(r.threadId)
    if (list === undefined) byThread.set(r.threadId, [r])
    else list.push(r)
  }
  return byThread
}

const NO_RECORDS: readonly AutomationRecord[] = []

/** One thread's automation records in record order, from the index `explainDue` built for this call. */
function ownOf(input: DueInput, threadId: string): readonly AutomationRecord[] {
  return input.automationIndex === undefined ? input.automation.filter((r) => r.threadId === threadId) : input.automationIndex.get(threadId) ?? NO_RECORDS
}

const ms = (iso: string): number => {
  const v = Date.parse(iso)
  return Number.isNaN(v) ? 0 : v
}

/**
 * docketship#1166: a thread whose own PR is still settling (checks running, or GitHub has not reported them yet) is
 * waiting on GitHub, not on an ending. The nudge and the untyped settle wait for that response instead of spending a
 * turn to ask for it; once the PR settles, the next tick nudges a reply that is still silent.
 *
 * The hold is bounded: a check that never reports cannot strand the thread. `checks: 'none'` and an `UNKNOWN`
 * mergeability count only just after the PR opened, before GitHub has caught up, and the whole hold ends one nudge
 * window after the reply.
 */
function ownPrChecking(subject: SubjectKey, threadId: string, input: DueInput, threadFacts: ThreadFacts | undefined, latest: MessageFacts | null): boolean {
  // The hold is about a reply that is waiting; a thread with no reply has nothing to hold.
  if (latest === null) return false
  const keys = new Set<SubjectKey>()
  if (subject.startsWith('pr:')) keys.add(subject)
  for (const key of subjectsOf(input).get(threadId) ?? []) if (key.startsWith('pr:')) keys.add(key)
  // #1039: a `branch` link is T3's guess from the branch name, never ownership.
  const links = (threadFacts?.pullRequests ?? []).filter((link) => link.source !== 'branch' && link.source !== 'stack-dismissed')
  for (const snap of input.prs) {
    if (snap.closes.includes(subject) || links.some((link) => link.repo.toLowerCase() === snap.repo.toLowerCase() && link.number === snap.number)) keys.add(snap.key)
  }
  const age = (snap: PrSnapshot): number => input.now.getTime() - Date.parse(snap.createdAt)
  for (const key of keys) {
    const raw = input.prs.find((candidate) => candidate.key === key)
    if (raw === undefined) continue
    // docketship#4563: a batch context running on the head holds no wake; only the repo's ready contexts do.
    const snap = withReadyChecks(raw, input.policy?.repos[raw.repo.toLowerCase()]?.checks)
    const running = snap.checks === 'pending' // tiered: snap came through withReadyChecks
    const unregistered = snap.checks === 'none' && Number.isFinite(age(snap)) && age(snap) < PR_SETTLE_MS // tiered: snap came through withReadyChecks
    const uncomputed = !snap.isDraft && snap.mergeable === 'UNKNOWN' && Number.isFinite(age(snap)) && age(snap) < PR_SETTLE_MS
    if (!running && !unregistered && !uncomputed) continue
    const replied = input.now.getTime() - Date.parse(latest.createdAt)
    if (!Number.isFinite(replied) || replied <= NUDGE_DEADLINE_MS) return true
  }
  return false
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function hasRecord(records: readonly AutomationRecord[], rule: AutomationRecord['rule'], threadId: string, key?: string): boolean {
  return records.some((r) => r.rule === rule && r.threadId === threadId && (key === undefined || r.key === key))
}

/** docketship#4321: the settle of a done claim; a thread settled before carries the claim's message id, which keys the new record. */
function settleOnDoneAction(records: readonly AutomationRecord[], threadId: string, subject: SubjectKey, thread: Pick<ThreadFacts, 'messages'> | undefined): AutomationAction {
  const claim = thread === undefined ? undefined : newestAssistantMessage(thread, false)?.id
  const again = claim !== undefined && hasRecord(records, 'settle-on-done', threadId)
  return again ? { rule: 'settle-on-done', threadId, subject, claim } : { rule: 'settle-on-done', threadId, subject }
}

/** #896: a goal or nudge record whose send has not succeeded yet. The runtime's retry owns it, so no other goal or nudge is due for the thread meanwhile. */
function hasPendingMessage(records: readonly AutomationRecord[], threadId: string): boolean {
  return records.some((r) => r.threadId === threadId && r.status === 'pending' && (r.rule === 'goal' || r.rule === 'nudge'))
}

/** The checks and mergeability recorded at the newest wake for this thread and PR, or null before the first. */
export function newestWakeValue(records: readonly AutomationRecord[], threadId: string, prKey: SubjectKey): string | null {
  let newest: AutomationRecord | null = null
  for (const r of records) {
    if ((r.rule !== 'wake' && r.rule !== 'wake-observation') || r.threadId !== threadId) continue
    if (r.key !== null && r.key !== prKey) continue
    // Records arrive oldest first, so a tie in `at` goes to the later one.
    if (newest === null || ms(r.at) >= ms(newest.at)) newest = r
  }
  return newest?.value ?? null
}

/** #1367: the value of the newest `wake` record (a wake sent or spent, not an observation) for this thread and PR, or null before the first. */
export function newestSentWakeValue(records: readonly AutomationRecord[], threadId: string, prKey: SubjectKey): string | null {
  let newest: AutomationRecord | null = null
  for (const r of records) {
    if (r.rule !== 'wake' || r.threadId !== threadId) continue
    if (r.key !== null && r.key !== prKey) continue
    if (newest === null || ms(r.at) >= ms(newest.at)) newest = r
  }
  return newest?.value ?? null
}

function supersededCandidates(input: DueInput, note: (threadId: string, rule: string, reason: string | null) => void): Candidate[] {
  const out: Candidate[] = []
  for (const [subject, threads] of input.bound) {
    const current = currentThread(threads)
    if (current === null || subjectOf(current.threadId) === null) continue
    for (const thread of threads) {
      if (thread.threadId === current.threadId || subjectOf(thread.threadId) === null) continue
      if (thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null) continue
      if (ms(current.createdAt) <= ms(thread.createdAt)) continue
      if (thread.runs.length === 0 || !thread.runs.every((r) => isSettledRun(r.status))) continue
      if (hasRecord(ownOf(input, thread.threadId), 'settle-superseded', thread.threadId)) continue
      out.push({ rank: PRIORITY['settle-superseded'], threadId: thread.threadId, action: { rule: 'settle-superseded', threadId: thread.threadId, subject } })
    }
  }
  return out
}

/**
 * docketship#292: the newest close time among an epic's child stories, as epoch milliseconds, or null when none has one. `close-epic` and the stale-verify settle read the same instant.
 */
function newestChildClose(issue: IssueFacts, byRef: ReadonlyMap<string, IssueFacts>): number | null {
  const closedAts = issue.children.flatMap((c) => {
    const closedAt = byRef.get(c.ref.toLowerCase())?.closedAt
    return closedAt != null && Number.isFinite(Date.parse(closedAt)) ? [Date.parse(closedAt)] : []
  })
  return closedAts.length === 0 ? null : Math.max(...closedAts)
}

/**
 * docketship#292: a passing `verify` thread holds its epic row (`ended:waiting-on`), so `pickEpicVerifies` sees no idle epic and launches no fresh run. When a story under the epic is open, or closed after
 * that run launched, the passing line is out of date and `close-epic` skips the epic: the thread settles (`settle-superseded`, once per thread) and the row reads idle for a new verify run.
 */
function staleEpicVerifyCandidates(input: DueInput, note: (threadId: string, rule: string, reason: string | null) => void): Candidate[] {
  const out: Candidate[] = []
  const byRef = new Map(input.issues.map((i) => [`${i.repo}#${i.number}`.toLowerCase(), i]))
  for (const row of input.rows) {
    if (row.kind !== 'epic') continue
    const passed = passedVerifyOf(row, input)
    if (passed === null) continue
    const issue = input.issues.find((i) => i.key === row.key)
    const newest = issue === undefined ? null : newestChildClose(issue, byRef)
    const reason =
      issue === undefined || issue.state !== 'open' ? 'the epic is not open in this snapshot'
      : hasRecord(ownOf(input, passed.threadId), 'settle-superseded', passed.threadId) ? 'already settled once for this thread'
      : issue.children.some((c) => c.state !== 'closed') || (newest !== null && Date.parse(passed.createdAt) < newest) ? null
      : 'no story is open or closed after the passing verify run launched'
    note(passed.threadId, 'settle-superseded', reason)
    if (reason === null) out.push({ rank: PRIORITY['settle-superseded'], threadId: passed.threadId, action: { rule: 'settle-superseded', threadId: passed.threadId, subject: row.key } })
  }
  return out
}

/**
 * docketship#1698: a `dk.` thread whose story left the GitHub snapshot (closed long ago, transferred, deleted) has no row, so no
 * row rule reaches it and a settle block would leave it open. It settles once, on that block, when its run is terminal and no row carries it.
 */
function orphanDoneCandidates(input: DueInput, note: (threadId: string, rule: string, reason: string | null) => void): Candidate[] {
  const rowKeys = new Set(input.rows.map((r) => r.key))
  const carried = new Set(input.rows.map(threadIdOfRow))
  const out: Candidate[] = []
  for (const thread of input.allThreads.values()) {
    const subject = subjectOf(thread.threadId)
    if (subject === null || rowKeys.has(subject) || carried.has(thread.threadId) || thread.relationshipToParent === 'subagent') continue
    const run = activeRun(thread)
    const reason =
      thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null ? 'the thread is already settled, archived or deleted'
      : run === null || run.status !== 'completed' ? 'the run is not terminal'
      : openSubagents(thread).length > 0 ? 'a subagent is still open'
      : settledClaim(ownOf(input, thread.threadId), thread.threadId, thread) ? 'already settled this done claim'
      : classifyEnding(thread, run, { nudgeCapReached: false }).kind !== 'claims-done' ? 'the newest assistant message is not the settle block'
      : null
    note(thread.threadId, 'settle-on-done', reason)
    if (reason === null) out.push({ rank: PRIORITY['settle-on-done'], threadId: thread.threadId, action: settleOnDoneAction(ownOf(input, thread.threadId), thread.threadId, subject, thread) })
  }
  return out
}

/** docketship#4323: true when a held, conflicting PR row gets the rebase message: its head sha has had a Fix and the Fix scan will launch no other, because it owes none or the PR used its last Fix thread on this sha (`fix-exhausted`; the one more Fix of docketship#4679 waits for the base to move). */
function heldRebaseDue(row: Row, pr: PrSnapshot, input: DueInput): boolean {
  const records = ownOf(input, row.key)
  if (pr.headSha === null || !records.some((r) => r.rule === 'fix' && r.key === pr.headSha)) return false
  const skip = input.policy?.repos[row.repo.toLowerCase()]?.fixSkipChecks ?? DEFAULT_FIX_SKIP_CHECKS
  return records.some((r) => r.rule === 'fix-exhausted' && r.key === pr.headSha) || !heldConflictFixOwed(records, row.key, pr.headSha, row.state.facts.kind === 'red' && isConflictOnly(row.state.facts.why, pr, skip))
}

function rowCandidates(row: Row, input: DueInput, note: DecisionSink): Candidate[] {
  if (row.state.kind !== 'busy') return []
  const work = row.state.work
  if (!('thread' in work)) return []
  const threadId = work.thread.threadId
  const facts = row.state.facts
  const subject = row.key
  const out: Candidate[] = []
  const push = (rule: ThreadRule, action: AutomationAction, pastCompaction?: true): void => {
    out.push({ rank: PRIORITY[rule], threadId, action, ...(pastCompaction === undefined ? {} : { pastCompaction }) })
  }
  const pushed = (rule: ThreadRule): boolean => out.some((c) => c.action.rule === rule)

  // #838: a cleanup thread's stories stay open when it is done, and nobody opens it, so its own done line is what settles it.
  const cleanupDone = work.kind === 'ended' && work.ending.kind === 'claims-done' && input.launches.some((l) => l.threadId === threadId && l.kind === 'cleanup')
  // `dk.` thread ids name their story, so the subject is known even when this bridge's ledger holds no launch record.
  const dkSubject = subjectOf(threadId)
  // docketship#888: a story build thread hands off at `gh pr create` with the settle block, and a Fix thread ends with it after its push. Both settle on that line
  // (nobody need open them), so the PR row goes idle and the next red head sha earns a fresh Fix thread instead of a wake on this one.
  // Any story-scoped launch of this thread counts as the build (start, answer, unblock, resume, thread): a thread launched as `answer` that opens the PR hands off the same way.
  const handoffDone =
    work.kind === 'ended' &&
    work.ending.kind === 'claims-done' &&
    ((row.kind === 'pr' && input.launches.some((l) => l.threadId === threadId && l.kind === 'fix')) ||
      // 2026-11-28: a review thread (the hub's MoSCoW review) that ends done has posted its review; only a review hold leaves its card for the owner to mark reviewed.
      (row.kind === 'pr' && facts.kind !== 'needs-review' && input.launches.some((l) => l.threadId === threadId && l.kind === 'review')) ||
      (row.kind === 'story' && facts.kind === 'in-review' && (dkSubject === row.key || input.launches.some((l) => l.threadId === threadId && l.subjectKey === row.key))))
  // docketship#4857: a thread docketship started on a PR row (its dk. id or a launch record names the row) that ends done on a green PR with no review hold leaves the owner nothing to confirm.
  // #4619, #4622 and prediction#2726 held "Says done" cards from such threads. A hand thread, which neither ties to the row, stays.
  const greenPrDone = work.kind === 'ended' && work.ending.kind === 'claims-done' && row.kind === 'pr' &&
    (facts.kind === 'auto' || facts.kind === 'mergeable' || facts.kind === 'closing-closed') &&
    (dkSubject === row.key || input.launches.some((l) => l.threadId === threadId && l.subjectKey === row.key))
  // A non-review docketship thread on a held PR that ends done after the owner already replied (for example clicking "Keep it held") settles so the card does not loop back into "Says done".
  const heldPrThread = input.allThreads.get(threadId)
  const ownerRepliedBeforeDone = (() => {
    if (heldPrThread === undefined) return false
    const sent = new Set(ownOf(input, threadId).flatMap((r) => (r.messageId != null ? [r.messageId] : [])))
    const assistants = heldPrThread.messages.filter((m) => m.role === 'assistant' && !m.streaming).map((m) => ms(m.createdAt))
    if (assistants.length < 2) return false
    const first = Math.min(...assistants)
    const last = Math.max(...assistants)
    return heldPrThread.messages.some((m) => m.role === 'user' && m.createdBy !== 'docketship' && !sent.has(m.id) && ms(m.createdAt) > first && ms(m.createdAt) < last)
  })()
  const heldPrNonReviewDone = work.kind === 'ended' && work.ending.kind === 'claims-done' && row.kind === 'pr' && facts.kind === 'needs-review' &&
    ownerRepliedBeforeDone &&
    (dkSubject === row.key || input.launches.some((l) => l.threadId === threadId && l.subjectKey === row.key)) &&
    !input.launches.some((l) => l.threadId === threadId && l.kind === 'review')
  const claimsDone = work.kind === 'ended' && work.ending.kind === 'claims-done'
  // docketship#1688: a closed story settles a claims-done thread whether or not the owner opened it. An unseen thread that ended on a question, a cancelled question
  // or a WAITING ON also settles: the story closed under it and the question is moot (live 2026-11-09: #2436, #2454, epic #1132). Any other ending on a closed story
  // (silent, errored, missing) still waits for the owner to open it (#550).
  const moot = work.kind === 'ended' && (work.ending.kind === 'question' || work.ending.kind === 'question-cancelled' || work.ending.kind === 'waiting-on')
  const closedDone = work.kind === 'ended' && facts.kind === 'closed' && (work.unseen !== true || claimsDone || moot)
  // docketship#1688: a `dk.` thread names its story, so that story's issue closing settles its done claim even when the row it sits on (a PR row) is open.
  const dkIssueClosed = claimsDone && dkSubject !== null && input.issues.some((i) => i.key === dkSubject && i.state === 'closed')
  // docketship#1688: a story thread that ends with the settle block while no PR closes the story has handed off nothing to wait on; the row reads done-claimed once it settles.
  const openStoryDone = claimsDone && row.kind === 'story' && facts.kind !== 'in-review' && !input.prs.some((p) => p.closes.includes(subject))
  // A docketship thread on an epic row that ends with a done claim (not a verify thread's WAITING ON OWNER pass line) settles so the epic does not loop on "Says done".
  const openEpicDone = claimsDone && row.kind === 'epic' && (dkSubject === row.key || input.launches.some((l) => l.threadId === threadId && l.subjectKey === row.key))
  // docketship#4335: a done claim on a story whose facts wait on the owner while an open PR closes it has nothing left for the thread to do; settling it replaces the "Says done" card
  // with the owner's question (live 2026-11-26: prediction#2757, an owner-only pr-review question hidden behind "Says done").
  const ownerHeldDone = claimsDone && row.kind === 'story' && facts.kind === 'needs-owner' && input.prs.some((p) => p.closes.includes(subject))
  const settleOnDone =
    work.kind === 'ended' && (closedDone || dkIssueClosed || openStoryDone || openEpicDone || ownerHeldDone || cleanupDone || handoffDone || greenPrDone || heldPrNonReviewDone) && !work.draining && !settledClaim(ownOf(input, threadId), threadId, input.allThreads.get(threadId))
  // docketship#4089: a repo that sets `verify` has a build thread's done claim checked by its command first; the claim settles once the command passed. A closed story, a closed issue and a cleanup settle as before.
  const verifyPolicy = settleOnDone && (openStoryDone || openEpicDone || ownerHeldDone || handoffDone || greenPrDone || heldPrNonReviewDone) && !(closedDone || dkIssueClosed || cleanupDone) ? input.policy?.repos[row.repo.toLowerCase()]?.verify : undefined
  const verifyThread = verifyPolicy === undefined ? undefined : input.allThreads.get(threadId)
  const verifyClaim = verifyThread === undefined ? '-' : (newestAssistantMessage(verifyThread, false)?.id ?? '-')
  const verifyStep = verifyStepOf({ verify: verifyPolicy, threadId, claim: verifyClaim, records: ownOf(input, threadId), now: input.now })
  if (settleOnDone && (verifyStep.kind === 'none' || verifyStep.kind === 'passed')) push('settle-on-done', settleOnDoneAction(ownOf(input, threadId), threadId, subject, input.allThreads.get(threadId)))
  if (verifyPolicy !== undefined) {
    if (verifyStep.kind === 'run' || verifyStep.kind === 'expire') {
      const attempt = verifyStep.attempt
      push('verify-gate', { rule: 'verify-gate', threadId, subject, claim: verifyClaim, repo: row.repo, branch: verifyThread?.branch ?? null, cmd: verifyPolicy.cmd, timeoutMs: verifyPolicy.timeoutMs, attempt, previousSha: verifyStep.kind === 'run' ? verifyStep.previousSha : null, ...(verifyStep.kind === 'expire' ? { expire: true as const } : {}) })
    } else if (verifyStep.kind === 'feedback') push('verify-feedback', { rule: 'verify-feedback', threadId, subject, claim: verifyClaim, text: verifyStep.text })
    note('verify-gate', verifyStep.kind === 'run' || verifyStep.kind === 'expire' || verifyStep.kind === 'feedback' ? null : verifyStep.kind === 'wait' ? 'a verify run or its send-back is in flight' : verifyStep.kind === 'stop' ? 'the verify gate failed or never ran; the row waits for the owner' : 'the verify command passed')
  }
  note('settle-on-done', settleOnDone && (verifyStep.kind === 'none' || verifyStep.kind === 'passed') ? null : settleOnDone ? `the verify gate holds the settle (${verifyStep.kind})` : work.kind !== 'ended' ? `the thread has not ended (work is ${work.kind})`
    : work.draining ? 'the run is still draining'
    : settledClaim(ownOf(input, threadId), threadId, input.allThreads.get(threadId)) ? 'already settled this done claim'
    : claimsDone ? 'the thread says done, but an open PR closes the story and no launch record or dk. id ties this thread to the story as its build, or to the PR as its fix'
    : `ending is ${work.ending.kind}; not a done claim on a story with no open PR, on a closed story, a finished cleanup, or a PR handoff`)

  const threadFacts = input.allThreads.get(threadId)
  const messagePending = hasPendingMessage(ownOf(input, threadId), threadId)
  const latest = threadFacts ? newestAssistantMessage(threadFacts, true) : null
  const ownPrSettling = ownPrChecking(subject, threadId, input, threadFacts, latest)
  const goalCondition = latest !== null && !latest.streaming && !messagePending ? parseGoalLine(latest.text) : null
  // docketship#1076: a provider with no `/goal` command is sent no `/goal` turn; its brief holds the goal as plain text.
  const noSlashGoal = input.providers?.get(threadId)?.slashGoal === false
  // docketship#4321: a `/goal` turn on a thread whose done claim is already settled wakes it, and it ends with a second claim; the snapshot can show the thread unsettled for a tick after the settle.
  const claimSettled = threadFacts !== undefined && settledClaim(ownOf(input, threadId), threadId, threadFacts)
  const goalDue = goalCondition !== null && !noSlashGoal && !claimSettled && !hasRecord(ownOf(input, threadId), 'goal', threadId)
  if (goalDue && latest !== null && goalCondition !== null) {
    push('goal', { rule: 'goal', threadId, subject, messageId: latest.id, condition: goalCondition })
  }
  note('goal', goalDue ? null
    : threadFacts === undefined ? 'the thread has no facts in this snapshot'
    : latest === null ? 'the thread has no assistant message'
    : latest.streaming ? 'the newest assistant message is still streaming'
    : messagePending ? 'a goal or nudge message is pending'
    : noSlashGoal ? "the thread's provider has no /goal command"
    : claimSettled ? 'the thread was settled on this done claim'
    : hasRecord(ownOf(input, threadId), 'goal', threadId) ? 'already sent /goal for this thread'
    : 'the newest assistant message has no GOAL line')

  // #1074: why the wake did not go out, for `explainDue`; null while a wake is due or no check wait has run.
  let wakeSkip: string | null = null
  const pushWake = (given: PrSnapshot): void => {
    // docketship#4563: the wake reads the head through the repo's check tiers: a batch context's flips move neither the checks value nor the fingerprint.
    const snap = withReadyChecks(given, input.policy?.repos[given.repo.toLowerCase()]?.checks)
    const wakeIssue = input.issues.find((i) => i.key === subject && i.state === 'open')
    const fingerprint = progressFingerprint(snap, wakeIssue)
    // A rollup that reads `failure` while other checks still run is not final: the value stays `pending`, so the wake fires when the last check ends.
    const value = `${snap.checksRunning === true ? 'pending' : snap.checks}|${snap.mergeable}|${fingerprint}`
    const before = newestWakeValue(ownOf(input, threadId), threadId, snap.key)
    let changed = true
    // #1023: an UNKNOWN mergeability is not a state, it is GitHub not having computed one yet. `UNKNOWN <-> MERGEABLE`
    // flapped and each flip woke the thread — five wakes for two real states on one story in one day,
    // each a full turn. A known value still wakes: a PR turning CONFLICTING matters even while checks are pending.
    if (before !== null) {
      const [beforeChecks, beforeMerge] = before.split('|')
      const mergeKnown = snap.mergeable !== 'UNKNOWN' && beforeMerge !== undefined && beforeMerge !== 'UNKNOWN'
      const mergeChanged = mergeKnown && beforeMerge !== snap.mergeable
      // A record from before #1074 has no fingerprint, so its check text stands in for one.
      const beforeFingerprint = fingerprintOfValue(before)
      const progressed = beforeFingerprint === null ? beforeChecks !== snap.checks : beforeFingerprint !== fingerprint
      changed = progressed || mergeChanged
    }
    const actor = nextActor(snap, wakeIssue, (input.rowOf === undefined ? input.rows.find((r) => r.key === snap.key) : input.rowOf(snap.key))?.state.facts)
    if (wakeVerdict(changed, actor) === 'skip') {
      wakeSkip = !changed ? 'the story\'s progress fingerprint is unchanged since the last wake' : actor === 'person' ? 'a person acts next (a held PR or a story waiting on a decision)' : 'nobody acts next (the story is done or dropped)'
      return
    }
    const text = `PR #${snap.number} changed: checks ${snap.checks}, mergeable ${snap.mergeable}`
    push('wake', { rule: 'wake', threadId, subject, pr: { repo: snap.repo, number: snap.number, url: snap.url }, text, value })
  }

  if (work.kind !== 'ended') return out
  const ending = work.ending

  if (ending.kind === 'waiting-on' && ending.wait.kind === 'children' && !work.draining && row.kind === 'epic' && !hasRecord(ownOf(input, threadId), 'settle-blocked', threadId)) {
    const issue = input.issues.find((i) => i.key === subject && i.state === 'open')
    // docketship#1941: a missing ## Stories heading does not stop the marker (#4615); any other child problem still does.
    if (issue?.epicChildren !== undefined && issue.epicChildren.problems.filter((problem) => problem !== NO_STORIES_HEADING).length === 0 && issue.children.length > 0 && issue.children.every((c) => c.state !== 'unknown')) push('settle-blocked', { rule: 'settle-blocked', threadId, subject })
  }

  if (ending.kind === 'waiting-on' && ending.wait.kind === 'merge' && ending.wait.trigger === 'close' && !work.draining && !hasRecord(ownOf(input, threadId), 'settle-blocked', threadId)) {
    // The thread started before its dependency merged and says so. prepareExternalWait writes a durable marker that carries the ref, and the marker's close wakes the row, so the story needs no blocked_by link and the ref may be a PR the mirror no longer holds.
    const issue = input.issues.find((i) => i.key === subject)
    if (issue !== undefined && validExternalWait(ending.wait)) push('settle-blocked', { rule: 'settle-blocked', threadId, subject })
  }

  if (ending.kind === 'waiting-on' && !work.draining && row.kind === 'story' && !hasRecord(ownOf(input, threadId), 'settle-blocked', threadId)) {
    const issue = input.issues.find((i) => i.key === subject && i.state === 'open')
    const wait = ending.wait
    if (issue !== undefined && (wait.kind === 'person' || wait.kind === 'until') && validExternalWait(wait)) push('settle-blocked', { rule: 'settle-blocked', threadId, subject })
    // #981: a repo-wide check turns an existing CHECKS wait into a durable issue wait.
    if (issue !== undefined && wait.kind === 'checks' && issue.marker?.status === 'blocked') {
      const dependency = parseWaitReason(issue.marker.reason)
      if (dependency?.kind === 'merge' && issue.marker.reason === waitReason(dependency, threadId)) {
        const ref = (dependency.ref.startsWith('#') ? `${issue.repo}${dependency.ref}` : dependency.ref).toLowerCase()
        if (issue.markerRefs.some((r) => r.ref.toLowerCase() === ref && r.state === 'open')) push('settle-blocked', { rule: 'settle-blocked', threadId, subject })
      }
    }
  }

  note('settle-blocked', pushed('settle-blocked') ? null : settleBlockedReason(ending, subject, input))

  if (ending.kind === 'waiting-on' && ending.wait.kind === 'checks') {
    const repo = (ending.pr?.repo || row.repo).toLowerCase()
    const number = ending.pr?.number ?? null
    const snap = number === null ? undefined : input.prs.find((p) => p.repo.toLowerCase() === repo && p.number === number)
    // #819: Story threads write the story's own issue number after `WAITING ON CHECKS`; GitHub has no PR with that number, so it reads as a PR-less line.
    const namesStory = number !== null && !snap && subject.endsWith(`#${number}`) && subject.slice(subject.indexOf(':') + 1, subject.lastIndexOf('#')).toLowerCase() === repo
    if (number === null || namesStory) {
      // BRIEF-9: `WAITING ON CHECKS: CI (wake: checks finish)` names no PR; the wake follows the one open PR that closes the story.
      const closing = input.prs.filter((p) => p.closes.includes(subject))
      if (closing.length === 1 && closing[0]) pushWake(closing[0])
    } else if (snap) {
      pushWake(snap)
    } else if (ending.pr !== null) {
      const messageId = threadFacts ? newestAssistantMessage(threadFacts, false)?.id : undefined
      const done = hasRecord(ownOf(input, threadId), 'stop-wakes', threadId, `${repo}#${number}`)
      // #566: the snapshot lists open PRs only, so a PR the thread waits on that is not listed has merged, closed or not been read yet.
      // The runtime asks GitHub which, so a snapshot that lags a new PR deletes nothing. Failed reads are retried with backoff in the runtime.
      if (!done) push('stop-wakes', { rule: 'stop-wakes', threadId, subject, pr: { repo: ending.pr.repo || row.repo, number, url: ending.pr.url }, ...(messageId === undefined ? {} : { messageId }) })
    }
  }

  note('stop-wakes', pushed('stop-wakes') ? null : ending.kind === 'waiting-on' && ending.wait.kind === 'checks' ? 'the check wait names no PR the snapshot does not list, or its stop was already recorded' : `ending is ${ending.kind}, not a check wait on a missing PR`)
  note('wake', pushed('wake') ? null : ending.kind === 'waiting-on' && ending.wait.kind === 'checks' ? (wakeSkip ?? 'the PR snapshot names no single PR to wake on') : `ending is ${ending.kind}, not a check wait`)

  const issue = row.kind === 'story' ? input.issues.find((i) => i.key === subject && i.state === 'open') : undefined
  // #1090: the nudge fires only when the story's progress fingerprint changed since the last nudge. The single PR that closes the
  // story and the story's issue facts are the fingerprint's inputs, as for the wake; the record stores it (its value) for the next compare.
  const nudgePrs = input.prs.filter((p) => p.closes.includes(subject))
  const nudgePr = nudgePrs.length === 1 ? nudgePrs[0] : undefined
  const nudgeFingerprint = progressFingerprint(nudgePr, issue, nudgePr === undefined ? undefined : input.policy?.repos[nudgePr.repo.toLowerCase()]?.checks)
  const nudgeProgressed = nudgeFingerprintOfValue(lastNudgeSinceOwnerReply(threadFacts, ownOf(input, threadId))?.value ?? null) !== nudgeFingerprint
  // classifyEnding also calls a prose question a question; only a pending user_input is an actual question here.
  const untypedStory = issue !== undefined && facts.kind !== 'closed' && parkedDecision(issue) === undefined && (ending.kind === 'silent' || ending.kind === 'missing' || (ending.kind === 'question' && ending.parked !== true && threadFacts?.openUserInput === null))
  // #1652: no nudge can reach these two shapes, so they settle at the idle deadline. A parked story's nudge is skipped (#881), and the issue already holds the question. A PR row at the nudge cap reads `missing` and no story rule covers it.
  const settleIdle = (issue !== undefined && facts.kind !== 'closed' && parkedDecision(issue) !== undefined && ending.kind === 'question') || (row.kind === 'pr' && ending.kind === 'missing')
  const liveRun = threadFacts?.runs.some((r) => isLiveRun(r.status)) ?? false
  const youngWake = ownOf(input, threadId).some((r) => r.rule === 'wake' && r.status === 'pending' && (!Number.isFinite(Date.parse(r.at)) || input.now.getTime() - ms(r.at) < WAKE_TIMEOUT_MS))
  if ((untypedStory || settleIdle) && threadFacts && latest && !latest.streaming && !work.draining && !messagePending && !liveRun && !youngWake && threadFacts.openUserInput === null && threadFacts.openTool == null && !ownPrSettling) {
    const prior = nudgeCountOf(threadFacts, ownOf(input, threadId))
    const deadline = nudgeDeadlineOf(threadFacts, ownOf(input, threadId)) ?? (settleIdle ? ms(latest.createdAt) + NUDGE_DEADLINE_MS : null)
    if ((prior > 0 || settleIdle) && deadline !== null && input.now.getTime() >= deadline && !hasRecord(ownOf(input, threadId), 'settle-untyped', threadId)) {
      push('settle-untyped', { rule: 'settle-untyped', threadId, subject })
    } else if (untypedStory && prior === 0 && nudgeProgressed) {
      push('nudge', { rule: 'nudge', threadId, subject, count: 1, messageId: latest.id, fingerprint: nudgeFingerprint })
    }
  } else if (ending.kind === 'silent' && facts.kind !== 'closed' && issue === undefined && !ownPrSettling) {
    const prior = threadFacts ? nudgeCountOf(threadFacts, ownOf(input, threadId)) : ownOf(input, threadId).filter((r) => r.rule === 'nudge').length
    // Once per assistant message id: a nudge already recorded for the newest reply is not sent again, whatever the count.
    const messageId = threadFacts ? newestAssistantMessage(threadFacts, false)?.id : undefined
    const answered = messageId !== undefined && hasRecord(ownOf(input, threadId), 'nudge', threadId, messageId)
    // docketship#5334: this branch has no open issue, so a row with no single closing PR (a PR row, an epic row) fingerprints nothing, so the first nudge's record would equal every later fingerprint and block the second for good, with the ending still `silent`.
    // That row's nudges are bounded by one per assistant message id and the cap alone.
    const fingerprintMoves = nudgePr !== undefined
    if (prior < input.budgets.nudgeCap && !answered && !messagePending && (nudgeProgressed || !fingerprintMoves)) {
      push('nudge', { rule: 'nudge', threadId, subject, count: prior + 1, ...(messageId === undefined ? {} : { messageId }), fingerprint: nudgeFingerprint })
    }
  }
  // A conflicting PR row's rebase nudge (below) goes ahead of the limit nudge: one nudge goes out per assistant message id, and a rewrite of the line is moot until the branch is rebased.
  const rebasePr = row.kind === 'pr' ? input.prs.find((p) => p.key === row.key) : undefined
  const prRepoPolicy = rebasePr === undefined ? undefined : input.policy?.repos[rebasePr.repo.toLowerCase()]
  const prSkipChecks = prRepoPolicy?.fixSkipChecks ?? DEFAULT_FIX_SKIP_CHECKS
  const heldConflict = rebasePr !== undefined && conflictMergeHoldRebasable(row.state)
  const heldRebase = heldConflict && heldRebaseDue(row, rebasePr, input)
  const rebaseRow = rebasePr !== undefined && (conflictAsked(row.state) || conflictWaitRebasable(row.state) || heldRebase)
  const redFixRow = rebasePr !== undefined && redAsked(row.state, prRepoPolicy) && row.state.facts.kind === 'red' && processWaitOf(rebasePr, row.state.facts.why, prSkipChecks) === null
  // docketship#3256: a WAITING ON OWNER question whose first sentence breaks the 1b limits (`ending.limit`, set by #3252) gets one nudge that
  // carries that text. Same gates as the untyped nudge: once per assistant message id, under the cap, and only when the story's progress fingerprint moved.
  // A thread waiting on the owner that was nudged once and then answered gets no further limit or brief nudge: the ask stands, and a nudge only makes the thread repeat it.
  const ownerAnswered = ending.kind === 'waiting-on' && ending.wait.kind === OWNER_WAIT && threadFacts !== undefined && ownerRepliedSinceNudge(threadFacts, ownOf(input, threadId))
  // docketship#308: a story whose parked bullets all carry an answer needs no rewrite of the question: the body already holds the owner's answer, and a reworded question would be the thread's last line again.
  const bodyAnswered = issue?.parkedAnswered === true
  const limitText = ending.kind === 'waiting-on' && ending.wait.kind === OWNER_WAIT && !bodyAnswered ? ending.limit : undefined
  // docketship#55: an owner wait whose message wrote no recommendation gets the same one nudge, after any limit nudge (one nudge goes out per assistant message id).
  const unrecommended = ending.kind === 'waiting-on' && ending.wait.kind === OWNER_WAIT && ending.unrecommended === true && !bodyAnswered
  const nudgeBody = limitText !== undefined
    ? `Your last reply ended with a WAITING ON OWNER line, and ${limitText} Keep commands, paths, and links in the message body above the line, so the rewrite cuts none of them. Send the rewritten line as this turn's last line.`
    : unrecommended ? RECOMMENDATION_NUDGE : undefined
  if (nudgeBody !== undefined && !rebaseRow && !redFixRow && !heldConflict && !ownerAnswered && facts.kind !== 'closed' && threadFacts && latest && !latest.streaming && !work.draining && !messagePending && !liveRun && !youngWake && threadFacts.openUserInput === null && threadFacts.openTool == null && !ownPrSettling && !pushed('nudge')) {
    const prior = nudgeCountOf(threadFacts, ownOf(input, threadId))
    const messageId = newestAssistantMessage(threadFacts, false)?.id
    const answered = messageId !== undefined && hasRecord(ownOf(input, threadId), 'nudge', threadId, messageId)
    if (prior < input.budgets.nudgeCap && !answered && nudgeProgressed) {
      push('nudge', { rule: 'nudge', threadId, subject, count: prior + 1, ...(messageId === undefined ? {} : { messageId }), fingerprint: nudgeFingerprint, text: nudgeBody })
    }
  }
  // docketship#5286: a PR row has no `settle-blocked`, so a thread there that waits on a ref the snapshot no longer lists open gets one message once the runner reads the ref closed. Once per thread and ref.
  const blocker = row.kind === 'pr' && ending.kind === 'waiting-on' && ending.wait.kind === 'merge' && !work.draining ? unlistedRef(ending.wait.ref, row, input) : null
  const blockerName = blocker === null ? '' : `${blocker.repo}#${blocker.number}`
  const blockerFingerprint = `closed-ref:${blockerName.toLowerCase()}`
  const blockerOwed = blocker !== null && !ownOf(input, threadId).some((r) => r.rule === 'nudge' && r.value === blockerFingerprint)
  // docketship#3457: a brief stored on the story's issue (or on the PR row's PR, while current at its head) that breaks the Recommendation rule gets one nudge
  // that names the failed rules and the way to post the rewrite, as `docketship brief rewrite` sends once. Same gates as the nudge above: once per assistant message id, under the cap, and only when the progress fingerprint moved.
  const storedBrief: Brief | null | undefined = row.kind === 'pr' ? currentPrBrief(input.prs.find((p) => p.key === subject)) : issue?.brief
  const briefProblems = storedBrief === null || storedBrief === undefined ? [] : storedBriefProblems(storedBrief.parts, storedBrief.questions)
  // docketship#5286: a compacted thread is sent only the rebase or closed-ref message, so the brief nudge does not take their place there.
  const compacted = threadFacts !== undefined && isIdleCompactMessage(newestMessage(threadFacts))
  if (briefProblems.length > 0 && !((rebaseRow || redFixRow || blockerOwed) && compacted) && !redFixRow && !heldConflict && !ownerAnswered && facts.kind !== 'closed' && threadFacts && latest && !latest.streaming && !work.draining && !messagePending && !liveRun && !youngWake && threadFacts.openUserInput === null && threadFacts.openTool == null && !ownPrSettling && !pushed('nudge')) {
    const prior = nudgeCountOf(threadFacts, ownOf(input, threadId))
    const messageId = newestAssistantMessage(threadFacts, false)?.id
    const answered = messageId !== undefined && hasRecord(ownOf(input, threadId), 'nudge', threadId, messageId)
    if (prior < input.budgets.nudgeCap && !answered && nudgeProgressed) {
      push('nudge', { rule: 'nudge', threadId, subject, count: prior + 1, ...(messageId === undefined ? {} : { messageId }), fingerprint: nudgeFingerprint, text: rewriteInstruction(subject, briefProblems) })
    }
  }
  // docketship#3456: a PR row that conflicts with its base while its thread ended waiting on the owner (or, per reqts/conflict-rebase-launch.md, on a merge or a person) sends the thread back to rebase, once per head sha (the fingerprint holds the head sha, and any earlier nudge to the thread with it counts, #4417),
  // under the nudge cap, whatever earlier nudge already named the newest assistant message. A merge-hold ask is the Fix scan's (#3204) while it owes the head sha a Fix ({@link heldRebaseDue}); no other nudge goes to such a row either, since its run would answer the Fix launch.
  if (rebasePr !== undefined && rebaseRow && threadFacts && latest && !latest.streaming && !messagePending && !liveRun && !youngWake && threadFacts.openUserInput === null && threadFacts.openTool == null && !pushed('nudge')) {
    const prior = nudgeCountOf(threadFacts, ownOf(input, threadId))
    const messageId = newestAssistantMessage(threadFacts, false)?.id
    const rebaseFingerprint = progressFingerprint(rebasePr, undefined, prRepoPolicy?.checks)
    // docketship#4417: the head sha, not the assistant message id, bounds this nudge. A limit or brief nudge sent before the conflict appeared already names the newest reply, and the reply may never change.
    // docketship#5334: a rebase nudge answers the reply it names. Once the thread replied again at the same head sha (it did not push, or the base moved under an unchanged head), the PR still conflicts and the row still reads Rebasing, so the next reply earns another nudge, until the cap spends (the row then asks the owner).
    const rebaseSent = ownOf(input, threadId).some((r) => r.rule === 'nudge' && (r.value === rebaseFingerprint || fingerprintOfValue(r.value) === rebaseFingerprint) && (messageId === undefined || r.key === messageId))
    if (prior < input.budgets.nudgeCap && !rebaseSent) {
      push('nudge', { rule: 'nudge', threadId, subject, count: prior + 1, ...(messageId === undefined ? {} : { messageId }), fingerprint: rebaseFingerprint, text: heldRebase ? rebaseHeldText(rebasePr.baseRef) : rebaseText(rebasePr.baseRef) }, true)
    }
  }
  // A PR row whose checks, status, queue entry or batch run went red while its thread ended waiting on the owner sends the thread back to fix automatically, once per head sha and reply under the nudge cap.
  if (rebasePr !== undefined && redFixRow && row.state.facts.kind === 'red' && threadFacts && latest && !latest.streaming && !messagePending && !liveRun && !youngWake && threadFacts.openUserInput === null && threadFacts.openTool == null && !pushed('nudge')) {
    const prior = nudgeCountOf(threadFacts, ownOf(input, threadId))
    const messageId = newestAssistantMessage(threadFacts, false)?.id
    const redFingerprint = progressFingerprint(rebasePr, undefined, prRepoPolicy?.checks)
    const redSent = ownOf(input, threadId).some((r) => r.rule === 'nudge' && (r.value === redFingerprint || fingerprintOfValue(r.value) === redFingerprint) && (messageId === undefined || r.key === messageId))
    if (prior < input.budgets.nudgeCap && !redSent) {
      push('nudge', { rule: 'nudge', threadId, subject, count: prior + 1, ...(messageId === undefined ? {} : { messageId }), fingerprint: redFingerprint, text: redFixText(row.state.facts.why, row.state.facts.failing) }, true)
    }
  }
  if (blocker !== null && blockerOwed && threadFacts && latest && !latest.streaming && !messagePending && !liveRun && !youngWake && threadFacts.openUserInput === null && threadFacts.openTool == null && !pushed('nudge')) {
    const messageId = newestAssistantMessage(threadFacts, false)?.id
    push('nudge', { rule: 'nudge', threadId, subject, count: nudgeCountOf(threadFacts, ownOf(input, threadId)) + 1, ...(messageId === undefined ? {} : { messageId }), fingerprint: blockerFingerprint, closedRef: blocker, text: closedRefText(blockerName) }, true)
  }
  // Auto-apply a thread's written recommendation on a gated open story whose WAITING ON OWNER ending is reversible, outside the owner-only list, and carries no hands-on shell commands.
  const storyRepoPolicy = row.kind === 'story' ? input.policy?.repos[row.repo.toLowerCase()] : undefined
  if (row.kind === 'story' && storyRepoPolicy?.autostart != null && facts.kind !== 'closed' && !ownerAnswered && !bodyAnswered && threadFacts && latest && !latest.streaming && !work.draining && !messagePending && !liveRun && !youngWake && threadFacts.openUserInput === null && threadFacts.openTool == null && !ownPrSettling && !pushed('nudge')) {
    const auto = endedAutoAnswer(ending, storyRepoPolicy.answerOwnerOnly ?? OWNER_ONLY_DEFAULT)
    if (auto !== null) {
      const prior = nudgeCountOf(threadFacts, ownOf(input, threadId))
      const messageId = newestAssistantMessage(threadFacts, false)?.id
      const answered = messageId !== undefined && hasRecord(ownOf(input, threadId), 'nudge', threadId, messageId)
      const sameFingerprint = ownOf(input, threadId).some((r) => r.rule === 'nudge' && (r.value === auto.fingerprint || fingerprintOfValue(r.value) === auto.fingerprint))
      if (prior < input.budgets.nudgeCap && !answered && !sameFingerprint) {
        push('nudge', { rule: 'nudge', threadId, subject, count: prior + 1, ...(messageId === undefined ? {} : { messageId }), fingerprint: auto.fingerprint, text: auto.replyText }, true)
      }
    }
  }
  note('settle-untyped', pushed('settle-untyped') ? null : untypedReason(ending, row, issue, facts, threadFacts, liveRun, youngWake, messagePending, latest, prior0(threadFacts, ownOf(input, threadId)), threadFacts === undefined ? null : nudgeDeadlineOf(threadFacts, ownOf(input, threadId)), ownPrSettling, input))
  note('nudge', pushed('nudge') ? null : pushed('settle-untyped') ? 'settle-untyped is due first' : ownPrSettling ? "the thread's own PR is still checking" : !nudgeProgressed ? 'the story\'s progress fingerprint is unchanged since the last nudge' : 'the nudge cap is reached, the newest message was already nudged, or a message is pending')
  return out
}

/** The first reason `settle-untyped` did not fire, in the order the rule checks them (#1013). */
function untypedReason(ending: Ending, row: Row, issue: IssueFacts | undefined, facts: Facts, threadFacts: ThreadFacts | undefined, liveRun: boolean, youngWake: boolean, messagePending: boolean, latest: MessageFacts | null, prior: number, deadline: number | null, ownPrSettling: boolean, input: DueInput): string {
  if (row.kind !== 'story' && row.kind !== 'pr') return `the row is a ${row.kind}, not a story or a PR`
  if (row.kind === 'pr' && ending.kind !== 'missing') return `the row is a PR and the ending is ${ending.kind}; only a PR row at the nudge cap (missing) settles`
  if (row.kind === 'story' && issue === undefined) return 'the story is not open in this snapshot'
  if (facts.kind === 'closed') return 'the story is closed'
  if (ending.kind === 'waiting-on') return `the ending is waiting-on ${ending.wait.kind}, which is a typed wait, not an untyped ending`
  const parked = issue !== undefined && parkedDecision(issue) !== undefined
  const eligible = ending.kind === 'silent' || ending.kind === 'missing' || (ending.kind === 'question' && (parked || ending.parked !== true))
  if (!eligible) return `the ending is ${ending.kind}, which is not untyped`
  if (threadFacts === undefined) return 'the thread has no facts in this snapshot'
  if (latest === null) return 'the thread has no assistant message'
  if (latest.streaming) return 'the newest assistant message is still streaming'
  if (ownPrSettling) return "the thread's own PR is still checking"
  if (liveRun) return 'a run is live'
  if (youngWake) return 'a wake is still pending'
  if (messagePending) return 'a nudge or goal message is pending'
  if (threadFacts.openUserInput !== null) return 'the thread has an open question'
  if (threadFacts.openTool != null) return 'the thread has an open tool call'
  const idle = parked || row.kind === 'pr'
  if (prior === 0 && !idle) return 'no nudge has been sent yet; it is sent now and the deadline follows'
  const effective = deadline ?? (idle ? ms(latest.createdAt) + NUDGE_DEADLINE_MS : null)
  if (effective === null) return 'the nudge deadline cannot be computed'
  if (input.now.getTime() < effective) return `the nudge deadline is ${new Date(effective).toISOString()}`
  return 'it already fired once for this thread'
}

function prior0(threadFacts: ThreadFacts | undefined, own: readonly AutomationRecord[]): number {
  return threadFacts === undefined ? 0 : nudgeCountOf(threadFacts, own)
}

/** The first reason `settle-blocked` did not fire (#1013). */
function settleBlockedReason(ending: Ending, subject: SubjectKey, input: DueInput): string {
  if (ending.kind !== 'waiting-on') return `the ending is ${ending.kind}, not a wait`
  const wait = ending.wait
  const issue = input.issues.find((i) => i.key === subject)
  switch (wait.kind) {
    case 'children': return 'the epic has unlinked children, a malformed child, or no children at all'
    case 'merge': return issue === undefined || wait.trigger !== 'close' || !validExternalWait(wait) ? `the story is not in the snapshot, or ${wait.ref} is not a #N or owner/repo#N ref` : 'already settled once for this thread'
    case 'person':
    case 'until': return issue === undefined || issue.state !== 'open' || !validExternalWait(wait) ? 'the story is not open, or the login or date is malformed' : 'already settled once for this thread'
    case 'checks': return 'the check wait has no durable dependency yet'
    case OWNER_WAIT: return 'an owner wait is deliberately left open: the step is one only ' + ownerName() + ' can take'
    default: return 'the wait kind is unknown'
  }
}

/** A PR that stacks on another open PR of the repo (its base is that PR's head branch) waits for that PR to merge. */
function stackedOn(snap: PrSnapshot, input: Pick<DueInput, 'prs'>): PrSnapshot | undefined {
  return openBaseOf(snap, input.prs)
}

/** What the merge lane reads. docketship#2656: the hub's `merge-stalled` check runs the same lane to tell a PR queued behind another from a PR nothing merges. */
/** docketship#4082: `policy` carries each repo's `merge_freeze` windows; `automation` carries the `merge-pause` and `merge-resume` records. docketship#4702: both, with `autostartRepos`, say whether a head waits for its done-check. */
export type MergeLaneInput = Pick<DueInput, 'rows' | 'prs' | 'automation' | 'mergeSkip' | 'now'> & Partial<Pick<DueInput, 'policy' | 'autostartRepos'>>

/** The PRs the merge lane could merge this tick, before the one-per-repo cut. */
function mergeCandidate(row: Row, input: MergeLaneInput): PrSnapshot | null {
  const facts = row.state.facts
  if (row.kind !== 'pr' || facts.kind !== 'auto') return null
  if (input.now.getTime() < Date.parse(facts.mergesAt)) return null
  if (input.mergeSkip?.has(row.key) === true) return null
  const snap = input.prs.find((p) => p.key === row.key)
  // A merge needs green checks on the sha it records; pending, failing, or absent CI never merges on its own.
  if (!snap || snap.headSha === null || readyChecks(snap, input.policy?.repos[snap.repo.toLowerCase()]?.checks) !== 'success') return null
  const headSha = snap.headSha
  // docketship#2869: a merge that failed on red checks stays offerable at this sha until the third such failure.
  // docketship#4067: a refusal whose cause cleared (`heal:merge-cause-cleared` at this sha) no longer spends it.
  if (spentMergeRecord(input.automation, headSha, snap.checksAt, clearedAtOf(input.automation, headSha)) !== null) return null
  return snap
}

/**
 * docketship#1873: a story whose row reads `done-claimed` with `autoClose` has a settled thread that said the Done-when holds and no hold
 * keeps it from closing (`closeHold`). The bridge closes it once per thread; a `close-claimed` record stops the next tick.
 */
function closeClaimedActions(input: DueInput, record: (threadId: string, rule: string, reason: string | null) => void): AutomationAction[] {
  const actions: AutomationAction[] = []
  for (const row of input.rows) {
    const facts = row.state.facts
    if (row.kind !== 'story' || facts.kind !== 'needs-owner' || facts.need !== 'done-claimed') continue
    const issue = input.issues.find((i) => i.key === row.key)
    const issueNumber = issue?.number ?? Number.NaN
    if (issue === undefined) continue
    const claim = (input.bound.get(row.key) ?? []).filter((t) => settledClaimsDone(t, issue) && claimsStoryDone(input.launches.find((l) => l.threadId === t.threadId)?.kind, t, issueNumber)).sort((a, b) => compare(b.createdAt, a.createdAt))[0]
    if (claim === undefined) continue
    const spent = ownOf(input, claim.threadId).find((r) => r.rule === 'close-claimed')
    const naming = facts.autoClose === true && spent === undefined ? openPrNamingStory(input, row.key) : null
    const reason = facts.autoClose !== true ? facts.detail : spent === undefined ? (naming === null ? null : `open PR #${naming.pr.number} names the story (${naming.by}), so the story waits for its merge`) : spent.value === null ? 'already closed once for this thread' : `the close failed once and is not retried: ${spent.value}`
    record(claim.threadId, 'close-claimed', reason)
    if (reason === null) actions.push({ rule: 'close-claimed', threadId: claim.threadId, subject: row.key })
  }
  return actions
}

/**
 * An open PR that closes a story keeps it open even when the story's row reads `done-claimed`, because the snapshot's closing
 * lists can lag a PR that just opened (a webhook-opened PR has no GitHub-supplied list until a full read; 2026-11-08/09: the hub closed 7 stories whose PRs had just opened). The PR names the story by its `closes`
 * list, or by a head branch `story/<issue number>-slug` or `story/<EPIC>-<issue number>-slug` (`storyNumberOfBranch`).
 */
function openPrNamingStory(input: DueInput, storyKey: SubjectKey): { pr: PrSnapshot; by: string } | null {
  const issue = input.issues.find((i) => i.key === storyKey)
  if (issue === undefined) return null
  for (const pr of input.prs) {
    if (pr.repo.toLowerCase() !== issue.repo.toLowerCase()) continue
    if (pr.closes.includes(storyKey)) return { pr, by: 'its closing list' }
    // docketship#346: a body that names the story on a `Refs` or `Part of` line leaves it open, whatever the branch says.
    if (prClosesStory(pr, issue.repo, issue.number)) return { pr, by: storyNumberOfBranch(pr.headRef) === issue.number ? `its head branch ${pr.headRef}` : 'its body' }
  }
  return null
}

/** docketship#4857: the verify launch of the thread that ended this epic row on a passing verification line, or null. A thread no verify launch started reports no verification run. */
function passedVerifyOf(row: Row, input: DueInput): LaunchRecord | null {
  if (row.state.kind !== 'busy') return null
  const work = row.state.work
  if (work.kind !== 'ended' || work.draining || work.ending.kind !== 'waiting-on' || work.ending.wait.kind !== OWNER_WAIT || !reportsPassedVerification(work.ending.text)) return null
  return input.launches.find((l) => l.threadId === work.thread.threadId && l.subjectKey === row.key && l.kind === 'verify') ?? null
}

/**
 * docketship#4857: the github class closes an epic once every story under it is closed and a verify thread launched since the newest story close ended on a passing line (`passedVerifyOf`); that thread
 * still holds the row. No epic closes without such a run. Before docketship#4857 (#2573) the closed stories were enough. The row reads `needs-owner / verify` with `autoClose` when no hold keeps it for the
 * owner (`closeHold`, which derive applies). A marker `active` confirmed since the newest story close (an `epic-verify` run that did not verify) keeps the epic open.
 * A `close-epic` record keyed by the epic caps the close at one per epic, so reopening the epic is final.
 */
function closeEpicActions(input: DueInput, record: (threadId: string, rule: string, reason: string | null) => void): AutomationAction[] {
  const actions: AutomationAction[] = []
  const byRef = new Map(input.issues.map((i) => [`${i.repo}#${i.number}`.toLowerCase(), i]))
  for (const row of input.rows) {
    const facts = row.state.facts
    if (row.kind !== 'epic' || facts.kind !== 'needs-owner' || facts.need !== 'verify') continue
    const skip = (reason: string): void => record(row.key, 'close-epic', reason)
    const issue = input.issues.find((i) => i.key === row.key)
    if (issue === undefined || issue.state !== 'open') {
      skip('the epic is not open in this snapshot')
      continue
    }
    if (facts.autoClose !== true) {
      skip(facts.detail)
      continue
    }
    const passed = passedVerifyOf(row, input)
    if (passed === null) {
      skip('no verify thread has ended on a passing line')
      continue
    }
    if (issue.children.length === 0 || issue.children.some((c) => c.state !== 'closed')) {
      skip('the epic has no stories, or a story is still open')
      continue
    }
    const problems = (issue.epicChildren?.problems ?? []).filter((problem) => problem !== NO_STORIES_HEADING)
    if (problems.length > 0) {
      skip(`child problems: ${problems.join('; ')}`)
      continue
    }
    const spent = ownOf(input, row.key).find((r) => r.rule === 'close-epic')
    if (spent !== undefined) {
      skip(spent.value === null ? 'already closed once for this epic' : `the close failed once and is not retried: ${spent.value}`)
      continue
    }
    const children = issue.children.map((c) => ({ ref: c.ref, issue: byRef.get(c.ref.toLowerCase()) }))
    const newest = newestChildClose(issue, byRef)
    const since = (at: string | null | undefined): boolean => newest === null || (at != null && Date.parse(at) >= newest)
    if (!since(passed.createdAt)) {
      skip('a story closed after the passing verify run launched')
      continue
    }
    if (issue.marker?.status === 'active' && since(issue.marker.confirmedAt)) {
      skip('an epic-verify run marked the epic active after the last story closed: not verified, left for ' + ownerName())
      continue
    }
    const stories = children.map((c) => ({ ref: c.ref, title: c.issue?.title ?? c.ref, closedAs: c.issue === undefined ? null : closedAsOf(c.issue) })).sort((a, b) => compare(a.ref, b.ref))
    record(row.key, 'close-epic', null)
    actions.push({ rule: 'close-epic', subject: row.key, reason: stories.every((s) => s.closedAs === 'not planned') ? 'not planned' : 'completed', stories })
  }
  return actions
}

/**
 * docketship#4857: the github class closes an open PR whose closing stories all closed as completed. The runner reads GitHub first and closes only when another merged PR closes each story.
 * A thread on the row keeps the card (a done one settles first), as does every reason in `supersededHold`. One `close-superseded` record per PR caps the close, so reopening the PR is final.
 */
function closeSupersededActions(input: DueInput, record: (threadId: string, rule: string, reason: string | null) => void): AutomationAction[] {
  if (input.policy === undefined) return []
  const rows = input.rows.filter((row) => row.kind === 'pr' && row.state.facts.kind === 'closing-closed')
  if (rows.length === 0) return []
  const snaps = new Map(input.prs.map((pr) => [pr.key, pr]))
  const issues = new Map(input.issues.map((i) => [i.key, i]))
  const actions: AutomationAction[] = []
  for (const row of rows) {
    const pr = snaps.get(row.key)
    if (pr === undefined) continue
    const closing = pr.closes.flatMap((key) => issues.get(key) ?? [])
    const spent = ownOf(input, row.key).find((r) => r.rule === 'close-superseded')
    const reason =
      spent !== undefined ? (spent.value === null ? 'already closed once as superseded' : `the close failed once and is not retried: ${spent.value}`)
      : row.state.kind !== 'idle' || row.state.t3 !== 'ok' ? 'a thread holds the PR row, or T3 is unreadable'
      : closing.length === 0 || closing.length !== pr.closes.length ? 'a closing story is not in this snapshot'
      : supersededHold(pr, closing, input.policy.repos[pr.repo.toLowerCase()] ?? DEFAULT_REPO_POLICY, attemptHoldOf(pr, input.launches), currentOwner().login)
    record(row.key, 'close-superseded', reason)
    if (reason === null) actions.push({ rule: 'close-superseded', subject: row.key, pr: { repo: pr.repo, number: pr.number, url: pr.url }, stories: closing.map((i) => `${i.repo}#${i.number}`).sort(compare) })
  }
  return actions
}

/**
 * reqts/reviewer-nudge-72h.md: the github class comments once on a PR that waited 72 hours on a requested reviewer. A `reviewer-nudge` record keyed by the PR subject caps the comment at one per PR, whatever its head sha.
 * Only a row with a reviewer and a review request time is recorded as a decision; every other PR row is left out, so the decisions list does not grow by one entry per PR.
 */
function reviewerNudgeActions(input: DueInput, record: (threadId: string, rule: string, reason: string | null) => void): AutomationAction[] {
  if (input.policy === undefined) return []
  const actions: AutomationAction[] = []
  const snaps = new Map(input.prs.map((pr) => [pr.key, pr]))
  for (const row of input.rows) {
    if (row.kind !== 'pr') continue
    const pr = snaps.get(row.key)
    if (pr === undefined || (pr.requestedReviewers?.length ?? 0) === 0 || pr.reviewRequestedAt === undefined) continue
    const spent = ownOf(input, row.key).find((r) => r.rule === 'reviewer-nudge')
    if (spent !== undefined) {
      record(row.key, 'reviewer-nudge', spent.value === null ? 'already reminded once for this PR' : `the comment failed once and is not retried: ${spent.value}`)
      continue
    }
    const verdict = reviewerNudgeOf({ pr, facts: row.state.facts, policy: input.policy.repos[pr.repo.toLowerCase()], ownerLogin: currentOwner().login, now: input.now })
    if (!verdict.due) {
      record(row.key, 'reviewer-nudge', verdict.reason)
      continue
    }
    record(row.key, 'reviewer-nudge', null)
    actions.push({ rule: 'reviewer-nudge', subject: row.key, pr: { repo: pr.repo, number: pr.number, url: pr.url }, reviewers: verdict.reviewers, since: verdict.since, text: verdict.text })
  }
  return actions
}

/**
 * reqts/approvals-policy.md ("Nudge"): the github class comments on an open PR or story that waits on an uncleared `approvals:` gate past the gate's `nudge_after`. An `approval-nudge` record keyed `<gate>@<head sha>` (a PR) or
 * `<gate>@story` (a story) and by the subject caps the comment at one per gate and window; a new head sha opens a new window. A failed post writes the record with its error, so a refusal is not retried.
 * Only a subject whose gates have a nudge due is recorded as a decision, so the decisions list does not grow by one entry per row.
 */
function approvalNudgeActions(input: DueInput, record: (threadId: string, rule: string, reason: string | null) => void): AutomationAction[] {
  if (input.policy === undefined) return []
  const actions: AutomationAction[] = []
  const prs = new Map(input.prs.map((pr) => [pr.key, pr]))
  const issues = new Map(input.issues.map((i) => [i.key, i]))
  const owner = currentOwner().login
  for (const row of input.rows) {
    if (row.kind !== 'pr' && row.kind !== 'story') continue
    const pr = row.kind === 'pr' ? prs.get(row.key) : undefined
    const issue = row.kind === 'story' ? issues.get(row.key) : undefined
    const subject = pr ?? issue
    if (subject === undefined) continue
    const policy = input.policy.repos[subject.repo.toLowerCase()]
    const due: ApprovalNudge[] = pr !== undefined ? approvalNudgesOfPr(pr, policy, owner, input.now) : issue === undefined ? [] : approvalNudgesOfStory(issue, policy, owner, input.now)
    if (due.length === 0) continue
    const own = ownOf(input, row.key).filter((r) => r.rule === 'approval-nudge')
    for (const nudge of due) {
      const spent = own.find((r) => r.key === approvalNudgeKey(nudge))
      if (spent !== undefined) {
        record(row.key, 'approval-nudge', spent.value === null ? `already nudged ${nudge.gate} for this ${nudge.window === 'story' ? 'story' : 'head'}` : `the comment failed once and is not retried: ${spent.value}`)
        continue
      }
      record(row.key, 'approval-nudge', null)
      const target = pr !== undefined ? { kind: 'pr' as const, repo: pr.repo, number: pr.number } : { kind: 'issue' as const, repo: subject.repo, number: subject.number }
      actions.push({ rule: 'approval-nudge', subject: row.key, target, gate: nudge.gate, window: nudge.window, text: nudge.text })
    }
  }
  return actions
}

const olderFirst = (a: PrSnapshot, b: PrSnapshot): number => compare(a.createdAt, b.createdAt) || a.number - b.number

/** One repo's due PRs in the order the lane takes them, each with the number of open PRs it shares changed files with. */
interface RankedCandidate { snap: PrSnapshot; overlap: number }

/**
 * The PRs the lane could merge now, by repo, ranked. A stacked PR is not a candidate while its base PR is open, and docketship#4702: neither is a head whose done-check has not finished, and docketship#4823: neither is a PR whose closing story's verify command has not passed, or (docketship#4844) has not run for a done claim; `held` names why.
 * docketship#1607: the PR that shares changed files with the most other open PRs goes first, because each merge dirties the siblings that touch the same files; equal counts fall back to oldest first.
 * docketship#4084: the merge batch forms from the same list.
 */
export function dueCandidates(input: MergeLaneInput): { byRepo: Map<string, RankedCandidate[]>; held: Map<SubjectKey, string> } {
  const grouped = new Map<string, PrSnapshot[]>()
  const held = new Map<SubjectKey, string>()
  const updateHolds = updateHoldsOf(input.prs, input.automation, (repo) => input.policy?.repos[repo.toLowerCase()]?.checks, input.now)
  for (const row of input.rows) {
    const snap = mergeCandidate(row, input)
    if (snap === null) continue
    if (row.state.facts.kind === 'auto' && row.state.facts.verifyUnpassed === true) {
      held.set(row.key, row.state.facts.verifyNotRun === true ? VERIFY_NOT_RUN_HOLD : VERIFY_UNPASSED_HOLD)
      continue
    }
    const base = stackedOn(snap, input)
    if (base !== undefined) {
      held.set(row.key, `it stacks on #${base.number}, which has not merged`)
      continue
    }
    const unproven = doneCheckWaitOf(snap, input)
    if (unproven !== null) {
      held.set(row.key, unproven.reason)
      continue
    }
    // docketship#5280: a base that requires up-to-date branches takes one branch update at a time; the PR whose branch the lane updated keeps the base until its head's checks end.
    const updating = updateHolds.get(baseKeyOf(snap.repo, snap.baseRef))
    if (updating !== undefined) {
      held.set(row.key, updating.pr.key === snap.key ? UPDATING_REASON : updateHoldReason(updating))
      continue
    }
    grouped.set(snap.repo, [...(grouped.get(snap.repo) ?? []), snap])
  }
  const byRepo = new Map<string, RankedCandidate[]>()
  // docketship#5280: a PR whose updated head reads green goes first, so the merge it waited for is not spent on a sibling that puts it behind again.
  const updated = updatedHeads(input.prs, input.automation, input.now)
  const updatedFirst = (a: PrSnapshot, b: PrSnapshot): number => Number(updated.has(b.key)) - Number(updated.has(a.key))
  for (const [repo, snaps] of grouped) {
    byRepo.set(repo, snaps.map((snap) => ({ snap, overlap: overlapCount(snap, input.prs) })).sort((a, b) => updatedFirst(a.snap, b.snap) || b.overlap - a.overlap || olderFirst(a.snap, b.snap)))
  }
  return { byRepo, held }
}

/**
 * docketship#1146: the merge lane merges one PR per repo per tick, the first of {@link dueCandidates}. `queued` maps each held-back PR's row to the reason it waits.
 * docketship#4084: a PR a merge batch holds arrives in `mergeSkip`.
 * docketship#138: `held` lists the rows of `queued` that {@link dueCandidates} holds by name (a stack, an update hold, a verify gate), apart from the rows that only wait their turn or a pause; `merge-stalled` names those after 30 minutes.
 */
export function mergeLane(input: MergeLaneInput): { actions: AutomationAction[]; queued: Map<SubjectKey, string>; held: ReadonlySet<SubjectKey> } {
  const { byRepo, held: queued } = dueCandidates(input)
  const held = new Set(queued.keys())
  const actions: AutomationAction[] = []
  for (const [repo, ranked] of byRepo) {
    // docketship#4082: a paused or frozen repo merges nothing; its PRs keep their rows and every other repo's lane runs.
    const hold = laneHoldOf(repo, input.automation, input.policy?.repos[repo.toLowerCase()]?.mergeFreeze ?? [], input.now)
    if (hold !== null) {
      for (const { snap } of ranked) queued.set(snap.key, hold)
      continue
    }
    const [first, ...rest] = ranked
    const snap = first?.snap
    if (first === undefined || snap === undefined || snap.headSha === null) continue
    actions.push({ rule: 'auto-merge', subject: snap.key, pr: { repo: snap.repo, number: snap.number, url: snap.url }, headSha: snap.headSha })
    const why = first.overlap === 0 ? '' : `, which shares files with ${first.overlap} open PR${first.overlap === 1 ? '' : 's'}`
    for (const other of rest) queued.set(other.snap.key, `one merge per repo per tick: #${snap.number} merges first${why}`)
  }
  return { actions, queued, held }
}

/**
 * Automation due now, sorted by subject then rule. At most one action per thread, the first due rule in the
 * order settle-on-done, settle-superseded, settle-blocked, settle-untyped, stop-wakes, goal, wake, nudge; auto-merge is per PR row.
 */
export interface DueExplanation {
  actions: AutomationAction[]
  decisions: RuleDecision[]
}

/** #1013: `due()` plus one verdict per rule and thread, sharing the same conditions. */
export function explainDue(given: DueInput): DueExplanation {
  const input: DueInput = { ...given, automationIndex: given.automationIndex ?? indexAutomation(given.automation), subjectsByThread: indexSubjects(given.bound) }
  const decisions: RuleDecision[] = []
  const record = (threadId: string, rule: string, reason: string | null): void => {
    decisions.push({ threadId, rule, verdict: reason === null ? 'due' : 'skipped', reason: reason === null ? 'due' : reason })
  }
  const candidates: Candidate[] = [...supersededCandidates(input, record), ...staleEpicVerifyCandidates(input, record)]
  for (const thread of input.allThreads.values()) {
    if (!input.bound.has(subjectKeyOfThread(thread, input))) record(thread.threadId, 'no-row', 'not bound to a subject')
  }
  const threadRows = input.rows.flatMap(threadRowsOf)
  for (const row of [...threadRows].sort((a, b) => compare(a.key, b.key))) candidates.push(...rowCandidates(row, input, (rule, reason) => record(threadIdOfRow(row), rule, reason)))
  // An attempt's subject has a row for the thread rules only, so the orphan rule reads both lists: neither the story nor an attempt of it is an orphan's subject.
  candidates.push(...orphanDoneCandidates({ ...input, rows: [...input.rows, ...threadRows] }, record))

  // Older assistant endings cannot answer or settle the user's newer turn. docketship#5286: T3's idle compaction is no one's turn for the rebase and closed-ref messages.
  const answerable = (c: Candidate): boolean => {
    const thread = input.allThreads.get(c.threadId)
    return thread === undefined || (c.pastCompaction === true ? newestUncompacted(thread) : newestMessage(thread))?.role !== 'user'
  }
  const winners = new Map<string, Candidate>()
  for (const c of candidates.filter(answerable)) {
    const held = winners.get(c.threadId)
    if (held === undefined || c.rank < held.rank || (c.rank === held.rank && compare(c.action.subject, held.action.subject) < 0)) {
      winners.set(c.threadId, c)
    }
  }

  const actions: AutomationAction[] = [...winners.values()].map((c) => c.action)
  actions.push(...stalledActions(input))
  // docketship#1076: a thread the guard settles is sent nothing else this tick.
  const guards = guardActions(input)
  const settling = new Set(guards.flatMap((a) => (a.rule === 'settle-guard' ? [a.threadId] : [])))
  if (settling.size > 0) actions.splice(0, actions.length, ...actions.filter((a) => !('threadId' in a) || !settling.has(a.threadId)))
  actions.push(...guards)
  const lane = mergeLane(input)
  actions.push(...lane.actions)
  actions.push(...closeClaimedActions(input, record))
  actions.push(...closeEpicActions(input, record))
  actions.push(...closeSupersededActions(input, record))
  actions.push(...reviewerNudgeActions(input, record))
  actions.push(...approvalNudgeActions(input, record))
  for (const thread of input.allThreads.values()) record(thread.threadId, 'settle-stalled', actions.some((a) => a.rule === 'settle-stalled' && a.threadId === thread.threadId) ? null : stalledReason(thread, input))
  for (const row of input.rows) {
    if (row.kind !== 'pr') continue
    record(threadIdOfRow(row), 'auto-merge', actions.some((a) => a.rule === 'auto-merge' && a.subject === row.key) ? null : row.state.facts.kind !== 'auto' ? 'the PR does not read auto (policy, holds or checks)' : (lane.queued.get(row.key) ?? `the merge window has not passed or checks are not green`))
  }
  return { actions: actions.sort((a, b) => compare(a.subject, b.subject) || compare(a.rule, b.rule)), decisions }
}

/** #896: sends of one record, the first included. A record that fails this many times stays pending and is not sent again. The hub's runners share it. */
export const MAX_SEND_ATTEMPTS = 5
/** The wait after a failed send before the record is sent again: a minute, doubling per attempt, at most half an hour. */
export const sendBackoff = (attempts: number): number => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000)

export function due(input: DueInput): AutomationAction[] {
  return explainDue(input).actions
}

/**
 * docketship#4101: the rows the thread rules read. A story row with an attempt group carries one attempt thread, so it reads here as one row per attempt, each under the attempt's
 * subject with that attempt's Work: every attempt thread gets its own `/goal`, nudge, wake and settle. No issue has an attempt's key, so no rule writes the shared story for one attempt.
 */
export function threadRowsOf(row: Row): Row[] {
  if (row.attempts === undefined) return [row]
  const { attempts, ...rest } = row
  const facts = row.state.facts
  return attempts.map((a): Row => ({ ...rest, key: a.subject, state: a.work.kind === 'none' || a.work.kind === 'unknown' ? { kind: 'idle', facts, t3: 'ok' } : { kind: 'busy', work: a.work, facts } }))
}

/** The row a thread action's subject names. An attempt's subject has no row of its own, so it reads as its attempt's row, taken from the story's (`threadRowsOf`). */
export function actionRowOf(rowOf: (key: SubjectKey) => Row | undefined, subject: SubjectKey): Row | undefined {
  if (!isAttemptSubject(subject)) return rowOf(subject)
  const story = rowOf(storyOfSubject(subject))
  return story === undefined ? undefined : threadRowsOf(story).find((row) => row.key === subject)
}

function threadIdOfRow(row: Row): string {
  const work = row.state.kind === 'busy' ? row.state.work : null
  return work !== null && 'thread' in work ? work.thread.threadId : ''
}

/** #2095: thread id to the subjects that hold it, in `bound` order. One pass over `bound`. */
function indexSubjects(bound: DueInput['bound']): Map<string, SubjectKey[]> {
  const out = new Map<string, SubjectKey[]>()
  for (const [subject, threads] of bound) for (const t of threads) {
    const list = out.get(t.threadId)
    if (list === undefined) out.set(t.threadId, [subject])
    else list.push(subject)
  }
  return out
}

/** The index `explainDue` built for this call; a caller that bypassed it pays one pass. */
function subjectsOf(input: DueInput): ReadonlyMap<string, readonly SubjectKey[]> {
  return input.subjectsByThread ?? indexSubjects(input.bound)
}

function subjectKeyOfThread(thread: ThreadFacts, input: DueInput): SubjectKey {
  return subjectsOf(input).get(thread.threadId)?.[0] ?? `hand:${thread.threadId}`
}
