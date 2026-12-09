// docketship#4856 (reqts/stuck-automation.md): the rules for automation that stalled with no one left to act: a commit status pending for a day, and a red PR with no Fix left on a base that stopped moving.
// The derive reads them to keep such a card out of needs-you while the hub still has a step, and the hub's launch picks read them to take that step, so a card cannot promise a step the pick skips.
// Pure: no I/O and no clock.
import { DONE_WHEN_CONTEXT, untrustedBodyBuild } from './done-when-line.js'
import { isPromotionPr, mergeHoldListHolds } from './facts.js'
import { isConfigFault } from './config-block.js'
import { BLOCKING_LABELS } from './retry.js'
import { activeRun, classifyEnding } from './work.js'
import type { AutomationRecord, EnvSnapshot, IssueFacts, PrSnapshot, RepoPolicy, RowState, SubjectKey, ThreadFacts } from './model.js'

const HOUR_MS = 3_600_000
/** How long a commit status stays pending before the hub reruns it. */
const STATUS_RERUN_AFTER_MS = 24 * HOUR_MS
/** How long the row waits for a rerun status to report before it asks the owner. */
const STATUS_RERUN_REPORT_MS = 24 * HOUR_MS
/** How long a used-up PR's base stays still before the hub closes the PR. */
export const EXHAUSTED_CLOSE_AFTER_MS = 14 * 24 * HOUR_MS
/** How long past a due step the row waits for the hub to take it before it asks the owner. */
const LATE_MS = 24 * HOUR_MS

export const STATUS_RERUN_RULE = 'status-rerun'
export const FIX_CLOSED_RULE = 'fix-closed'
export const STORY_REOPENED_RULE = 'story-reopened'

const iso = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
const at = (text: string): number => {
  const ms = Date.parse(text)
  return Number.isNaN(ms) ? 0 : ms
}

// --- Base tips (docketship#4679) ---

/** The head of the PR's base branch as the snapshot holds it, or null when it has no environment branch of that name (a stacked PR's base, a branch the repo does not track). */
export function baseShaOf(pr: Pick<PrSnapshot, 'repo' | 'baseRef'>, envs: readonly EnvSnapshot[]): string | null {
  return envs.find((env) => env.repo.toLowerCase() === pr.repo.toLowerCase() && env.branch === pr.baseRef)?.sha ?? null
}

/** docketship#4679: the launch records (`fix-noop-base`) of a launch that failed on a config fault: those written between that launch's `fix` record and its `failed:<code>` one. No Fix ran on the tip they name. */
function faultedLaunchRecords(records: readonly AutomationRecord[], key: SubjectKey): ReadonlySet<AutomationRecord> {
  const faulted = new Set<AutomationRecord>()
  const sinceSend = new Map<string, AutomationRecord[]>()
  for (const r of records) {
    if (r.threadId !== key || r.key === null) continue
    if (r.rule === 'fix-noop-base') sinceSend.get(r.key)?.push(r)
    if (r.rule !== 'fix') continue
    if (r.value?.startsWith('failed:') === true && isConfigFault(r.value.slice('failed:'.length))) for (const sent of sinceSend.get(r.key) ?? []) faulted.add(sent)
    sinceSend.set(r.key, [])
  }
  return faulted
}

/**
 * docketship#4679: the base tips a PR row has used its Fix chance on: each tip a Fix launched on or saw (`fix-noop-base`, `fix-base-retry`), and each tip a `fix-exhausted` record waits on.
 * `lastLaunched` is the tip of the newest launch record. A launch that failed on a config fault names no tip.
 */
export function baseTipsOf(records: readonly AutomationRecord[], key: SubjectKey): { tried: ReadonlySet<string>; lastLaunched: string | null } {
  const tried = new Set<string>()
  const faulted = faultedLaunchRecords(records, key)
  let newest: AutomationRecord | undefined
  for (const r of records) {
    if (r.threadId !== key || r.value === null) continue
    if (r.rule === 'fix-exhausted') tried.add(r.value)
    if ((r.rule !== 'fix-noop-base' && r.rule !== 'fix-base-retry') || faulted.has(r)) continue
    tried.add(r.value)
    if (newest === undefined || Date.parse(r.at) >= Date.parse(newest.at)) newest = r
  }
  return { tried, lastLaunched: newest?.value ?? null }
}

// --- Owner waits ---

/** True when the newest thread of one subject has an open question, or its newest run ended asking a person. `threads` is one subject's binding. */
function threadAsks(threads: readonly ThreadFacts[]): boolean {
  if (threads.some((t) => t.openUserInput !== null && t.settledAt === null)) return true
  const newest = threads.reduce<ThreadFacts | null>((found, t) => (found === null || at(t.createdAt) > at(found.createdAt) ? t : found), null)
  if (newest === null) return false
  const ending = classifyEnding(newest, activeRun(newest), { nudgeCapReached: false })
  if (ending.kind === 'question' || ending.kind === 'question-cancelled') return true
  return ending.kind === 'waiting-on' && (ending.wait.kind === 'james' || ending.wait.kind === 'person')
}

