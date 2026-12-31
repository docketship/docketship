// The story machine as one ordered row list (docs/architecture/state-machines.md section 1; tests/helpers/story-oracle.ts storyDisposition; src/core/derive.ts done-claimed override).
// A story's state is derived from its facts each time, so a row is a guard over the facts plus the state it declares. storyState walks the base rows in order and the
// first match wins; the override row then runs on that result. The Mermaid diagram renders from these same rows. Pure: no I/O, `now` is an argument,
// and the only import from src/ is a type.
import type { Disposition, IssueFacts, IssueRef, IssueRefKey, RepoPolicy } from '../../../src/core/model.ts'
import { ownerName } from '../../../src/core/owner.ts'
import { heldForUntrustedAuthor, trustedAuthorsOf } from '../../../src/core/trust.ts'
import { ownerInputsGate } from '../../../src/core/owner-inputs.ts'
import { evaluateApprovals } from '../../../src/core/approvals.ts'
import { unreadGateReply } from '../../../src/core/reviewer-reply.ts'

/** docketship#3490: the label event's actor and time, as the `on-hold` hold carries them; empty when the read carried no event. */
export const holdStampOf = (issue: Pick<IssueFacts, 'heldBy'>): { by?: string | null; at?: string } => (issue.heldBy == null ? {} : { by: issue.heldBy.login, at: issue.heldBy.at })

/** docketship#3494: the status comment's author and time, as the `marker` hold carries them; empty when the read carried no stamp. */
export const markerStampOf = (issue: Pick<IssueFacts, 'markerBy'>): { by?: string | null; at?: string } => (issue.markerBy === undefined ? {} : { by: issue.markerBy.login, at: issue.markerBy.at })

/** docketship#424: `{ reply }` when a gate reviewer's comment since the marker was written has no later answer; empty otherwise. */
const replyOf = (issue: Pick<IssueFacts, 'markerBy' | 'recentComments'>, policy: RepoPolicy): { reply?: { by: string; at: string } } => {
  const reply = unreadGateReply(policy.approvals ?? [], issue.markerBy?.at, issue.recentComments ?? [])
  return reply === null ? {} : { reply }
}

export const STORY_STATES = [
  'Ready', 'InReview', 'ClosedDone', 'ClosedDropped', 'ClosedItems', 'Define', 'Repro', 'Review', 'Answer', 'Approve',
  'Stopped', 'DoneClaimed', 'Blocked', 'Deferred', 'HeldOnHold', 'HeldMarker', 'HeldData', 'HeldExternal', 'HeldUntrusted',
] as const

export type StoryStateName = (typeof STORY_STATES)[number]

/** Who acts on a story in a state: the `hub` (a sweep, tick or timer), a `thread` (a running or ended build thread), the `owner` (the repo owner decides), or another `person` (a named reviewer or an outside party). */
export type StoryOwner = 'hub' | 'thread' | 'owner' | 'person'

/**
 * docketship#3879: each state's owner and the automatic exit that moves a story out of it, as the short name of the rule (`none`: nothing automatic moves it, so a person or an outside event must).
 * A `Record` over `StoryStateName` makes a missing state a type error; tests/unit/story-table/story-exits.test.ts fails at run time on an empty owner or exit.
 */
export const STORY_STATE_EXITS: Record<StoryStateName, { owner: StoryOwner; exit: string }> = {
  Ready: { owner: 'hub', exit: 'autostart' },
  InReview: { owner: 'hub', exit: 'auto-merge' },
  ClosedDone: { owner: 'hub', exit: 'terminal' },
  ClosedDropped: { owner: 'hub', exit: 'terminal' },
  ClosedItems: { owner: 'owner', exit: 'none' },
  Define: { owner: 'owner', exit: 'none' },
  Repro: { owner: 'owner', exit: 'none' },
  Review: { owner: 'owner', exit: 'none' },
  Answer: { owner: 'owner', exit: 'none' },
  Approve: { owner: 'owner', exit: 'none' },
  Stopped: { owner: 'hub', exit: 'stuck-nudge' },
  DoneClaimed: { owner: 'hub', exit: 'close-claimed' },
  Blocked: { owner: 'hub', exit: 'blocker-closes' },
  Deferred: { owner: 'hub', exit: 'defer-date' },
  HeldOnHold: { owner: 'owner', exit: 'none' },
  HeldMarker: { owner: 'thread', exit: 'none' },
  HeldData: { owner: 'owner', exit: 'none' },
  HeldExternal: { owner: 'person', exit: 'none' },
  HeldUntrusted: { owner: 'owner', exit: 'none' },
}

