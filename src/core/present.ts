// Row lifecycle (reqts/row-lifecycle.md §3.3, §4): a RowState becomes a section, a label and an action list.
// Pure: the tables below are data; labels that carry a value are built by `workLabel` and `factsLabel`.
import { asksBudgetGrant, asksChoice, decisionFor, type DecisionContext } from './decision.js'
import { reportsPassedVerification } from './epic-verified.js'
import { configBlockedReason } from './config-block.js'
import { onlyBlockers } from './blocker-hold.js'
import { ACTION_SPEC, isLaunchOp } from './action-spec.js'
import { ACTION_GROUPS } from './model.js'
import { cleanupHold, CLEANUP_RAN_ONCE, CLEANUP_RAN_TWICE, cleanupProblemOf, stuckOf } from './retry.js'
import type {
  Action, ActionOp, BusyWork, Ending, Facts, Need, Presentation, PresentAnnotations, RepoPolicy, RowState, Section, SourceProblem, SubjectKind,
} from './model.js'
import { ownerName } from './owner.js'
import { DEFAULT_FIX_SKIP_CHECKS } from './process-checks.js'
import { VERIFY_NOT_RUN_HOLD, VERIFY_UNPASSED_HOLD } from './verify-gate.js'
import { heldSince, triesAt } from './hold-stamp.js'
import { heldLabel, runWaitOf } from './run-wait.js'
import { groupAsking, groupPresentation, type AttemptGroupInput } from './attempt-group.js'

export interface PresentRule {
  section: Section;
  need?: Need;
  /** Static expectation text; `failed` rows build theirs from the failure code. */
  expect?: string;
  /** The op that moves the row on the owner's decision (reqts/row-actions-ux.md §1); absent when nothing does. */
  primary?: ActionOp;
  actions: readonly Action[];
}

/** What `present()` needs to know about the row's subject beyond its state. `epic`: the subject has a parent epic. `closesIssue`: a PR closes an issue. */
export interface PresentSubject {
  kind: SubjectKind;
  openChildren?: number;
  epic?: boolean;
  closesIssue?: boolean;
  /** The subject's own issue url. A story or epic whose url is '' has no Open issue link; absent means unknown and keeps the link. */
  url?: string;
  /** The subject's own issue or PR number; `jamesStep` reads an "Approve story N" ask only on the row numbered N (docketship#5481). */
  number?: number;
  /** docketship#3189: the brief and PR facts the row's decision carries. */
  decision?: DecisionContext;
  /** reqts/parallel-attempts.md: the records, thread work and PR facts of the story's attempt group; absent for a story started once. */
  attemptGroup?: AttemptGroupInput;
}

const act = (op: ActionOp, extra: Pick<Action, 'confirm' | 'disabled'> = {}): Action => ({ op, ...extra })

const DRAINING = 'run still draining'

// --- Work table ---

export type WorkKey =
  | 'starting-unlisted' | 'starting-listed' | 'working' | 'delegating' | 'asking'
  | 'ended-claims-done' | 'ended-question' | 'ended-question-cancelled' | 'ended-waiting-on' | 'ended-silent' | 'ended-missing' | 'ended-errored' | 'ended-quota' | 'ended-worktree-missing'
  | 'stalled' | 'failed' | 'config-blocked'

export const WORK_TABLE: Record<WorkKey, PresentRule> = {
  'starting-unlisted': { section: 'running', expect: 'worktree median 6.9 s, thread 0.3 s, then T3 listing median 2.0 s', primary: 'open-issue', actions: [] },
  'starting-listed': { section: 'running', expect: 'first reply: median 40 s, 9 in 10 within 2.5 min', primary: 'open', actions: [act('open'), act('reply'), act('stop')] },
  working: { section: 'running', primary: 'open', actions: [act('open'), act('reply'), act('stop')] },
  delegating: { section: 'running', primary: 'open', actions: [act('open'), act('reply'), act('stop')] },
  asking: { section: 'needs-you', need: 'answer', primary: 'reply', actions: [act('open'), act('reply'), act('stop')] },
  'ended-claims-done': { section: 'needs-you', need: 'review', primary: 'settle', actions: [act('open'), act('reply'), act('settle')] },
  'ended-question': { section: 'needs-you', need: 'answer', primary: 'reply', actions: [act('open'), act('reply'), act('settle')] },
  'ended-question-cancelled': { section: 'needs-you', need: 'answer', primary: 'resume', actions: [act('resume'), act('open'), act('reply'), act('settle')] },
  'ended-waiting-on': { section: 'waiting', primary: 'open', actions: [act('open'), act('reply'), act('settle')] },
  'ended-silent': { section: 'running', primary: 'reply', actions: [act('open'), act('reply'), act('settle')] },
  // docketship#1657: the bridge's one Start new admits through this action; it is listed for the owner too once the bridge's retry is spent.
  'ended-missing': { section: 'needs-you', need: 'answer', primary: 'reply', actions: [act('open'), act('reply'), act('start-new'), act('settle')] },
  'ended-errored': { section: 'needs-you', need: 'fix', primary: 'start-new', actions: [act('start-new'), act('open'), act('reply'), act('settle')] },
  // #817: a quota failure needs no answer from the owner; the bridge relaunches the row on the lane with room, or at the reset.
  // Run presses Start new, which re-runs the selector: the thread that ran out of quota is not worth focusing again.
  'ended-quota': { section: 'waiting', primary: 'start-new', actions: [act('open'), act('start-new'), act('reply'), act('settle')] },
  'ended-worktree-missing': { section: 'needs-you', need: 'fix', primary: 'restore', actions: [act('restore'), act('retire'), act('open'), act('reply')] },
  stalled: { section: 'needs-you', need: 'fix', primary: 'reply', actions: [act('open'), act('reply'), act('stop')] },
  failed: { section: 'needs-you', need: 'fix', primary: 'retry', actions: [act('retry'), act('dismiss')] },
  // #1045: a launch refused for a disabled provider instance waits for the instance to work again; the bridge sweeps it once, so the owner presses nothing.
  'config-blocked': { section: 'waiting', primary: 'open-issue', expect: 'the bridge retries it once the instance accepts launches again', actions: [act('retry'), act('dismiss')] },
}