/** The marker states of a story that waits on a person or a date. */
const WAITING_MARKERS: ReadonlySet<string> = new Set(['needs-input', 'blocked', 'deferred'])

interface OwnerWaitInput {
  pr: Pick<PrSnapshot, 'labels'>
  closing: readonly IssueFacts[]
  /** One binding per subject: the PR's threads, then each closing story's. */
  threads: ReadonlyArray<readonly ThreadFacts[]>
}

/** True when the PR has a pending question: the hub neither reruns its status nor closes it, and its card stays with the owner. */
export function hasPendingQuestion(input: OwnerWaitInput): boolean {
  if (BLOCKING_LABELS.some((label) => input.pr.labels.includes(label))) return true
  const waits = (issue: IssueFacts): boolean =>
    BLOCKING_LABELS.some((label) => issue.labels.includes(label)) || issue.parked.length > 0 || (issue.marker !== null && WAITING_MARKERS.has(issue.marker.status))
  return input.closing.some((issue) => issue.state === 'open' && waits(issue)) || input.threads.some(threadAsks)
}

// --- A pending status ---

type StaleStatus = { name: string; since: string }

/** The pending status of a PR row red for a stale status and nothing else, or null. */
export function staleStatusOnly(facts: RowState['facts']): StaleStatus | null {
  if (facts.kind !== 'red' || facts.stackedOn !== undefined || facts.why.length !== 1 || facts.why[0] !== 'stale-status') return null
  return facts.staleStatus ?? null
}

/** True when every pending name is `docketship/done-when`, which done-check reruns at the same head. */
export const isDoneWhenStatus = (name: string): boolean => name === DONE_WHEN_CONTEXT

/** True when the newest done-check run on this head refused the PR body as untrusted: another run refuses it again until a trusted login edits the body, which earns its own rerun (docketship#3877). */
function refusedBody(records: readonly AutomationRecord[], key: SubjectKey, headSha: string): boolean {
  let newest: AutomationRecord | null = null
  for (const r of records) if (r.rule === 'done-check' && r.threadId === key && r.key === headSha && (newest === null || at(r.at) >= at(newest.at))) newest = r
  return newest !== null && untrustedBodyBuild(newest.value) !== undefined
}

/** Why the hub does not rerun this PR's pending status, or null. `records` are the PR row's. */
export function statusRerunBar(pr: PrSnapshot, status: StaleStatus, policy: Pick<RepoPolicy, 'autostart' | 'fixSkipChecks'>, records: readonly AutomationRecord[]): string | null {
  if (policy.autostart === null) return 'autostart off for this repo'
  if (pr.isDraft || pr.headSha === null) return 'no head to rerun'
  if (isPromotionPr(pr)) return 'a promotion PR'
  const process = new Set(policy.fixSkipChecks.map((name) => name.toLowerCase()))
  if (status.name.split(', ').every((name) => process.has(name.toLowerCase()))) return 'the status waits on a person'
  if (isDoneWhenStatus(status.name) && refusedBody(records, pr.key, pr.headSha)) return 'done-check refused the body, which a trusted edit clears'
  return null
}

type StatusRerunState =
  | { kind: 'scheduled'; dueAt: number }
  | { kind: 'due'; lateAt: number }
  | { kind: 'sent'; sentAt: number; reportBy: number }
  /** The one rerun is spent and the status is still pending, or it failed or ran nothing. */
  | { kind: 'over' }

/** Where the one rerun of `status` stands. `records` are the PR row's. A PR gets one rerun per status name, across head shas, so a push that leaves the same status pending earns no other. */
export function statusRerunStateOf(records: readonly AutomationRecord[], key: SubjectKey, status: StaleStatus, now: number): StatusRerunState {
  const spent = records.filter((r) => r.rule === STATUS_RERUN_RULE && r.threadId === key && r.key === status.name)
  if (spent.length > 0) {
    if (spent.some((r) => r.value === 'failed')) return { kind: 'over' }
    const sentAt = Math.max(...spent.map((r) => at(r.at)))
    return now < sentAt + STATUS_RERUN_REPORT_MS ? { kind: 'sent', sentAt, reportBy: sentAt + STATUS_RERUN_REPORT_MS } : { kind: 'over' }
  }
  const dueAt = at(status.since) + STATUS_RERUN_AFTER_MS
  // A rerun stays due however old the status is (a hub that was paused or down still sends it); `lateAt` only ends the card's wait for it.
  return now < dueAt ? { kind: 'scheduled', dueAt } : { kind: 'due', lateAt: dueAt + LATE_MS }
}

// --- A used-up red PR ---

type ExhaustedState =
  /** The base moved past every tip the row's Fixes used: docketship#4679's one more Fix is due. */
  | { kind: 'moved' }
  /** The base sits on a tip the row used, and has since `since`. */
  | { kind: 'quiet'; since: number }