/** Who usually makes the facts change: a row `op`, a GitHub `webhook`, a `sweep` of GitHub, a thread writing through `t3`, a bridge `tick`, or a thread `ending`. */
export type TriggerKind = 'op' | 'webhook' | 'sweep' | 't3' | 'tick' | 'ending'

/** The marker reason that returns a story with a PR to the fall-through. packages/core keeps its own copy; a test pins it to `UNDELIVERED_WAKE_REASON` in src/core/model.ts. */
export const UNDELIVERED_WAKE_REASON = 'wake undelivered'

/** The done-claimed override's inputs, read from the story's threads and launches by the caller (derive.ts reads them today). */
export interface DoneClaim {
  /** The story's work reads `none` and a thread has run. */
  idle: boolean;
  /** The newest build thread settled saying the Done-when holds. */
  settledDone: boolean;
  /** A non-cleanup launch started after that thread. Only a Ready story reads it. */
  launchedLater: boolean;
  /** Why the bridge may not close the story itself (closeHold in facts.ts); null: it closes the story. */
  hold: string | null;
}

export interface StoryFactsInput {
  issue: IssueFacts;
  policy: RepoPolicy;
  /** Absent: no thread claimed the story done, so the override does not run. */
  doneClaim?: DoneClaim;
}

interface RowBase {
  /** Stable name; the diagram and the tests refer to it. */
  id: string;
  trigger: TriggerKind;
  /** The event that usually makes the guard true, in the architecture doc's words. */
  event: string;
  /** The condition on the facts, as the diagram edge label. No colon, semicolon, quote or brace: Mermaid reads them. */
  guard: string;
  /** The state the row declares; the disposition `when` returns is the one `storyStateName` maps to it. */
  to: StoryStateName;
}

export type StoryRow =
  | (RowBase & { phase: 'base'; when: (facts: StoryFactsInput, now: Date) => Disposition | null })
  | (RowBase & { phase: 'override'; when: (facts: StoryFactsInput, now: Date, base: Disposition) => Disposition | null })

export const DAY = /^\d{4}-\d{2}-\d{2}$/

/** `YYYY-MM-DD` naming a real calendar day. */
export function isCalendarDate(text: string): boolean {
  if (!DAY.test(text)) return false
  const parsed = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(text)
}

/** Local midnight at the start of the day after `until` (`YYYY-MM-DD`): the first instant a deferred story reads ready. */
export function deferredEnd(until: string): number {
  const [y, m, d] = until.split('-').map(Number)
  return new Date(y ?? 0, (m ?? 1) - 1, (d ?? 1) + 1).getTime()
}

/** A label-list entry ending in `/*` matches any label with that prefix; any other entry matches exactly. */
function hasMatchingLabel(labels: readonly string[], entries: readonly string[]): boolean {
  return entries.some((entry) => (entry.endsWith('/*') ? labels.some((label) => label.startsWith(entry.slice(0, -1))) : labels.includes(entry)))
}

export const openRefs = (refs: readonly IssueRef[]): IssueRefKey[] => refs.filter((r) => r.state === 'open' || r.state === 'unread').map((r) => r.ref)
export const unique = (refs: readonly IssueRefKey[]): IssueRefKey[] => [...new Set(refs)]

/** The `blocked_by` rule of the story and epic rows. docketship#4829: a blocker GitHub only counts blocks too, with no ref to name. */
export function dependencyBlock(issue: Pick<IssueFacts, 'blockedBy' | 'unlistedBlockers'>): Extract<Disposition, { kind: 'blocked' }> | null {
  const open = unique(openRefs(issue.blockedBy))
  return open.length > 0 || (issue.unlistedBlockers ?? 0) > 0 ? { kind: 'blocked', refs: open } : null
}

type Closed = Extract<Disposition, { kind: 'closed' }>

export function closed({ issue }: { issue: IssueFacts }): Closed | null {
  const marker = issue.marker
  // A done or dropped marker on an open issue reads as a close only while the owner has review items to accept.
  const markerClosed = (marker?.status === 'done' || marker?.status === 'dropped') && issue.reviewItems.length > 0
  if (!markerClosed && issue.state !== 'closed') return null
  const reason = issue.stateReason?.toUpperCase() ?? ''
  const dropped = marker?.status === 'dropped' || reason === 'NOT_PLANNED' || reason === 'DUPLICATE'
  return { kind: 'closed', how: dropped ? 'dropped' : 'done', reviewItems: issue.reviewItems }
}

