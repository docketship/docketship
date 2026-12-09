// storyState: a story's disposition from the ordered rows. Pure: no I/O, no clock read; `now` is an argument.
import type { Disposition } from '../../../src/core/model.ts'
import { STORY_ROWS, type StoryFactsInput, type StoryRow, type StoryStateName } from './story-rows.ts'

export interface StoryEvaluation {
  /** The row that decided: the override row when it fired, else the first matching base row. */
  row: StoryRow;
  disposition: Disposition;
}

/** Walks the base rows in order and keeps the first match, then runs the override row on that result. Throws for an epic. */
export function evaluateStory(facts: StoryFactsInput, now: Date): StoryEvaluation {
  if (facts.issue.kind === 'epic') throw new Error('storyState decides stories only; an epic has its own machine')
  let decided: StoryEvaluation | undefined
  for (const row of STORY_ROWS) {
    if (row.phase !== 'base') continue
    const hit = row.when(facts, now)
    if (hit !== null) {
      decided = { row, disposition: hit }
      break
    }
  }
  if (decided === undefined) throw new Error('no story row matched; the last base row always matches')
  for (const row of STORY_ROWS) {
    if (row.phase !== 'override') continue
    const hit = row.when(facts, now, decided.disposition)
    if (hit !== null) decided = { row, disposition: hit }
  }
  return decided
}

/** Equals `storyFacts(...).disposition` of tests/helpers/story-oracle.ts when `doneClaim` is absent. */
export const storyState = (facts: StoryFactsInput, now: Date): Disposition => evaluateStory(facts, now).disposition

/** The state name for a story disposition. The epic-only needs `activate` and `verify` have no story state. */
export function storyStateName(d: Disposition): StoryStateName {
  switch (d.kind) {
    case 'closed': return d.reviewItems.length > 0 ? 'ClosedItems' : d.how === 'dropped' ? 'ClosedDropped' : 'ClosedDone'
    case 'deferred': return 'Deferred'
    case 'held': return d.why.code === 'on-hold-label' ? 'HeldOnHold' : d.why.code === 'marker' ? 'HeldMarker' : d.why.code === 'data' ? 'HeldData' : d.why.code === 'untrusted-author' ? 'HeldUntrusted' : 'HeldExternal'
    case 'blocked': return 'Blocked'
    case 'in-review': return 'InReview'
    case 'ready': return 'Ready'
    case 'needs-owner':
      switch (d.need) {
        case 'approve': return 'Approve'
        case 'answer': return 'Answer'
        case 'review': return 'Review'
        case 'repro': return 'Repro'
        case 'define': return 'Define'
        case 'stopped': return 'Stopped'
        case 'done-claimed': return 'DoneClaimed'
        // docketship#4089: a failed verify gate asks the owner to look at the thread's work, as a review does; derive.ts sets it after the table decides.
        case 'verify-failed': return 'Review'
        case 'activate':
        case 'verify':
          throw new Error(`need ${d.need} is epic-only and has no story state`)
        // docketship#4075: a lesson row's need; `presentLesson` states it, and no story carries it.
        case 'promote':
          throw new Error(`need ${d.need} is lesson-only and has no story state`)
      }
  }
}
