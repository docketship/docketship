// A story's transitions as data: every move from one story state to another, with the event that causes it and the actor that makes it.
// Pure data. No logic reads STORY_ROWS from here; later stories (state name, cause, metrics, page) read this table.
import type { StoryStateName } from './story-rows.ts'

/** Who makes the move: `owner` presses a picker row action, `person` acts on the story's GitHub issue, `thread` is a story thread writing a marker, comment or ending, `hub` is a timer, sweep, auto-merge or label sync, `event` is a GitHub event on another object (a PR, a blocker). */
export type StoryTransitionActor = 'owner' | 'person' | 'thread' | 'hub' | 'event'

export interface StoryTransition {
  from: StoryStateName;
  to: StoryStateName;
  /** The label for the move, as the diagram draws it after the actor. */
  event: string;
  actor: StoryTransitionActor;
}

export const STORY_TRANSITIONS: readonly StoryTransition[] = [
  { from: 'Ready', to: 'InReview', actor: 'event', event: 'closing PR opens' },
  { from: 'InReview', to: 'Ready', actor: 'event', event: 'PR closes unmerged' },
  { from: 'InReview', to: 'ClosedDone', actor: 'owner', event: 'merge, merge-now' },
  { from: 'InReview', to: 'ClosedDone', actor: 'hub', event: 'auto-merge (policy)' },
  { from: 'InReview', to: 'ClosedItems', actor: 'owner', event: 'merge, owner items remain' },
  { from: 'Ready', to: 'ClosedDone', actor: 'owner', event: 'close' },
  { from: 'Ready', to: 'ClosedDone', actor: 'person', event: 'issue closed as completed' },
  { from: 'Ready', to: 'ClosedDropped', actor: 'owner', event: 'close as dropped' },
  { from: 'Ready', to: 'ClosedDropped', actor: 'person', event: 'closed not planned or duplicate' },
  { from: 'Ready', to: 'ClosedDropped', actor: 'thread', event: 'dropped marker' },
  { from: 'ClosedDone', to: 'Stopped', actor: 'owner', event: 'reopen' },
  { from: 'ClosedDropped', to: 'Stopped', actor: 'owner', event: 'reopen' },
  { from: 'ClosedItems', to: 'Stopped', actor: 'owner', event: 'reopen' },
  { from: 'ClosedItems', to: 'ClosedDone', actor: 'owner', event: 'accept-item, file-follow-up' },
  { from: 'Ready', to: 'Define', actor: 'person', event: 'Done when removed or lint line' },
  { from: 'Define', to: 'Ready', actor: 'owner', event: 'define (thread writes Done when)' },
  { from: 'Ready', to: 'Repro', actor: 'person', event: 'defect label, no Repro comment' },
  { from: 'Repro', to: 'Ready', actor: 'owner', event: 'repro (thread posts Repro)' },
  { from: 'Ready', to: 'Review', actor: 'thread', event: 'needs-review marker' },
  { from: 'Ready', to: 'Review', actor: 'person', event: 'needs-review label' },
  { from: 'Review', to: 'Ready', actor: 'owner', event: 'review (thread clears it)' },
  { from: 'Ready', to: 'Answer', actor: 'thread', event: 'needs-input marker or Parked bullet' },
  { from: 'Ready', to: 'Answer', actor: 'hub', event: 'fix retries exhausted, budget park' },
  { from: 'Answer', to: 'Ready', actor: 'owner', event: 'answer, answer-with-text (thread rewrites marker)' },
  { from: 'Answer', to: 'Ready', actor: 'hub', event: 'label sync drops needs-decision' },
  { from: 'Ready', to: 'Approve', actor: 'event', event: 'storyDefault proposed or approval label' },
  { from: 'Approve', to: 'Ready', actor: 'owner', event: 'approve (adds approved label)' },
  { from: 'Approve', to: 'Ready', actor: 'person', event: 'approved label added' },
  { from: 'Ready', to: 'Stopped', actor: 'thread', event: 'active marker, ended with no PR' },
  { from: 'Stopped', to: 'Ready', actor: 'thread', event: 'marker set to ready' },
  { from: 'Stopped', to: 'DoneClaimed', actor: 'thread', event: 'last thread settled saying done' },
  { from: 'Ready', to: 'DoneClaimed', actor: 'thread', event: 'last thread settled saying done' },
  { from: 'DoneClaimed', to: 'ClosedDone', actor: 'owner', event: 'close' },
  { from: 'Ready', to: 'Blocked', actor: 'person', event: 'open blocked_by edge' },
  { from: 'Ready', to: 'Blocked', actor: 'thread', event: 'blocked marker with open ref' },
  { from: 'Blocked', to: 'Ready', actor: 'event', event: 'blockers close or edge removed' },
  { from: 'Blocked', to: 'Ready', actor: 'owner', event: 'unblock' },
  { from: 'Ready', to: 'Deferred', actor: 'thread', event: 'deferred marker with until' },
  { from: 'Deferred', to: 'Ready', actor: 'hub', event: 'local midnight after until' },
  { from: 'Deferred', to: 'Stopped', actor: 'owner', event: 'undefer' },
  { from: 'Ready', to: 'HeldOnHold', actor: 'person', event: 'on-hold label added' },
  { from: 'HeldOnHold', to: 'Ready', actor: 'owner', event: 'release (removes label)' },
  { from: 'Ready', to: 'HeldMarker', actor: 'thread', event: 'blocked marker, no refs' },
  { from: 'HeldMarker', to: 'Stopped', actor: 'owner', event: 'release' },
  { from: 'Ready', to: 'HeldData', actor: 'hub', event: 'data finding (cycle, no epic, ...)' },
  { from: 'HeldData', to: 'Ready', actor: 'owner', event: 'fix (thread clears the finding)' },
  { from: 'Ready', to: 'HeldExternal', actor: 'person', event: 'policy hold label added' },
  { from: 'HeldExternal', to: 'Ready', actor: 'person', event: 'outside reviewer changes label' },
  { from: 'Ready', to: 'HeldUntrusted', actor: 'person', event: 'untrusted author files issue' },
  { from: 'HeldUntrusted', to: 'Ready', actor: 'person', event: 'trusted login adds approved' },
]