/**
 * Where a PR with no Fix left on `headSha` stands (docketship#4679: it has a `fix-exhausted` record that names a base tip), or null when it has Fix runs left or the snapshot holds no head for its base.
 * `threads` are the PR row's: a thread started after the record (a Fix by hand) restarts the quiet time.
 */
export function exhaustedStateOf(records: readonly AutomationRecord[], key: SubjectKey, headSha: string, baseTip: string | null, threads: readonly ThreadFacts[]): ExhaustedState | null {
  const here = records.filter((r) => r.rule === 'fix-exhausted' && r.threadId === key && r.key === headSha && r.value !== null)
  if (here.length === 0 || baseTip === null) return null
  if (!baseTipsOf(records, key).tried.has(baseTip)) return { kind: 'moved' }
  return { kind: 'quiet', since: Math.max(...here.map((r) => at(r.at)), ...threads.map((t) => at(t.createdAt))) }
}

/** Why the hub never closes this PR, or null. {@link hasPendingQuestion} is the other bar. */
export function closeBar(pr: PrSnapshot, closing: readonly IssueFacts[], policy: Pick<RepoPolicy, 'autostart' | 'mergeHold'>, attemptHold: string | null, records: readonly AutomationRecord[]): string | null {
  if (policy.autostart === null) return 'autostart off for this repo'
  // The record is written before the close, so a crash in between cannot close a reopened PR twice; a close gh refused adds a `failed` record that frees it.
  const closes = records.filter((r) => r.rule === FIX_CLOSED_RULE && r.threadId === pr.key)
  if (closes.filter((r) => r.value !== 'failed').length > closes.filter((r) => r.value === 'failed').length) return 'the hub closed it once already'
  if (pr.isDraft || pr.headSha === null) return 'a draft'
  if (isPromotionPr(pr)) return 'a promotion PR'
  if (attemptHold !== null) return attemptHold
  if (closing.length !== pr.closes.length) return 'a closing story is not read yet'
  const holds = mergeHoldListHolds(pr, policy.mergeHold, closing)
  if (holds.length > 0) return `merge hold: ${holds.join('; ')}`
  return closing.some((issue) => issue.kind === 'story' && issue.state === 'open') ? null : 'it closes no open story'
}

// --- The card ---

interface StuckPrWait {
  /** What the row waits for, appended to its red label. */
  note: string
  /** When the row must be read again, in ms; null when only a change of its inputs moves it. */
  until: number | null
}

interface StuckPrInput extends OwnerWaitInput {
  pr: PrSnapshot
  facts: RowState['facts']
  policy: Pick<RepoPolicy, 'autostart' | 'mergeHold' | 'fixSkipChecks'>
  /** The PR row's automation records. */
  records: readonly AutomationRecord[]
  baseTip: string | null
  attemptHold: string | null
  now: number
}

/**
 * Why an idle red PR row waits on the hub instead of the owner, or null when the owner is next. A PR with a pending question always asks the owner.
 */
export function stuckPrWaitOf(input: StuckPrInput): StuckPrWait | null {
  const { pr, facts, policy, records, now } = input
  if (facts.kind !== 'red' || facts.stackedOn !== undefined || pr.headSha === null || policy.autostart === null) return null
  const status = staleStatusOnly(facts)
  const exhausted = exhaustedStateOf(records, pr.key, pr.headSha, input.baseTip, input.threads[0] ?? [])
  if ((status === null && exhausted === null) || hasPendingQuestion(input)) return null
  if (status !== null && statusRerunBar(pr, status, policy, records) === null) {
    const step = statusRerunStateOf(records, pr.key, status, now)
    if (step.kind === 'scheduled') return { note: `the hub reruns it after ${iso(step.dueAt)}`, until: step.dueAt }
    if (step.kind === 'due' && now < step.lateAt) return { note: 'the hub is rerunning it', until: step.lateAt }
    if (step.kind === 'sent') return { note: `rerun sent ${iso(step.sentAt)}; waiting for it to report`, until: step.reportBy }
  }
  // A moved base earns docketship#4679's Fix, and the Fix pick has holds of its own: its note words that card (a slot or budget wait reads waiting, a hold names itself).
  if (exhausted === null || exhausted.kind === 'moved') return null
  const closesAt = exhausted.since + EXHAUSTED_CLOSE_AFTER_MS
  const bar = closeBar(pr, input.closing, policy, input.attemptHold, records)
  const retries = `one more Fix once ${pr.baseRef} moves past ${(input.baseTip ?? '').slice(0, 7)}`
  if (now < closesAt) return { note: bar === null ? `${retries}; else the hub closes this PR after ${day(closesAt)}` : retries, until: closesAt }
  return bar === null && now < closesAt + LATE_MS ? { note: 'the hub is closing this PR', until: closesAt + LATE_MS } : null
}
