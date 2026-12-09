// The epic machine as one ordered row list (docs/architecture/state-machines.md section 2; src/core/facts.ts epicDisposition; src/core/derive.ts done-claimed override).
// Same shape as story-rows.ts: epicState walks the base rows in order and the first match wins; the override row then runs on that result. The Mermaid diagram
// renders from these same rows. Pure: no I/O, `now` is an argument, and the only import from src/ is a type.
import type { Disposition, IssueFacts, RepoPolicy } from '../../../src/core/model.ts'
import { DAY, closed, deferredEnd, dependencyBlock, holdStampOf, markerStampOf, openRefs, unique, type DoneClaim, type TriggerKind } from './story-rows.ts'
import { ownerName } from '../../../src/core/owner.ts'
import { closedStoriesDetail } from '../../../src/core/epic-detail.ts'

export const EPIC_STATES = [
  'Ready', 'Proposed', 'Verify', 'Answer', 'Blocked', 'Deferred', 'HeldOnHold', 'HeldMarker', 'HeldData', 'ClosedDone', 'ClosedDropped', 'ClosedItems', 'DoneClaimed',
] as const

export type EpicStateName = (typeof EPIC_STATES)[number]

/** Timestamps the caller reads for the progress clock (ruling 6). The epic's own marker `confirmedAt` and `createdAt` are on the issue. */
export interface EpicProgress {
  /** `closedAt` of each child story that has closed. */
  childClosedAt: readonly string[];
  /** `mergedAt` of each merged PR that closed a child story. */
  prMergedAt: readonly string[];
}

export interface EpicFactsInput {
  issue: IssueFacts;
  policy: RepoPolicy;
  progress: EpicProgress;
  /** Absent: no thread claimed the epic done, so the override does not run. */
  doneClaim?: DoneClaim;
  /** `closeHold(issue, policy)` (src/core/facts.ts): why the github class may not close an epic whose stories are all closed; null: no hold. Absent: not read, so the Verify state carries no `autoClose`. */
  closeHold?: string | null;
}

interface RowBase {
  /** Stable name; the diagram and the tests refer to it. */
  id: string;
  trigger: TriggerKind;
  /** The event that usually makes the guard true, in the architecture doc's words. */
  event: string;
  /** The condition on the facts, as the diagram edge label. No colon, semicolon, quote or brace: Mermaid reads them. */
  guard: string;
  /** The state the row declares; the disposition `when` returns is the one `epicStateName` maps to it. */
  to: EpicStateName;
}

export type EpicRow =
  | (RowBase & { phase: 'base'; when: (facts: EpicFactsInput, now: Date) => Disposition | null })
  | (RowBase & { phase: 'override'; when: (facts: EpicFactsInput, now: Date, base: Disposition) => Disposition | null })