function workKey(work: BusyWork): WorkKey {
  switch (work.kind) {
    case 'starting': return work.listed ? 'starting-listed' : 'starting-unlisted'
    case 'working': return 'working'
    case 'delegating': return 'delegating'
    case 'asking': return 'asking'
    case 'ended':
      switch (work.ending.kind) {
        case 'claims-done': return 'ended-claims-done'
        case 'question': return 'ended-question'
        case 'question-cancelled': return 'ended-question-cancelled'
        case 'waiting-on': return 'ended-waiting-on'
        case 'silent': return 'ended-silent'
        case 'missing': return 'ended-missing'
        case 'errored': return work.ending.reason === 'quota' ? 'ended-quota' : 'ended-errored'
        case 'worktree-missing': return 'ended-worktree-missing'
        default: return assertNever(work.ending)
      }
    case 'stalled': return 'stalled'
    case 'failed': return work.why === 'config-blocked' ? 'config-blocked' : 'failed'
    default: return assertNever(work)
  }
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function settlesWait(wait: string, kind: PresentSubject['kind']): boolean {
  if (wait === 'merge') return kind === 'story' || kind === 'epic'
  return wait !== 'children' || kind === 'epic'
}

function waitLabel(ending: Extract<Ending, { kind: 'waiting-on' }>): string {
  const { wait, text } = ending
  switch (wait.kind) {
    case 'checks': return `Waiting on checks: ${text}`
    case 'merge': return `Blocked on ${wait.ref}, settling`
    case 'james': return `${ownerName()}: ${text}`
    case 'person': return `Waiting on @${wait.login}: ${text}`
    case 'until': return `Waiting until ${wait.date}: ${text}`
    case 'children': return 'Waiting on children, settling'
    default: return assertNever(wait)
  }
}

/** #1012: a row that ends on a failed run says why, in one line, so the fix is not a database query. */
const RUN_ERROR_MAX = 120
function withRunError(label: string, error: string | null | undefined): string {
  const oneLine = (error ?? '').split('\n').map((line) => line.trim()).find((line) => line !== '') ?? ''
  if (oneLine === '') return label
  const text = oneLine.length > RUN_ERROR_MAX ? `${oneLine.slice(0, RUN_ERROR_MAX - 1).trimEnd()}…` : oneLine
  return `${label}: ${text}`
}

function quotaLabel(resetAt: string | null): string {
  const at = resetAt === null ? NaN : Date.parse(resetAt)
  return Number.isNaN(at) ? 'Waiting on quota' : `Waiting on quota (resets ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')}Z)`
}

export function workLabel(work: BusyWork): string {
  switch (work.kind) {
    case 'starting': return work.listed ? 'Starting: first reply' : `Starting: ${work.step}`
    case 'working': return 'Working'
    case 'delegating': return `Waiting on ${plural(work.children, 'subagent', 'subagents')}`
    case 'asking': return `Asking: ${work.question}`
    case 'ended':
      switch (work.ending.kind) {
        case 'claims-done': return 'Says done'
        case 'question': return `Asked: ${work.ending.text}`
        case 'question-cancelled': return 'Question cancelled'
        case 'waiting-on': return waitLabel(work.ending)
        case 'silent': return 'Ended, nudging'
        case 'missing': return 'Stopped without an ending'
        case 'worktree-missing': return 'Worktree missing'
        case 'errored':
          if (work.ending.reason === 'quota') return quotaLabel(work.ending.resetAt ?? null)
          switch (work.ending.status) {
            case 'failed': return withRunError('Run failed', work.ending.error)
            case 'interrupted': return withRunError('Run interrupted', work.ending.error)
            case 'cancelled': return withRunError('Run cancelled', work.ending.error)
            case 'rolled_back': return withRunError('Run rolled back', work.ending.error)
            default: return assertNever(work.ending.status)
          }
        default: return assertNever(work.ending)
      }
    case 'stalled': return work.why === 'no-first-reply' ? 'Stalled: no first reply' : 'Stalled: quiet'
    case 'failed':
      // #1045: one shared reason for every launch the same disabled instance and project blocks.
      if (work.why === 'config-blocked') return work.blocked === undefined ? 'Launch blocked' : `Launch blocked: ${configBlockedReason(work.blocked)}`
      // #1931: an unexpected exception reads which step threw; every other failure keeps its code.
      if (work.why === 'internal') return `Start failed: ${failureText(work)}`
      return `Start failed: ${work.why}`
    default: return assertNever(work)
  }
}

function failureText(work: Extract<BusyWork, { kind: 'failed' }>): string {
  switch (work.why) {
    case 'worktree': return 'git could not create the worktree'
    case 'no-project': return 'T3 has no project for this repo'
    case 't3-unreachable': return 'T3 did not answer'
    case 't3-rejected': return 'T3 rejected the launch'
    case 'config-blocked': return 'a provider instance is disabled'
    case 'not-listed': return 'T3 did not list the thread in time'
    case 'internal': return work.step === undefined ? 'the bridge hit a bug' : `the bridge hit a bug in step ${work.step}`
    default: return assertNever(work.why)
  }
}

/** Restore adds the thread's branch back at its path; it cannot when the branch is checked out at another path, or the thread names no branch. */
function restoreBlock(ending: Extract<Ending, { kind: 'worktree-missing' }>): Pick<Action, 'disabled'> {
  if (ending.branch === null) return { disabled: 'the thread names no branch to restore' }
  if (ending.checkedOutAt !== null) return { disabled: `branch ${ending.branch} is checked out at ${ending.checkedOutAt}` }
  return {}
}

/** The hub's 403 for a credential that does not reach a route (`app.ts`: "A <kind> credential does not reach <route>"). */
const HUB_CREDENTIAL_403 = /\bcredential does not reach\b|(?:gh-token|app(?:lication)?\s+(?:installation\s+)?token|docketship\s+app)[^\n]{0,100}\b403\b|\btoken\s+(?:lookup\s+)?(?:gets|returns|returned)\s+(?:a\s+)?403\b/i

/**
 * docketship#222: a thread quotes the hub's credential 403 in its ending text, in the context a headline-length nudge moved the quote into,
 * in a question ending, or in a live ask.
 */
function isHubCredential403(work: BusyWork): boolean {
  if (work.kind === 'asking') return HUB_CREDENTIAL_403.test(work.question)
  if (work.kind !== 'ended') return false
  const { ending } = work
  if (ending.kind === 'waiting-on') return ending.wait.kind === 'james' && (HUB_CREDENTIAL_403.test(ending.text) || HUB_CREDENTIAL_403.test(ending.context ?? ''))
  return ending.kind === 'question' && HUB_CREDENTIAL_403.test(ending.text)
}

/**
 * docketship#58: hub faults whose fix has deployed. A thread that ended on the fault before `fixedAt` has nothing left to restore.
 * `fixedAt` is the merge of the 0.1.6 release (#51), which carries PR #28 and PR #49; the hub records no deploy time, so the release merge stands in for it.
 */
const HUB_403_FIX ={ id: 'hub-403', fixedAt: '2026-12-12T23:31:31Z' } as const

/** The fault a stopped thread's ending reports, when the fix of that fault deployed after the thread ended. */
function staleFaultOf(work: BusyWork): Presentation['staleFault'] {
  // An `asking` work carries no timestamp, so only an ended thread can be marked stale.
  if (work.kind !== 'ended' || work.ending.kind === 'waiting-on' && work.ending.wait.kind !== 'james' || work.endedAt === undefined) return undefined
  if (!isHubCredential403(work)) return undefined
  return Date.parse(work.endedAt) < Date.parse(HUB_403_FIX.fixedAt) ? { ...HUB_403_FIX } : undefined
}

function workPresentation(work: BusyWork): Presentation {
  const rule = WORK_TABLE[workKey(work)]
  const draining = work.kind === 'ended' && work.draining
  const waitingPr = work.kind === 'ended' && work.ending.kind === 'waiting-on' && work.ending.wait.kind === 'checks' && work.ending.pr !== null
  const gone = work.kind === 'ended' && work.ending.kind === 'worktree-missing' ? work.ending : null
  const own = rule.actions.map((a) => {
    if (draining && (a.op === 'settle' || a.op === 'retire')) return act(a.op, { disabled: DRAINING })
    if (gone !== null && a.op === 'restore') return act('restore', restoreBlock(gone))
    return { ...a }
  })
  const actions = waitingPr ? [...own, act('open-pr')] : own
  const limit = work.kind === 'ended' && work.ending.kind === 'waiting-on' ? work.ending.limit : undefined
  const expectText = work.kind === 'failed' ? failureText(work) : (limit ?? rule.expect)
  // reqts/thread-endings.md: a JAMES wait leaves the Waiting section for needs-you; a MERGE wait stays in it (its marker wakes the row).
  const wait = work.kind === 'ended' && work.ending.kind === 'waiting-on' ? work.ending.wait : null
  // docketship#23: an owner wait that quotes the hub's own credential 403 is a fault in the hub, one the owner cannot clear from the card, so it sorts into the `fix` lane.
  const hub403 = isHubCredential403(work)
  const needsYou = wait?.kind === 'james' ? (hub403 ? 'fix' : 'answer') : null
  const need = needsYou ?? (hub403 ? 'fix' : rule.need)
  const parkedQuestion = work.kind === 'ended' && work.ending.kind === 'question' && work.ending.parked === true
  const primary = gone !== null && own.some((a) => a.op === 'restore' && a.disabled !== undefined) ? 'retire' : waitingPr ? 'open-pr' : needsYou !== null ? 'reply' : parkedQuestion ? 'open-issue' : rule.primary
  const staleFault = staleFaultOf(work)
  return {
    section: needsYou !== null ? 'needs-you' : rule.section,
    ...(need === undefined ? {} : { need }),
    ...(primary === undefined ? {} : { primary }),
    label: staleFault === undefined ? workLabel(work) : `Stopped by a hub fault fixed on ${staleFault.fixedAt.slice(0, 10)}`,
    ...(staleFault === undefined ? {} : { staleFault }),
    ...(expectText === undefined ? {} : { expect: expectText }),
    actions,
  }
}

/** #550: a closed story whose thread the owner has not opened since its last reply stays in front of him until he opens or dismisses it. docketship#3567: Reply gives the options of its brief a text op to press through. */
function isDoneUnseen(state: Extract<RowState, { kind: 'busy' }>): boolean {
  return state.facts.kind === 'closed' && state.work.kind === 'ended' && state.work.unseen === true
}

/** A closed story whose thread ended with no outcome, and which the owner has already opened: the work is over, so no nudge or restart is offered. */
function isDoneSilent(state: Extract<RowState, { kind: 'busy' }>): boolean {
  return state.facts.kind === 'closed' && state.work.kind === 'ended' && !isDoneUnseen(state) && (state.work.ending.kind === 'silent' || state.work.ending.kind === 'missing')
}

function doneSilentPresentation(work: BusyWork): Presentation {
  const draining = work.kind === 'ended' && work.draining
  return { section: 'done', primary: 'open', label: 'Done, thread still open', actions: [act('open'), act('reply'), draining ? act('settle', { disabled: DRAINING }) : act('settle')] }
}

function doneUnseenPresentation(work: BusyWork): Presentation {
  const draining = work.kind === 'ended' && work.draining
  return {
    section: 'needs-you',
    need: 'review',
    primary: 'open',
    label: 'Done, not yet seen',
    actions: [draining ? act('dismiss', { disabled: DRAINING }) : act('dismiss'), act('open'), act('reply')],
  }
}

// --- Facts table (stories, epics, PRs, env) ---

export type FactsKey =
  | 'story-ready' | 'epic-ready' | 'in-review'
  | 'approve' | 'activate' | 'answer' | 'review' | 'define' | 'repro' | 'verify' | 'stopped' | 'done-claimed' | 'verify-failed'
  | 'blocked' | 'held-label' | 'held-marker' | 'held-data' | 'held-external' | 'held-untrusted' | 'deferred' | 'closed-items' | 'closed'
  | 'pr-closed' | 'pr-closing-closed' | 'pr-draft' | 'pr-draft-stale' | 'pr-checking' | 'pr-red' | 'pr-verify-failed' | 'pr-needs-review' | 'pr-blocked' | 'pr-auto' | 'pr-verify-unrun' | 'pr-mergeable' | 'pr-queued' | 'env-red' | 'branch-no-pr'

const THREAD = act('thread-on-this')
/** Close ends the issue on GitHub, so the click asks first (the page's old inline "Yes, close" step). */
const CLOSE = act('close', { confirm: 'Close this issue?' })
const CLOSE_EPIC = act('close', { confirm: 'Close this epic? Its open stories stay open.' })
const CLOSE_IN_REVIEW = act('close', { confirm: 'Close this issue? Its PR stays open.' })

export const FACTS_TABLE: Record<FactsKey, PresentRule> = {
  'story-ready': { section: 'ready', primary: 'start', actions: [act('start'), THREAD, act('snooze'), CLOSE] },
  'epic-ready': { section: 'epics', primary: 'thread-on-this', actions: [THREAD, act('snooze'), CLOSE_EPIC] },
  'in-review': { section: 'waiting', primary: 'open-pr', actions: [act('review'), THREAD, act('open-pr'), CLOSE_IN_REVIEW] },
  approve: { section: 'needs-you', need: 'approve', primary: 'approve', actions: [act('approve'), THREAD, CLOSE] },
  activate: { section: 'proposed', primary: 'activate', actions: [act('activate'), THREAD, CLOSE] },
  answer: { section: 'needs-you', need: 'answer', primary: 'answer', actions: [act('answer'), act('answer-with-text'), THREAD, CLOSE] },
  review: { section: 'needs-you', need: 'review', primary: 'review', actions: [act('review'), THREAD, CLOSE] },
  define: { section: 'draft', primary: 'define', actions: [act('define'), THREAD, act('snooze'), CLOSE] },
  repro: { section: 'ready', primary: 'repro', actions: [act('repro'), THREAD, act('snooze'), CLOSE] },
  verify: { section: 'needs-you', need: 'verify', primary: 'verify', actions: [act('verify'), THREAD, CLOSE] },
  stopped: {
    section: 'needs-you', need: 'stopped', primary: 'start',
    actions: [act('start', { confirm: 'a thread outside docketship may be working on this' }), act('bind'), THREAD, CLOSE],
  },
  'done-claimed': { section: 'needs-you', need: 'review', primary: 'close', actions: [THREAD, CLOSE] },
  // docketship#4089: the repo's verify command failed twice, or could not run, for the thread's done claim; the thread stays open for the owner.
  'verify-failed': { section: 'needs-you', need: 'review', primary: 'open', actions: [act('open'), THREAD, act('settle', { confirm: 'The verify command did not pass. Settle the thread anyway? The story stays open.' }), CLOSE] },
  'pr-verify-failed': { section: 'needs-you', need: 'review', primary: 'open', actions: [act('open'), THREAD, act('close-pr', { confirm: 'Close this PR? Its change will not land.' }), act('open-pr')] },
  blocked: { section: 'waiting', primary: 'open-blocker', actions: [act('unblock'), THREAD, act('open-blocker'), act('snooze'), CLOSE] },
  'held-label': { section: 'held', primary: 'release', actions: [act('release'), act('unblock'), THREAD, act('snooze'), CLOSE] },
  'held-marker': { section: 'held', primary: 'release', actions: [act('release'), act('unblock'), THREAD, act('snooze'), CLOSE] },
  // policy holds: an outside reviewer's label holds the story. Nothing here starts or releases it; the hold lifts when that person acts on GitHub.
  'held-external': { section: 'waiting', primary: 'open-issue', actions: [THREAD, act('snooze'), CLOSE] },
  // docketship#3289: a story filed by a login outside the trusted set. Nothing here starts it; the hold lifts when a trusted login adds `approved` on GitHub.
  'held-untrusted': { section: 'held', primary: 'open-issue', actions: [THREAD, act('snooze'), CLOSE] },
  'held-data': { section: 'tidy', primary: 'fix', actions: [act('fix'), THREAD, CLOSE] },
  deferred: { section: 'waiting', primary: 'undefer', actions: [act('undefer'), THREAD, CLOSE] },
  'closed-items': { section: 'needs-you', need: 'accept', primary: 'accept-item', actions: [act('accept-item'), act('file-follow-up'), THREAD, act('reopen')] },
  closed: { section: 'done', primary: 'open-issue', actions: [THREAD, act('reopen')] },
  // The spec drops a closed PR from the list; present() still answers with a done row.
  'pr-closed': { section: 'done', actions: [] },
  // docketship#1937: Close PR ends the PR on GitHub; reopening a closing story is Open issue, then Reopen on its row.
  'pr-closing-closed': { section: 'needs-you', need: 'close', primary: 'close-pr', actions: [act('close-pr', { confirm: 'Close this PR? Its closing stories are already closed.' }), THREAD, act('open-pr')] },
  'pr-draft': { section: 'waiting', primary: 'open-pr', actions: [THREAD, act('open-pr')] },
  // docketship#426: a draft a reviewer or other non-owner opened, idle over 7 days: the owner answers or closes it.
  'pr-draft-stale': { section: 'needs-you', need: 'review', primary: 'open-pr', actions: [act('open-pr'), THREAD] },
  'pr-checking': { section: 'waiting', primary: 'open-pr', actions: [THREAD, act('open-pr')] },
  'pr-red': { section: 'needs-you', need: 'fix', primary: 'fix', actions: [act('fix'), act('rerun-checks'), THREAD, act('close-pr', { confirm: 'Close this PR? Its change will not land.' }), act('open-pr')] },
  // #3191: Merge and Close PR sit beside Start review; the owner's Merge press is the review, and Mark reviewed stays for a PR that carries the needs-review label. factsPresentation fills in Merge's confirm and disabled text from the holds.
  'pr-needs-review': { section: 'needs-you', need: 'review', primary: 'review', actions: [act('merge'), act('review'), act('mark-reviewed'), act('close-pr', { confirm: 'Close this PR? Its change will not land.' }), THREAD, act('open-pr')] },
  // docketship#4773: every hold is an open blocker of a closing issue, so the hold lifts with no step by the owner. Merge stays as the owner's override, with the blockers in its confirm.
  'pr-blocked': { section: 'waiting', primary: 'open-pr', actions: [act('merge'), THREAD, act('open-pr')] },
  // docketship#4863: the merge lane holds the PR for a verify run the hub will never start (the claim's thread is settled), so only the owner's Merge press releases it.
  'pr-verify-unrun': { section: 'needs-you', need: 'merge', primary: 'merge', actions: [act('merge', { confirm: `Merge this PR? It is held: ${VERIFY_NOT_RUN_HOLD}` }), THREAD, act('open-pr')] },
  'pr-auto': { section: 'waiting', primary: 'open-pr', actions: [act('merge-now'), THREAD, act('open-pr')] },
  // reqts/merge-queue-enqueue.md: in the merge queue, GitHub merges it; the owner has nothing to press.
  'pr-queued': { section: 'waiting', primary: 'open-pr', actions: [THREAD, act('open-pr')] },
  'pr-mergeable': { section: 'needs-you', need: 'merge', primary: 'merge', actions: [act('merge', { confirm: 'Merge this PR?' }), THREAD, act('open-pr')] },
  'env-red': { section: 'needs-you', need: 'fix', primary: 'fix', actions: [act('fix'), THREAD] },
  // docketship#425: a pushed branch no PR names. The owner opens it on GitHub; the row starts no thread and opens no PR (the story's Won't).
  'branch-no-pr': { section: 'waiting', primary: 'open-branch', actions: [act('open-branch')] },
}

function factsKey(facts: Facts, subject: PresentSubject): FactsKey {
  switch (facts.kind) {
    case 'closed':
      if (!('reviewItems' in facts)) return 'pr-closed'
      return facts.reviewItems.length > 0 ? 'closed-items' : 'closed'
    case 'deferred': return 'deferred'
    case 'held':
      switch (facts.why.code) {
        case 'on-hold-label': return 'held-label'
        case 'marker': return 'held-marker'
        case 'data': return 'held-data'
        case 'external': return 'held-external'
        case 'untrusted-author': return 'held-untrusted'
        default: return assertNever(facts.why)
      }
    case 'blocked': return 'blocked'
    case 'in-review': return 'in-review'
    case 'needs-owner':
      switch (facts.need) {
        case 'approve': return 'approve'
        case 'activate': return 'activate'
        case 'answer': return 'answer'
        case 'review': return 'review'
        case 'define': return 'define'
        case 'repro': return 'repro'
        case 'verify': return 'verify'
        case 'stopped': return 'stopped'
        case 'done-claimed': return 'done-claimed'
        case 'verify-failed': return subject.kind === 'pr' ? 'pr-verify-failed' : 'verify-failed'
        // docketship#4075: a lesson row is presented by `presentLesson` (src/core/lesson.ts), never by this table.
        case 'promote': throw new Error('a lesson row has no row-state name: presentLesson presents it')
        default: return assertNever(facts.need)
      }
    case 'ready': return subject.kind === 'epic' ? 'epic-ready' : 'story-ready'
    case 'closing-closed': return 'pr-closing-closed'
    case 'draft': return facts.stale === true ? 'pr-draft-stale' : 'pr-draft'
    case 'red': return 'pr-red'
    case 'checking': return 'pr-checking'
    case 'needs-review': return onlyBlockers(facts.holds) === null ? 'pr-needs-review' : 'pr-blocked'
    case 'auto': return facts.verifyUnreleased === true ? 'pr-verify-unrun' : 'pr-auto'
    case 'mergeable': return facts.queued === true ? 'pr-queued' : 'pr-mergeable'
    case 'env-red': return 'env-red'
    case 'branch-no-pr': return 'branch-no-pr'
    default: return assertNever(facts)
  }
}

const RED_REASONS = { checks: 'checks failing', 'stale-status': 'status stuck pending', conflict: 'merge conflict', 'changes-requested': 'changes requested', 'queue-ejected': 'removed from the merge queue', 'batch-failed': 'failed the batch run' } as const

/** `owner/repo#12` reads `#12`. */
const issueNumberOf = (ref: string): string => ref.slice(ref.lastIndexOf('#'))

const orElse = (text: string, fallback: string): string => (text.trim() === '' ? fallback : text)

function factsLabel(facts: Facts, subject: PresentSubject): string {
  switch (facts.kind) {
    case 'closed':
      if (!('reviewItems' in facts)) return facts.how === 'merged' ? 'Merged' : 'Closed'
      if (facts.reviewItems.length > 0) return `${plural(facts.reviewItems.length, 'item', 'items')} to accept`
      return facts.how === 'dropped' ? 'Dropped' : 'Done'
    case 'deferred': return `Deferred until ${facts.until}`
    case 'held':
      switch (facts.why.code) {
        case 'on-hold-label': return facts.why.at === undefined ? 'Held: on-hold label' : `Held ${heldSince(facts.why.by, facts.why.at)}`
        case 'marker': return facts.why.at === undefined ? `Held: ${orElse(facts.why.text, 'marker')}` : `Held ${heldSince(facts.why.by, facts.why.at)}`
        case 'data': return orElse(facts.why.finding.text, 'Data problem')
        case 'external': return `Waiting on ${facts.why.text}`
        case 'untrusted-author': return `Held: filed by ${facts.why.login === null ? 'a deleted account' : `@${facts.why.login}`}, waiting for a trusted login to add approved`
        default: return assertNever(facts.why)
      }
    // docketship#4829: no ref means every open blocker is one GitHub counts and does not list.
    case 'blocked': return facts.refs.length === 0 ? 'Blocked on an issue GitHub does not list' : `Blocked on ${facts.refs.map(issueNumberOf).join(', ')}`
    case 'in-review': return `${facts.prs.length === 0 ? 'In review' : `In review: PR ${facts.prs.map((p) => `#${p.number}`).join(', ')}`}${facts.verifyUnpassed === true ? '; verify did not pass' : facts.verifyNotRun === true ? '; verify has not run' : ''}`
    case 'needs-owner':
      switch (facts.need) {
        case 'approve': return facts.inputs === undefined ? 'Approve?' : facts.detail
        case 'activate': return 'Proposed epic'
        case 'answer': return orElse(facts.detail, 'Needs an answer')
        case 'review': return 'Review'
        case 'define': return `Draft: ${orElse(facts.detail, 'no ## Done when section')}`
        case 'repro': return `Repro: ${orElse(facts.detail, 'no failing test posted yet')}`
        case 'verify': return facts.detail.startsWith('held for ' + ownerName()) ? `All stories closed; ${facts.detail}` : 'All stories closed'
        case 'stopped': return 'Marked active, no thread'
        case 'done-claimed': return facts.detail.endsWith(VERIFY_UNPASSED_HOLD) ? 'Thread says done; verify did not pass' : facts.detail.endsWith(VERIFY_NOT_RUN_HOLD) ? 'Thread says done; verify has not run' : 'Thread says done'
        case 'verify-failed': return 'Verify failed'
        case 'promote': return facts.detail
        default: return assertNever(facts.need)
      }
    case 'ready': return subject.kind === 'epic' ? `${plural(subject.openChildren ?? 0, 'open story', 'open stories')}` : 'Ready'
    case 'closing-closed': return 'closing stories closed: close or reopen'
    case 'draft': return `Draft PR${facts.by === undefined ? '' : ` by ${facts.by}`}${facts.days === undefined ? '' : `, ${plural(facts.days, 'day', 'days')}`}`
    case 'red': return `Red: ${facts.why.map((w) => (w === 'stale-status' && facts.staleStatus !== undefined ? `status ${facts.staleStatus.name} pending since ${facts.staleStatus.since}` : RED_REASONS[w])).join(', ')}`
    case 'checking': return facts.uncomputed === true ? 'GitHub has not computed mergeability' : 'Checks running'
    case 'needs-review': {
      const blockers = onlyBlockers(facts.holds)
      if (blockers !== null) return `Blocked by ${blockers.join(', ')}`
      return `Review: ${orElse(facts.holds.join('; '), 'hold')}${facts.refusal === undefined ? '' : ` (${triesAt(facts.refusal)})`}`
    }
    case 'auto': return facts.held ?? `Auto-merges at ${facts.mergesAt}`
    case 'mergeable': return facts.queued === true ? 'In the merge queue' : 'Ready to merge'
    case 'env-red': return `${facts.branch} red at ${facts.sha.slice(0, 7)}`
    case 'branch-no-pr': return `Branch with no PR: ${facts.author ?? 'unknown author'}, ${plural(facts.commits, 'commit', 'commits')}, last push ${facts.lastPushAt.slice(0, 10)}`
    default: return assertNever(facts)
  }
}

/** The hold `holdsOf` (src/core/facts.ts) and the PR state machine (packages/core/src/pr-rows.ts) add when the PR has no checks. */
const NO_CI_HOLD = 'no CI'

/** #3191: Merge on an idle held PR. A PR with checks reaches `needs-review` only when they pass at the head; a PR with none has no green CI, so Merge is disabled. */
function heldMerge(holds: readonly string[]): Action {
  const reasons = orElse(holds.join('; '), 'hold')
  return holds.includes(NO_CI_HOLD)
    ? act('merge', { confirm: `Merge this PR? It is held: ${reasons}`, disabled: 'CI is not green at this head: the PR has no checks' })
    : act('merge', { confirm: `Merge this PR? It is held: ${reasons}` })
}

function factsPresentation(facts: Facts, subject: PresentSubject): Presentation {
  const rule = FACTS_TABLE[factsKey(facts, subject)]
  // A blocked row with no named blocker has nothing for Open blocker to open.
  const noBlocker = facts.kind === 'blocked' && facts.refs.length === 0
  // An in-review row with no PR listed has nothing for Open PR to open.
  const noPr = facts.kind === 'in-review' && facts.prs.length === 0
  const actions = rule.actions.filter((a) => !((a.op === 'open-blocker' && noBlocker) || (a.op === 'open-pr' && noPr))).map((a) => (facts.kind === 'needs-review' && a.op === 'merge' ? heldMerge(facts.holds) : { ...a }))
  // A held-external story with an open closing PR lists Open PR and opens it first.
  const externalPr = facts.kind === 'held' && facts.why.code === 'external' && (facts.why.prs?.length ?? 0) > 0
  if (externalPr) actions.push(act('open-pr'))
  return {
    section: rule.section,
    ...(rule.need === undefined ? {} : { need: rule.need }),
    ...(externalPr ? { primary: 'open-pr' as const } : rule.primary === undefined ? {} : { primary: rule.primary }),
    label: factsLabel(facts, subject),
    ...(facts.kind === 'red' && facts.stackedOn !== undefined ? { expect: `blocked on #${facts.stackedOn}` } : rule.expect === undefined ? {} : { expect: rule.expect }),
    actions,
  }
}

// --- Groups and links ---

/**
 * Adds the subject's links and orders the list by group (state, thread, goto, manage; spec §1). A story or epic lists Open issue
 * first in Go to, and Open epic last when it has a parent epic. A PR lists Open issue after its own links, when it closes one.
 * A link primary that the list lacks falls back to the first Go to link, else the row has none.
 */
function arrange(p: Presentation, subject: PresentSubject): Presentation {
  const isPr = subject.kind === 'pr'
  // A closed PR leaves the list (spec §5): it offers nothing, links included.
  if (isPr && p.section === 'done') return p
  const hasIssue = isPr ? subject.closesIssue === true : (subject.kind === 'story' || subject.kind === 'epic') && subject.url !== ''
  const issue: Action[] = hasIssue ? [act('open-issue')] : []
  const epic: Action[] = subject.epic === true && !isPr ? [act('open-epic')] : []
  const own = p.actions.filter((a) => a.op !== 'open-issue' && a.op !== 'open-epic')
  const groupOf = (g: (typeof ACTION_GROUPS)[number]): Action[] => {
    const inGroup = own.filter((a) => ACTION_SPEC[a.op].group === g)
    if (g !== 'goto') return inGroup
    return isPr ? [...inGroup, ...issue] : [...issue, ...inGroup, ...epic]
  }
  const actions = ACTION_GROUPS.flatMap(groupOf)
  const { primary, ...rest } = p
  const kept = primary !== undefined && actions.some((a) => a.op === primary) ? primary : actions.find((a) => ACTION_SPEC[a.op].group === 'goto' && primary !== undefined)?.op
  return { ...rest, ...(kept === undefined ? {} : { primary: kept }), actions }
}

// --- Annotation effects ---

const SNOOZABLE: readonly Section[] = ['ready', 'waiting', 'held', 'draft', 'epics']

function withReply(actions: Action[]): Action[] {
  return actions.some((a) => a.op === 'reply') ? actions : [act('reply'), ...actions]
}

function withSnooze(actions: Action[]): Action[] {
  const swapped = actions.map((a) => (a.op === 'snooze' ? act('unsnooze') : a))
  return swapped.some((a) => a.op === 'unsnooze') ? swapped : [...swapped, act('unsnooze')]
}

const MERGE_HOLD_ASK = /^merge hold\b/i
/** docketship#254: a merge-hold ask worded as a question (`Merge PR 91? (the migration merge hold needs your login)`). The text opens with the merge and names the hold itself; a question that waits on something else (`Merge PR 91 once the deploy is done?`) names no hold. */
const MERGE_QUESTION_ON_HOLD = /^merge\b[^?]*\?.*\bmerge hold\b/i

/** docketship#257: a question that names the merge hold. Once the hold's own words are masked, a sentence that asks about a `merge` must still end in `?` (`Merge PR 91?`); "Should the merge hold be lifted?" masks to no merge question. */
const MERGE_HOLD_NAMED = /\bmerge holds?\b/gi
const MERGE_QUESTION = /\bmerge\b[^.!?]*\?/i

function asksMergeOnHold(text: string): boolean {
  return /\bmerge hold\b/i.test(text) && MERGE_QUESTION.test(text.replace(MERGE_HOLD_NAMED, 'hold'))
}

/** An explicitly named PR must be the target, including its repository. Multiple refs are ambiguous. */
export function matchesJamesPr(text: string, pr: { repo: string; number: number }): boolean {
  const refs = [...text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi)]
  if (refs.length === 0) return true
  if (refs.length !== 1) return false
  const ref = refs[0]!
  const repo = ref[1] ?? ref[3]
  return (repo === undefined || repo.toLowerCase() === pr.repo.toLowerCase()) && Number(ref[2] ?? ref[4]) === pr.number
}