/** A `blocked` marker with refs: an open ref blocks; refs all closed fall through. Stories only: the epic children branch is not part of this machine. */
function markerBlocks({ issue }: StoryFactsInput): Disposition | null {
  const marker = issue.marker
  if (marker?.status !== 'blocked' || issue.markerRefs.length === 0) return null
  const closeWait = /^WAITING ON (?:(?:[\w.-]+\/[\w.-]+)?#\d+|#children) \(thread .+\)$/.test(marker.reason ?? '')
  const open = closeWait ? issue.markerRefs.filter((r) => r.state !== 'closed').map((r) => r.ref) : openRefs(issue.markerRefs)
  return open.length > 0 ? { kind: 'blocked', refs: unique(open) } : null
}

/** reqts/approvals-policy.md: the group ids of the `approvals` gates a story matches, has not cleared and that block the start. As src/core/facts.ts `approvalStartHold`; a story carries no changed files, so the path matcher never matches. A repo with no `approvals` never reaches the evaluator. */
function approvalStartGroups(issue: Pick<IssueFacts, 'labels'>, policy: RepoPolicy, now: Date): string[] {
  if (policy.approvals === undefined || policy.approvals.length === 0) return []
  const approved = issue.labels.includes('approved') || issue.labels.includes('agent-in-progress')
  const verdict = evaluateApprovals(policy.approvals, { stage: 'story', labels: issue.labels, paths: [], approved }, now, () => false)
  return verdict.blocksStart ? verdict.waitingOn : []
}

function approves({ issue, policy }: StoryFactsInput): boolean {
  // The claim swap can drop `approved` in the same second; a claimed story was already approved.
  const approved = issue.labels.includes('approved') || issue.labels.includes('agent-in-progress')
  // `needs-decision` plus a Parked entry or open question is a thread's question, so it reads as an answer; any other approval label still reads approve.
  const parkedQuestion = issue.labels.includes('needs-decision') && (issue.parked.length > 0 || issue.questions.length > 0)
  const approvalLabelled = hasMatchingLabel(parkedQuestion ? issue.labels.filter((label) => label !== 'needs-decision') : issue.labels, policy.approvalLabels)
  return (policy.storyDefault === 'proposed' || approvalLabelled) && !approved
}

function answer({ issue }: StoryFactsInput): Disposition | null {
  const marker = issue.marker
  const asking = marker?.status === 'needs-input' && marker.rawStatus !== 'needs-review'
  const labelled = issue.labels.includes('needs-decision')
  if (!asking && !labelled && issue.parked.length === 0 && issue.questions.length === 0) return null
  const detail = (asking ? marker.reason : null) ?? issue.parked[0] ?? issue.questions[0] ?? (labelled ? 'needs-decision label' : 'needs input')
  return { kind: 'needs-owner', need: 'answer', detail }
}

/** The done claim counts on a Ready or Stopped base: the newest build thread settled saying done with the work idle, and no launch followed it on a Ready story. */
function claimApplies(doneClaim: DoneClaim | undefined, base: Disposition): doneClaim is DoneClaim {
  const eligible = base.kind === 'ready' || (base.kind === 'needs-owner' && base.need === 'stopped')
  if (doneClaim === undefined || !eligible || !doneClaim.idle || !doneClaim.settledDone) return false
  return !(base.kind === 'ready' && doneClaim.launchedLater)
}

/** The rows in evaluation order. The override row is last and runs on the base result. */
export const STORY_ROWS: readonly StoryRow[] = [
  {
    id: 'closed-items', phase: 'base', to: 'ClosedItems', trigger: 'op',
    event: 'A PR merges and unaccepted owner Done-when items remain',
    guard: 'closed by state or by a done or dropped marker, with review items',
    when: (f) => {
      const c = closed(f)
      return c !== null && c.reviewItems.length > 0 ? c : null
    },
  },
  {
    id: 'closed-dropped', phase: 'base', to: 'ClosedDropped', trigger: 'op',
    event: 'The issue closes as not planned or duplicate, or a dropped marker exists',
    guard: 'closed as dropped (dropped marker, NOT_PLANNED or DUPLICATE) with no review items',
    when: (f) => {
      const c = closed(f)
      return c !== null && c.how === 'dropped' ? c : null
    },
  },
  {
    id: 'closed-done', phase: 'base', to: 'ClosedDone', trigger: 'op',
    event: 'The issue closes as completed',
    guard: 'closed as done with no review items',
    when: (f) => closed(f),
  },
  {
    id: 'deferred', phase: 'base', to: 'Deferred', trigger: 't3',
    event: 'A deferred marker with until on or after today',
    guard: 'a deferred marker with a valid until and now before local midnight after until',
    when: ({ issue }, now) => {
      const marker = issue.marker
      if (marker?.status !== 'deferred' || marker.until === null || !DAY.test(marker.until)) return null
      return now.getTime() < deferredEnd(marker.until) ? { kind: 'deferred', until: marker.until } : null
    },
  },
  {
    id: 'held-untrusted-author', phase: 'base', to: 'HeldUntrusted', trigger: 'webhook',
    event: 'An issue is filed by a login outside the trusted set, or the approved label is added by an untrusted actor',
    guard: 'the author is not the owner, a collaborator or a trusted author, and no trusted actor added approved',
    when: ({ issue, policy }) => (heldForUntrustedAuthor(issue, trustedAuthorsOf(policy)) ? { kind: 'held', why: { code: 'untrusted-author', login: issue.author?.login ?? null } } : null),
  },
  {
    id: 'held-external', phase: 'base', to: 'HeldExternal', trigger: 'webhook',
    event: 'A label named by a policy holds entry, without its unless label, or a story matches an approvals gate that blocks the start',
    guard: 'a policy hold matches a label and its unless label is absent, or an uncleared approvals gate with blocksStart matches the labels',
    when: ({ issue, policy }, now) => {
      const hold = policy.holds.find((h) => hasMatchingLabel(issue.labels, h.labels) && (h.unless === null || !issue.labels.includes(h.unless)))
      const prs = issue.closingPrs.length > 0 ? { prs: issue.closingPrs } : {}
      if (hold !== undefined) return { kind: 'held', why: { code: 'external', text: hold.waitingOn, ...prs } }
      const groups = approvalStartGroups(issue, policy, now)
      return groups.length === 0 ? null : { kind: 'held', why: { code: 'external', text: groups.join(', '), ...prs } }
    },
  },
  {
    id: 'held-on-hold', phase: 'base', to: 'HeldOnHold', trigger: 'webhook',
    event: 'The on-hold label is added',
    guard: 'labels has on-hold',
    when: ({ issue }) => (issue.labels.includes('on-hold') ? { kind: 'held', why: { code: 'on-hold-label', ...holdStampOf(issue) } } : null),
  },
  {
    id: 'held-data', phase: 'base', to: 'HeldData', trigger: 'sweep',
    event: 'A data finding appears (cycle, dropped blocker, no epic, blocker overflow, unknown journey)',
    guard: 'data findings is not empty',
    when: ({ issue }) => {
      const finding = issue.dataFindings[0]
      return finding === undefined ? null : { kind: 'held', why: { code: 'data', finding } }
    },
  },
  {
    id: 'blocked-marker-held', phase: 'base', to: 'HeldMarker', trigger: 't3',
    event: 'A blocked marker with no refs',
    guard: 'a blocked marker with no refs',
    when: ({ issue, policy }) => (issue.marker?.status === 'blocked' && issue.markerRefs.length === 0 ? { kind: 'held', why: { code: 'marker', text: issue.marker.reason ?? '', ...markerStampOf(issue), ...replyOf(issue, policy) } } : null),
  },
  {
    id: 'blocked-marker-blocked', phase: 'base', to: 'Blocked', trigger: 't3',
    event: 'A blocked marker lists an open ref',
    guard: 'a blocked marker whose refs include an open one',
    when: (f) => markerBlocks(f),
  },
  {
    id: 'blocked-by', phase: 'base', to: 'Blocked', trigger: 'webhook',
    event: 'An open blocked_by edge is added',
    guard: 'blocked by edges include an open ref',
    when: ({ issue }) => dependencyBlock(issue),
  },
  {
    id: 'owner-inputs', phase: 'base', to: 'Approve', trigger: 'webhook',
    event: 'A story body lists an Owner inputs item with no recorded answer',
    guard: 'the Owner inputs section has an unanswered item and no closing PR exists',
    when: ({ issue }) => ownerInputsGate(issue),
  },
  {
    id: 'decision-over-review', phase: 'base', to: 'Answer', trigger: 'webhook',
    event: 'The needs-decision label is added while a PR that closes the story is open',
    guard: 'closing PRs is not empty and the needs-decision label is present',
    when: (f) => (f.issue.closingPrs.length > 0 && f.issue.labels.includes('needs-decision') ? answer(f) : null),
  },
  {
    id: 'in-review', phase: 'base', to: 'InReview', trigger: 'webhook',
    event: 'A PR that closes the story opens',
    guard: 'closing PRs is not empty and the marker is not a ready marker with the wake-undelivered reason',
    when: ({ issue }) => {
      const wakeRecovery = issue.marker?.status === 'ready' && issue.marker.reason === UNDELIVERED_WAKE_REASON
      return issue.closingPrs.length > 0 && !wakeRecovery ? { kind: 'in-review', prs: issue.closingPrs } : null
    },
  },
  {
    id: 'approve', phase: 'base', to: 'Approve', trigger: 'webhook',
    event: 'The repo storyDefault is proposed, or an approval label is added',
    guard: 'story default is proposed or an approval label matches, and neither approved nor agent-in-progress is present',
    when: (f) => (approves(f) ? { kind: 'needs-owner', need: 'approve', detail: 'approve?' } : null),
  },
  {
    id: 'answer', phase: 'base', to: 'Answer', trigger: 't3',
    event: 'A needs-input marker, a Parked bullet, an open question, or the needs-decision label',
    guard: 'a needs-input marker, the needs-decision label, a Parked bullet or an open question',
    when: (f) => answer(f),
  },
  {
    id: 'review', phase: 'base', to: 'Review', trigger: 't3',
    event: 'A needs-review marker or label',
    guard: 'a needs-review marker or label',
    when: ({ issue }) => (issue.marker?.rawStatus === 'needs-review' || issue.labels.includes('needs-review') ? { kind: 'needs-owner', need: 'review', detail: issue.marker?.reason ?? 'needs review' } : null),
  },
  {
    id: 'repro', phase: 'base', to: 'Repro', trigger: 'webhook',
    event: 'A defect label exists and no Repro comment exists',
    guard: 'labels has defect and no repro comment is posted',
    when: ({ issue }) => (issue.labels.includes('defect') && issue.reproPosted !== true ? { kind: 'needs-owner', need: 'repro', detail: 'no failing test posted yet' } : null),
  },
  {
    id: 'define', phase: 'base', to: 'Define', trigger: 'webhook',
    event: 'The Done when section is removed or a lint line appears',
    guard: 'no Done when section or lint lines are present',
    when: ({ issue }) => (issue.hasDoneWhen && issue.lint.length === 0 ? null : { kind: 'needs-owner', need: 'define', detail: issue.lint[0] ?? 'no ## Done when section' }),
  },
  {
    id: 'stopped', phase: 'base', to: 'Stopped', trigger: 't3',
    event: 'A thread writes the active marker and later ends with no PR',
    guard: 'marker status is active',
    when: ({ issue }) => (issue.marker?.status === 'active' ? { kind: 'needs-owner', need: 'stopped', detail: 'marked active, no live thread' } : null),
  },
  {
    id: 'ready', phase: 'base', to: 'Ready', trigger: 'tick',
    event: 'No earlier row matches',
    guard: 'no earlier row matched',
    when: () => ({ kind: 'ready' }),
  },
  {
    // docketship#4861: a `wake undelivered` marker reads a story with an open closing PR as Ready; once its build thread settles done, the PR's merge closes the story.
    id: 'claimed-in-review', phase: 'override', to: 'InReview', trigger: 'ending',
    event: 'The last build thread settled saying done while a PR that closes the story is open',
    guard: 'base state is Ready or Stopped, the last thread settled saying done, no launch followed a Ready story, and closing PRs is not empty',
    when: ({ issue, doneClaim }, _now, base) => (claimApplies(doneClaim, base) && issue.closingPrs.length > 0 ? { kind: 'in-review', prs: issue.closingPrs } : null),
  },
  {
    id: 'done-claimed', phase: 'override', to: 'DoneClaimed', trigger: 'ending',
    event: 'The last build thread settled with the settle block or EXIT: done',
    guard: 'base state is Ready or Stopped, the last thread settled saying done, and no launch followed a Ready story',
    when: ({ doneClaim }, _now, base) => {
      if (doneClaim === undefined || !claimApplies(doneClaim, base)) return null
      return doneClaim.hold === null
        ? { kind: 'needs-owner', need: 'done-claimed', detail: 'the last build thread ended as finished', autoClose: true }
        : { kind: 'needs-owner', need: 'done-claimed', detail: `the last build thread ended as finished; held for ${ownerName()}: ${doneClaim.hold}` }
    },
  },
]