const CHILDREN_WAIT = /^WAITING ON #children \(thread .+\)$/
const CLOSE_WAIT = /^WAITING ON (?:(?:[\w.-]+\/[\w.-]+)?#\d+|#children) \(thread .+\)$/

/** A `blocked` marker. A `WAITING ON #children` reason follows the epic's children: unread or changed children hold, an open child blocks, all closed falls through. Any other reason follows the marker refs. */
function markerOutcome(issue: IssueFacts): Disposition | null {
  const marker = issue.marker
  if (marker?.status !== 'blocked') return null
  if (CHILDREN_WAIT.test(marker.reason ?? '')) {
    // docketship#1941: a missing ## Stories heading does not hold the wait; (#4615) any other problem still does. The literal is src/core/model.ts NO_STORIES_HEADING; a value import from src/core/model.ts would pull it into gen-diagrams' plain-node chain, where model.ts's './ask.js' does not resolve.
    const problems = issue.epicChildren?.problems.filter((problem) => problem !== 'no ## Stories heading')
    if (problems === undefined || problems.length > 0) {
      return { kind: 'held', why: { code: 'marker', text: problems?.[0] ?? 'sub-issues not read' } }
    }
    if (issue.children.length > 0 && issue.children.every((c) => c.state === 'closed')) return null
    const expected = new Set((marker.refs ?? []).map((ref) => ref.toLowerCase()))
    if (issue.children.length === 0 || issue.children.some((c) => !expected.has(c.ref.toLowerCase())) || expected.size !== issue.children.length) {
      return { kind: 'held', why: { code: 'marker', text: 'epic children changed; reconfirm the wait' } }
    }
    const open = issue.children.filter((c) => c.state !== 'closed').map((c) => c.ref)
    return open.length > 0 ? { kind: 'blocked', refs: open } : null
  }
  if (issue.markerRefs.length === 0) return { kind: 'held', why: { code: 'marker', text: marker.reason ?? '', ...markerStampOf(issue) } }
  const open = CLOSE_WAIT.test(marker.reason ?? '') ? issue.markerRefs.filter((r) => r.state !== 'closed').map((r) => r.ref) : openRefs(issue.markerRefs)
  return open.length > 0 ? { kind: 'blocked', refs: unique(open) } : null
}

/** The rows in evaluation order. The override row is last and runs on the base result. */
export const EPIC_ROWS: readonly EpicRow[] = [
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
    event: 'A blocked marker with no refs, or epic children that changed or could not be read',
    guard: 'a blocked marker with no refs, or a children wait whose children are unread, have a problem or changed',
    when: ({ issue }) => {
      const hit = markerOutcome(issue)
      return hit?.kind === 'held' ? hit : null
    },
  },
  {
    id: 'blocked-marker-blocked', phase: 'base', to: 'Blocked', trigger: 't3',
    event: 'A blocked marker lists an open ref, or a WAITING ON #children marker has an open child',
    guard: 'a blocked marker whose refs include an open one, or a children wait with an open child',
    when: ({ issue }) => {
      const hit = markerOutcome(issue)
      return hit?.kind === 'blocked' ? hit : null
    },
  },
  {
    id: 'blocked-by', phase: 'base', to: 'Blocked', trigger: 'webhook',
    event: 'An open blocked_by edge is added',
    guard: 'blocked by edges include an open ref',
    when: ({ issue }) => dependencyBlock(issue),
  },
  {
    id: 'answer', phase: 'base', to: 'Answer', trigger: 't3',
    event: 'A needs-input marker',
    guard: 'marker status is needs-input',
    when: ({ issue }) => (issue.marker?.status === 'needs-input' ? { kind: 'needs-owner', need: 'answer', detail: issue.marker.reason ?? 'needs input' } : null),
  },
  {
    id: 'proposed', phase: 'base', to: 'Proposed', trigger: 'webhook',
    event: 'The proposed label is added',
    guard: 'labels has proposed',
    when: ({ issue }) => (issue.labels.includes('proposed') ? { kind: 'needs-owner', need: 'activate', detail: 'proposed epic' } : null),
  },
  {
    id: 'verify', phase: 'base', to: 'Verify', trigger: 'webhook',
    event: 'The last child story closes',
    guard: 'at least one child and every child closed',
    when: ({ issue }) => (issue.children.length >= 1 && issue.children.every((c) => c.state === 'closed') ? { kind: 'needs-owner', need: 'verify', detail: closedStoriesDetail(issue.children, issue.repo) } : null),
  },
  {
    id: 'ready', phase: 'base', to: 'Ready', trigger: 'tick',
    event: 'No earlier row matches',
    guard: 'no earlier row matched',
    when: () => ({ kind: 'ready' }),
  },
  {
    id: 'done-claimed', phase: 'override', to: 'DoneClaimed', trigger: 'ending',
    event: 'The last build thread settled with the settle block or EXIT: done',
    guard: 'base state is Ready, the last thread settled saying done, and no launch followed',
    when: ({ doneClaim }, _now, base) => {
      if (doneClaim === undefined || base.kind !== 'ready' || !doneClaim.idle || !doneClaim.settledDone || doneClaim.launchedLater) return null
      return doneClaim.hold === null
        ? { kind: 'needs-owner', need: 'done-claimed', detail: 'the last build thread ended as finished', autoClose: true }
        : { kind: 'needs-owner', need: 'done-claimed', detail: `the last build thread ended as finished; held for ${ownerName()}: ${doneClaim.hold}` }
    },
  },
  {
    id: 'verify-close', phase: 'override', to: 'Verify', trigger: 'webhook',
    event: 'The last child story closes and the github class reads the epic',
    guard: 'base state is Verify and the close hold was read',
    when: ({ closeHold }, _now, base) => {
      if (closeHold === undefined || base.kind !== 'needs-owner' || base.need !== 'verify') return null
      return closeHold === null ? { ...base, autoClose: true } : { ...base, detail: `held for ${ownerName()}: ${closeHold}` }
    },
  },
]