/** docketship#5481: a thread's whole ask is to approve one story by number, optionally "so Claude can add the label". */
const STORY_APPROVAL_ASK = /^approve (?:the )?story #?(\d+)(?:\s+so\s+claude\s+can\s+add\s+the\s+(?:\w+\s+)?label)?\s*[?.]?$/i

/** The concrete step the owner can take. Ambiguous labels and PRs stay as text. */
export function jamesStep(state: RowState, policy: RepoPolicy, subject: PresentSubject): { kind: 'approve'; label: string } | { kind: 'merge'; pr?: number } | { kind: 'done' } | null {
  if (state.kind !== 'busy' || state.work.kind !== 'ended' || state.work.draining || state.work.ending.kind !== 'waiting-on' || state.work.ending.wait.kind !== 'james') return null
  const text = state.work.ending.text
  // docketship#5481: "Approve story 2610 so Claude can add the label?" asks the owner to approve this story; the hub's Approve adds `approved`. Other asks with a `?` stay plain text.
  const approval = subject.kind === 'story' ? STORY_APPROVAL_ASK.exec(text.trim()) : null
  if (approval !== null) return subject.number !== undefined && Number(approval[1]) === subject.number ? { kind: 'approve', label: 'approved' } : null
  if (text.includes('?')) return null
  if ((subject.kind === 'story' || (subject.kind === 'pr' && subject.closesIssue)) && /\b(?:add|apply|set|approve)\b/i.test(text) && !/\b(?:remove|delete|do not|don't)\b/i.test(text)) {
    const words = text.match(/[\w][\w./-]*/g) ?? []
    const matches = [...new Set(words.filter((word) => policy.approvalLabels.some((entry) => entry.endsWith('/*') ? word.startsWith(entry.slice(0, -1)) && word.length > entry.length - 1 : word === entry)))]
    if (matches.length === 1 && /\blabel\b/i.test(text)) return { kind: 'approve', label: matches[0]! }
  }
  if (/\bmerge\b/i.test(text) && !/\b(?:do not|don't|cannot|can't|without|before)\s+merge\b/i.test(text)) {
    if (subject.kind === 'story' && state.facts.kind === 'in-review') {
      const prs = state.facts.prs.filter((pr) => matchesJamesPr(text, pr))
      if (prs.length === 1) return { kind: 'merge', pr: prs[0]!.number }
    }
    if (subject.kind === 'pr' && subject.closesIssue && (state.facts.kind === 'mergeable' || state.facts.kind === 'auto')) return { kind: 'merge' }
  }
  if (/^done\b/i.test(text)) return { kind: 'done' }
  return null
}

/** The buttons a needs-review PR row offers the owner whatever its thread did. No Merge: a thread waiting on something else keeps it off (#818), and Mark reviewed turns the row mergeable. */
const REVIEW_OPS: ReadonlySet<string> = new Set(['mark-reviewed', 'close-pr'])

/** #818: the thread ended `WAITING ON JAMES: merge hold <reasons>`, asking the owner to merge a PR the repo's policy holds. docketship#254: a question that opens with the merge and names the hold counts too. */
export function mergeHoldAsked(state: RowState): boolean {
  return state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' && state.work.ending.wait.kind === 'james' && (MERGE_HOLD_ASK.test(state.work.ending.text) || MERGE_QUESTION_ON_HOLD.test(state.work.ending.text))
}

/**
 * docketship#257: the same merge-hold ask worded as a question and ended as one, not as `WAITING ON [redacted]:`: an open `user_input` request, or a last message ending in `?`.
 * Kept apart from {@link mergeHoldAsked}: the red-row rules (`staleMergeAsk`, `conflictAsked`) read the typed ending only, and a live request keeps its thread.
 */
function mergeHoldQuestionAsked(state: RowState): boolean {
  if (state.kind !== 'busy') return false
  if (state.work.kind === 'asking') return asksMergeOnHold(state.work.question)
  return state.work.kind === 'ended' && state.work.ending.kind === 'question' && state.work.ending.parked !== true && asksMergeOnHold(state.work.ending.text)
}

/**
 * docketship#3456: a PR row whose facts read red with `conflict` while its thread ended waiting on the owner (and did not ask about a merge hold, which #3204's Fix scan owns).
 * The hub sends the thread a rebase reply once per head sha (`rowCandidates` in `automation.ts`), so the row asks the owner nothing.
 */
export function conflictAsked(state: RowState): boolean {
  return state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' && state.work.ending.wait.kind === 'james' && !state.work.draining
    && state.facts.kind === 'red' && state.facts.why.includes('conflict') && !mergeHoldAsked(state)
}

/**
 * A PR row whose facts read red for a fixable non-conflict reason (red checks, stuck status, queue ejection or batch failure) while its thread ended waiting on the owner
 * (not a merge-hold ask, which #3204 owns, and not process-only checks such as `moscow-review` or `hygiene`, which a thread cannot clear). The hub sends the thread back to fix
 * automatically (`rowCandidates` in `automation.ts`), so the owner does not click `heldRedReply`.
 */
export function redAsked(state: RowState, policy?: Pick<RepoPolicy, 'fixSkipChecks'>): boolean {
  if (state.kind !== 'busy' || state.work.kind !== 'ended' || state.work.ending.kind !== 'waiting-on' || state.work.ending.wait.kind !== 'james' || state.work.draining) return false
  if (state.facts.kind !== 'red' || state.facts.why.includes('conflict') || mergeHoldAsked(state)) return false
  if (!state.facts.why.some((why) => why === 'checks' || why === 'stale-status' || why === 'queue-ejected' || why === 'batch-failed')) return false
  const skip = policy?.fixSkipChecks ?? DEFAULT_FIX_SKIP_CHECKS
  const failing = state.facts.failing ?? []
  if (state.facts.why.length === 1 && state.facts.why[0] === 'checks' && failing.length > 0 && failing.every((f) => skip.some((s) => s.toLowerCase() === f.name.toLowerCase()))) return false
  return true
}

/**
 * reqts/conflict-rebase-launch.md: a PR row whose facts read red with `conflict` while its thread ended waiting on a merge or a person (not CI).
 * The wait does not need the branch to stay as it is, so the hub sends the thread the same rebase reply as {@link conflictAsked}, once per head sha. The row keeps its own label (who or what it waits on).
 */
export function conflictWaitRebasable(state: RowState): boolean {
  return state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' && (state.work.ending.wait.kind === 'merge' || state.work.ending.wait.kind === 'person') && !state.work.draining
    && state.facts.kind === 'red' && state.facts.why.includes('conflict')
}

/**
 * reqts/conflict-rebase-launch.md, "A merge-hold ask": a PR row whose facts read red with `conflict` while its thread ended on a merge-hold ask. A merge hold stops the merge, not a rebase.
 * The Fix scan owns such a row while it owes the head sha a Fix (`heldConflictFixOwed`); `due()` in `automation.ts` adds that check before it sends the rebase reply.
 */
export function conflictMergeHoldRebasable(state: RowState): boolean {
  return mergeHoldAsked(state) && state.kind === 'busy' && state.work.kind === 'ended' && !state.work.draining && state.facts.kind === 'red' && state.facts.why.includes('conflict')
}

/** docketship#3456: the row of a conflicting PR whose thread is sent back to rebase. No card; Open and Reply stay for the owner who wants to look. */
function rebasingPresentation(state: Extract<RowState, { kind: 'busy' }>): Presentation {
  const own = workPresentation(state.work).actions.filter((a) => a.op !== 'open-pr' && a.op !== 'merge' && a.op !== 'settle')
  return { section: 'waiting', primary: 'open-pr', label: 'Rebasing: the thread resolves the conflict with its base', actions: [...own, act('open-pr')] }
}

/** The row of a red PR whose thread is sent back automatically to fix its checks or status. No card; Open and Reply stay for the owner who wants to look. */
function fixingPresentation(state: Extract<RowState, { kind: 'busy' }>): Presentation {
  const own = workPresentation(state.work).actions.filter((a) => a.op !== 'open-pr' && a.op !== 'merge' && a.op !== 'settle')
  return { section: 'waiting', primary: 'open-pr', label: 'Fixing: the thread clears what blocks the merge', actions: [...own, act('open-pr')] }
}

/** docketship#3204: a PR row whose thread asked the owner to merge a held PR and whose facts have since gone red. The ask is stale: the Fix scan treats the row like an idle red row, and the row leaves needs-you. */
export function staleMergeAsk(state: RowState): boolean {
  return mergeHoldAsked(state) && state.facts.kind === 'red'
}

/**
 * A PR row whose thread ended saying its work is done and whose facts have since gone red on a check or a conflict (the base moved after a review thread, which cannot push, ended).
 * The claim is stale: the Fix scan treats the row like an idle red row, as #3204 does for a merge ask (docketship#2439 sat red behind a "Says done" card).
 */
export function staleDoneClaim(state: RowState): boolean {
  return state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'claims-done' && !state.work.draining
    && state.facts.kind === 'red' && state.facts.why.some((why) => why === 'checks' || why === 'stale-status' || why === 'conflict' || why === 'queue-ejected' || why === 'batch-failed')
}

/**
 * docketship#4326: a PR row whose thread's run ended `interrupted` and whose facts read red on a check or a conflict. An interrupted run is not a quota ending (the quota rule relaunches that)
 * and the story retry skips a story with an open closing PR, so the Fix scan owns the row like an idle red one. A Stop request that caused the interrupt is checked by the Fix scan, which reads the ledger.
 */
export function staleInterruptedRun(state: RowState): boolean {
  return state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'errored' && state.work.ending.status === 'interrupted' && state.work.ending.reason !== 'quota' && !state.work.draining
    && state.facts.kind === 'red' && state.facts.why.some((why) => why === 'checks' || why === 'stale-status' || why === 'conflict' || why === 'queue-ejected' || why === 'batch-failed')
}

/** docketship#3204: the red row of a stale merge ask or done claim. No Merge, no Settle: the Fix that runs on the row is the next step. */
function staleMergeAskPresentation(state: Extract<RowState, { kind: 'busy' }>, subject: PresentSubject, since = 'the merge ask'): Presentation {
  const reasons = factsLabel(state.facts, subject).replace(/^Red: /, '')
  const own = workPresentation(state.work).actions.filter((a) => a.op !== 'open-pr' && a.op !== 'merge' && a.op !== 'settle')
  return { section: 'waiting', primary: 'open-pr', label: `Red since ${since}: ${reasons}; Fix runs`, actions: [...own, act('open-pr')] }
}

/** #818: a held PR row whose thread asked the owner about the hold. Merge comes first and its confirm names the reasons; the owner's press is the approval. */
function mergeHoldPresentation(state: Extract<RowState, { kind: 'busy' }>, holds: readonly string[]): Presentation {
  const reasons = orElse(holds.join('; '), 'hold')
  // docketship#3189: Settle is not a way out of a merge hold; Start review and Close PR are.
  const own = workPresentation(state.work).actions.filter((a) => a.op !== 'open-pr' && a.op !== 'merge' && a.op !== 'settle')
  return { section: 'needs-you', need: 'merge', primary: 'merge', label: `Merge hold: ${reasons}`, actions: [act('merge', { confirm: `Merge this PR? It is held: ${reasons}` }), act('review'), act('close-pr', { confirm: 'Close this PR? Its change does not land.' }), ...own, act('open-pr')] }
}

/**
 * Pure: no clock, no I/O.
 * `goalMissed` applies to busy rows only, because the thread it names is the busy row's.
 */
export function present(
  state: RowState,
  annotations: PresentAnnotations,
  policy: RepoPolicy,
  subject: PresentSubject,
): Presentation {
  if (subject.attemptGroup !== undefined) {
    const { attemptGroup, ...single } = subject
    const grouped = groupPresentation(attemptGroup, present(state, annotations, policy, single))
    if (grouped.replyTo !== undefined) return groupAskCard(state, grouped, attemptGroup, subject.decision)
    // docketship#211: a comparing row is needs-you too, so it gets Discuss and a card like every other needs-you row.
    return grouped.section === 'needs-you' && grouped.decision === undefined ? moveToNeedsYou(state, grouped, grouped.need ?? 'review', subject.decision ?? {}) : grouped
  }
  // docketship#4089: a failed verify gate leaves the thread ended and open; the row asks the owner instead of reading the thread's done claim.
  const verifyFailed = state.kind === 'busy' && state.facts.kind === 'needs-owner' && state.facts.need === 'verify-failed'
  let p = state.kind === 'busy' && !verifyFailed ? (isDoneUnseen(state) ? doneUnseenPresentation(state.work) : isDoneSilent(state) ? doneSilentPresentation(state.work) : workPresentation(state.work)) : factsPresentation(state.facts, subject)
  // docketship#5286: `settle-blocked` settles a merge wait on a story or epic row and a children wait on an epic row; no other row reads "settling".
  if (state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' && !settlesWait(state.work.ending.wait.kind, subject.kind)) p = { ...p, label: p.label.replace(/, settling$/, '') }
  // docketship#4791: Settle anyway waits out a draining run, as every Settle does.
  if (verifyFailed && state.work.kind === 'ended' && state.work.draining) p = { ...p, actions: p.actions.map((a) => (a.op === 'settle' ? act('settle', { disabled: DRAINING }) : a)) }
  // A story a settle marked for review after a run ended before replying, or after a thread ended with no typed line: Start new is the retry the hub runs on its own, and the owner's press admits the same op.
  if (state.kind === 'idle' && stuckOf(state)?.kind === 'settled') p = { ...p, actions: [...p.actions.slice(0, 1), act('start-new'), ...p.actions.slice(1)] }
  const step = jamesStep(state, policy, subject)
  if (state.kind === 'busy' && step !== null && !isDoneUnseen(state)) {
    const op = step.kind === 'approve' ? 'approve' : step.kind === 'merge' ? 'merge' : 'resume'
    const action = step.kind === 'merge' ? act(op, { confirm: 'Merge this PR?' }) : act(op)
    p = { ...p, primary: op, ...(step.kind === 'approve' ? { need: 'approve' as const } : step.kind === 'merge' ? { need: 'merge' as const } : {}), actions: [action, ...p.actions.filter((a) => a.op !== op)] }
  }
  if (state.kind === 'busy' && subject.kind === 'pr' && state.facts.kind === 'needs-review' && (mergeHoldAsked(state) || mergeHoldQuestionAsked(state))) p = mergeHoldPresentation(state, state.facts.holds)
  if (state.kind === 'busy' && subject.kind === 'pr' && staleMergeAsk(state)) p = staleMergeAskPresentation(state, subject)
  if (state.kind === 'busy' && subject.kind === 'pr' && staleDoneClaim(state)) p = staleMergeAskPresentation(state, subject, 'the thread said done')
  if (state.kind === 'busy' && subject.kind === 'pr' && staleInterruptedRun(state)) p = staleMergeAskPresentation(state, subject, 'the run was interrupted')
  // docketship#3466: the hub sends no rebase reply once the thread used its nudge cap, so the row asks the owner instead of reading Rebasing.
  if (state.kind === 'busy' && subject.kind === 'pr' && conflictAsked(state)) {
    p = annotations.nudgeCapSpent === undefined ? rebasingPresentation(state) : { ...p, label: `Conflict unresolved: the thread used its ${annotations.nudgeCapSpent} nudges` }
  }
  if (state.kind === 'busy' && subject.kind === 'pr' && redAsked(state, policy)) {
    p = annotations.nudgeCapSpent === undefined ? fixingPresentation(state) : { ...p, label: `Red unresolved: the thread used its ${annotations.nudgeCapSpent} nudges` }
  }

  // The owner's own rebase press: a conflicting PR whose thread stopped sends the same canned instruction the hub's conflict
  // nudge sends (`rebaseText`), so the press needs no typed text. The hub builds the text from the facts.
  if (state.kind === 'busy' && subject.kind === 'pr' && state.facts.kind === 'red' && state.facts.why.includes('conflict')
    && (state.work.kind === 'ended' || state.work.kind === 'stalled') && !p.actions.some((a) => a.op === 'resolve-conflict')) {
    const at = p.actions.findIndex((a) => a.op === 'reply')
    const rebase = state.facts.base == null ? act('resolve-conflict', { disabled: 'the base branch is unknown' }) : act('resolve-conflict')
    p = { ...p, actions: at < 0 ? [...p.actions, rebase] : [...p.actions.slice(0, at), rebase, ...p.actions.slice(at)] }
  }

  // A held PR whose thread ended keeps the review buttons beside the thread's. A thread cannot record the owner's review, so a card with only Reply sent "Ready" to the thread and came back (acme/widgets#1577).
  if (state.kind === 'busy' && subject.kind === 'pr' && state.facts.kind === 'needs-review' && state.work.kind === 'ended' && !isDoneUnseen(state) && !mergeHoldAsked(state) && !mergeHoldQuestionAsked(state)) {
    const have = new Set(p.actions.map((a) => a.op))
    const review = factsPresentation(state.facts, subject).actions.filter((a) => REVIEW_OPS.has(a.op) && !have.has(a.op))
    p = { ...p, actions: [...p.actions, ...review] }
  }

  // #667: the thread parked the story and the /goal hook's follow-up turn ended without a word to say, so the marker's reason is the row.
  if (state.kind === 'busy' && annotations.parked !== undefined && state.work.kind === 'ended' && (state.work.ending.kind === 'silent' || state.work.ending.kind === 'missing')) {
    p = { section: 'waiting', primary: 'open', label: `Waiting: ${annotations.parked}`, actions: workPresentation(state.work).actions.filter((a) => a.op !== 'reply' && a.op !== 'start-new') }
  }

  // #677: a closed story's unseen done thread already says the work is finished; a missing GOAL line adds nothing to it.
  // #817: a thread that died on a quota error has no GOAL line to miss; its row already says it waits on the quota.
  const quotaEnded = state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'errored' && state.work.ending.reason === 'quota'
  if (state.kind === 'busy' && annotations.goalMissed && !isDoneUnseen(state) && !isDoneSilent(state) && !quotaEnded) {
    if (p.section === 'needs-you') {
      // The row already asks the owner something (a thread question, a the owner wait): its own label is the question, so keep it and only make Reply available.
      p = { ...p, actions: withReply(p.actions) }
    } else {
      const { need: _need, expect: _expect, ...rest } = p
      p = { ...rest, section: 'tidy', primary: 'reply', label: 'No GOAL line', actions: withReply(p.actions) }
    }
  }

  // #1609: the bridge restored this worktree once and git refused; the label says why, since the row only reaches the owner after that.
  if (annotations.restoreFailure !== undefined && state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'worktree-missing') {
    p = { ...p, label: `Worktree missing: ${annotations.restoreFailure}` }
  }

  // #1609, #4313: a cleanup of this story's record ran and the gap is still there, unedited since; the label says so, since the row only reaches the owner after that. Two covers for one problem
  // leave it with the owner. A problem that changed since the cleanup is not held (the pick covers it again), so its label stays plain.
  if (annotations.cleanupCovers !== undefined && annotations.issueUpdatedAt !== undefined && state.kind === 'idle' && (p.section === 'draft' || p.section === 'tidy')) {
    const hold = cleanupHold(annotations.cleanupCovers, p.label, annotations.issueUpdatedAt)
    const bare = cleanupProblemOf(p.label)
    if (hold === 'ran-once') p = { ...p, label: `${CLEANUP_RAN_ONCE}${bare}` }
    if (hold === 'owner') p = { ...p, label: `${CLEANUP_RAN_TWICE}${bare}` }
  }

  // docketship#4856: a cut-off run's one relaunch is due, so the card waits for the hub. It keeps `start-new`, which the hub's relaunch is admitted through.
  if (annotations.retry === 'due') {
    const { need: _need, expect: _expect, decision: _decision, ...rest } = p
    p = { ...rest, section: 'waiting', primary: 'open', label: `Relaunching once: ${p.label}` }
  }

  // #839: the bridge's one retry of a stuck run. While it runs the row is Claude's; once it fails the row waits on James: retry or drop.
  if (annotations.retry === 'retrying') {
    const { need: _need, expect: _expect, primary, ...rest } = p
    if (annotations.retryAfter !== undefined) {
      // docketship#1694: a config-fault failure waits out its pause. The label names when the bridge retries; Retry stays listed, since the bridge's own retry is admitted through it and the owner may press it early.
      const after = new Date(annotations.retryAfter).toISOString().slice(0, 16).replace('T', ' ')
      p = { ...rest, ...(primary === undefined ? {} : { primary }), section: 'running', label: `Retrying after ${after}Z: ${p.label}` }
    } else {
      const kept = primary !== undefined && !isLaunchOp(primary) ? primary : 'open'
      p = { ...rest, section: 'running', primary: kept, label: `Retrying after: ${p.label}`, actions: p.actions.filter((a) => !isLaunchOp(a.op)) }
    }
  } else if (annotations.retrySkip !== undefined) {
    // docketship#1935: the row waits out a config-fault pause the bridge will not end with a retry, so the label names why instead of a time.
    p = { ...p, label: `${p.label} (not retried: ${annotations.retrySkip})` }
  } else if (annotations.retry === 'exhausted') {
    const { expect: _expect, ...rest } = p
    // docketship#1609: a launch that failed twice names why in the label, since the `expect` text that carried it is dropped here.
    const failure = state.kind === 'busy' && state.work.kind === 'failed' && state.work.why !== 'config-blocked' ? `; ${failureText(state.work)}` : ''
    p = {
      ...rest,
      section: 'needs-you',
      need: 'fix',
      label: `Retried once, stuck again (${p.label}${failure}): retry or drop`,
      actions: [...p.actions.filter((a) => a.op !== 'close'), act('close', { confirm: 'Drop this story? Its issue closes.' })],
    }
  }

  if (annotations.snoozed !== null && SNOOZABLE.includes(p.section)) {
    const { need: _need, ...rest } = p
    p = { ...rest, section: 'snoozed', actions: withSnooze(p.actions) }
  }

  // An epic whose verify thread passed closes only after each unaccepted `owner:` item is accepted, so its card offers accept-item.
  if (p.section === 'needs-you' && (subject.decision?.ownerItems?.length ?? 0) > 0 && state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' && reportsPassedVerification(state.work.ending.text) && !p.actions.some((a) => a.op === 'accept-item')) p = { ...p, actions: [...p.actions, act('accept-item')] }

  // docketship#208: a thread that ended waiting on the owner to grant a launch budget lists Answer, the press that grants the story a new budget window. Admission accepts any op the row lists.
  if (p.section === 'needs-you' && subject.kind !== 'pr' && state.kind === 'busy' && state.work.kind === 'ended' && !state.work.draining && state.work.ending.kind === 'waiting-on' && state.work.ending.wait.kind === 'james' && asksBudgetGrant(state.work.ending.text) && !p.actions.some((a) => a.op === 'answer')) p = { ...p, actions: [...p.actions, act('answer')] }

  // docketship#3266: every needs-you row can open a discussion with its card's context: its own thread when it has one, else a new discussion thread.
  if (p.section === 'needs-you') p = { ...p, actions: withDiscuss(p.actions) }
  // Live, 2026-12-04: a busy PR row that asks the owner ("Merge this PR?") listed no Open PR, so its card could not reach the PR it asked about.
  if (p.section === 'needs-you' && subject.kind === 'pr' && !p.actions.some((a) => a.op === 'open-pr')) p = { ...p, actions: [...p.actions, act('open-pr')] }

  p = arrange(p, subject)

  if (state.kind === 'idle' && state.t3 === 'unknown') {
    const actions = p.actions.filter((a) => !isLaunchOp(a.op))
    const { primary, ...rest } = p
    // A removed launch primary falls back to the first Go to link (spec §1 rule 5), else the row has none.
    const kept = primary !== undefined && actions.some((a) => a.op === primary) ? primary : actions.find((a) => ACTION_SPEC[a.op].group === 'goto')?.op
    p = { ...rest, ...(kept === undefined ? {} : { primary: kept }), label: `${p.label} (${t3UnreadableText(state.t3Why)})`, actions }
  }
  // The owner, 2026-11-11: every needs-you row carries a decision, not only a state name.
  if (p.section === 'needs-you') p = { ...p, decision: decisionFor(state, p, annotations.nudgeCapSpent === undefined ? subject.decision : { ...subject.decision, nudgeCapSpent: annotations.nudgeCapSpent }) }
  return holdForRunWait(p, subject.decision, subject.kind, asksChoice(state))
}

const HELD_OPEN_OPS = ['open-pr', 'open', 'open-issue'] as const

/**
 * A story card whose Run step waits on a PR that is still open moves to `waiting`: the PR's own card asks for the merge, and the step's card comes once it merged.
 * The row drops its need and card and keeps its other actions. A card that also asks the owner to decide something (`asks`) stays, without the step. Any other row is returned as it came.
 */
function holdForRunWait(p: Presentation, context: DecisionContext | undefined, kind: SubjectKind, asks: boolean): Presentation {
  const d = p.decision
  // A PR row is the card that asks for the merge, so it is never held on its own PR.
  if (kind === 'pr' || p.section !== 'needs-you' || d === undefined) return p
  const wait = runWaitOf({ ...(d.run === undefined || context?.run == null ? {} : { run: context.run }), ...(d.ownerRun === undefined ? {} : { ownerRun: d.ownerRun }) }, context?.afterMerge)
  if (wait === null || wait.state !== 'open') return p
  if (asks) {
    const { run: _run, ownerRun: _ownerRun, ...question } = d
    return { ...p, decision: question }
  }
  const { need: _need, decision: _decision, primary: _primary, ...rest } = p
  const primary = HELD_OPEN_OPS.find((op) => p.actions.some((a) => a.op === op && a.disabled === undefined))
  return { ...rest, ...(primary === undefined ? {} : { primary }), section: 'waiting', label: heldLabel(wait.pr) }
}

/**
 * docketship#4666: a running group row that asks the owner gets what every other needs-you row gets: Discuss, and a card. The card is the asking attempt's own (its Work frames the question),
 * and its question names the attempt. The `comparing` row gets its card in `present`.
 */
function groupAskCard(state: RowState, p: Presentation, input: AttemptGroupInput, context: DecisionContext | undefined): Presentation {
  const asked = groupAsking(input)
  if (asked === null || (asked.work.kind !== 'asking' && asked.work.kind !== 'ended')) return p
  const offered = withDiscuss(p.actions)
  const actions = ACTION_GROUPS.flatMap((g) => offered.filter((a) => ACTION_SPEC[a.op].group === g))
  const moved: Presentation = { ...p, actions }
  const attemptState: RowState = { kind: 'busy', work: asked.work, facts: state.facts }
  const card = decisionFor(attemptState, moved, context)
  const question = card.question === '' ? `Attempt ${asked.index} of ${asked.n} asks you a question.` : `Attempt ${asked.index} of ${asked.n} asks: ${card.question}`
  return { ...moved, decision: { ...card, question } }
}

function withDiscuss(actions: Action[]): Action[] {
  return actions.some((a) => a.op === 'discuss') ? actions : [...actions, act('discuss')]
}

/** docketship#3525: for a caller that moves a presented row to needs-you after `present()` ran. The row gets Discuss, in its action group, and a card, as `present()` gives every needs-you row. */
export function moveToNeedsYou(state: RowState, p: Presentation, need: NonNullable<Presentation['need']>, context: DecisionContext): Presentation {
  const offered = withDiscuss(p.actions)
  const actions = ACTION_GROUPS.flatMap((g) => offered.filter((a) => ACTION_SPEC[a.op].group === g))
  const moved: Presentation = { ...p, section: 'needs-you', need, actions }
  return { ...moved, decision: decisionFor(state, moved, context) }
}

/** The parenthetical on a row whose launch actions are removed because T3 cannot be read. */
function t3UnreadableText(why: SourceProblem | undefined): string {
  if (why === undefined) return 'T3 unreadable'
  switch (why.kind) {
    case 't3-db-locked': return 'T3 database locked, retrying'
    case 't3-db-missing': return 'T3 database not found'
    case 't3-schema-changed': return 'T3 database schema changed'
    default: return `T3 environment unreachable: ${why.kind}`
  }
}

function assertNever(value: never): never {
  // Unreachable for well-typed input; the throw only satisfies the return type.
  return value
}
