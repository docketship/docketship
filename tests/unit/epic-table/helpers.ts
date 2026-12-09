// Shared builders for the epic-table tests: one facts builder per epic state, so a row starts from its own minimal input.
import type { EpicFactsInput, EpicStateName } from '../../../packages/core/src/index.ts'
import type { IssueFacts, IssueRef, RepoPolicy } from '../../../src/core/model.js'
import { issue as storyIssue, marker, now, policy } from '../story-table/helpers.ts'

export { marker, now, policy }

export const claimed = { idle: true, settledDone: true, launchedLater: false, hold: null } as const

export const epicIssue = (over: Partial<IssueFacts> = {}): IssueFacts => storyIssue({ kind: 'epic', key: 'epic:o/r#1', ...over })

export const ref = (n: number, state: IssueRef['state']): IssueRef => ({ ref: `o/r#${n}`, state })

export const NO_PROGRESS = { childClosedAt: [], prMergedAt: [] } as const

export const facts = (over: Partial<IssueFacts> = {}, p: RepoPolicy = policy(), extra: Partial<Omit<EpicFactsInput, 'issue' | 'policy'>> = {}): EpicFactsInput => ({
  issue: epicIssue(over), policy: p, progress: NO_PROGRESS, ...extra,
})

/** Minimal facts that read as `state`. */
export function at(state: EpicStateName): EpicFactsInput {
  switch (state) {
    case 'Ready': return facts()
    case 'ClosedDone': return facts({ state: 'closed' })
    case 'ClosedDropped': return facts({ state: 'closed', stateReason: 'NOT_PLANNED' })
    case 'ClosedItems': return facts({ state: 'closed', reviewItems: [{ text: 'check it', referencePath: null }] })
    case 'Answer': return facts({ marker: marker({ status: 'needs-input', rawStatus: 'needs-input', reason: 'which way?' }) })
    case 'Proposed': return facts({ labels: ['proposed'] })
    case 'Verify': return facts({ children: [ref(2, 'closed')] })
    case 'DoneClaimed': return facts({}, policy(), { doneClaim: claimed })
    case 'Blocked': return facts({ blockedBy: [ref(2, 'open')] })
    case 'Deferred': return facts({ marker: marker({ status: 'deferred', rawStatus: 'deferred', until: '2026-11-10' }) })
    case 'HeldOnHold': return facts({ labels: ['on-hold'] })
    case 'HeldMarker': return facts({ marker: marker({ status: 'blocked', rawStatus: 'blocked', reason: 'waiting' }) })
    case 'HeldData': return facts({ dataFindings: [{ code: 'no-epic', text: 'no epic' }] })
  }
}

/** For each row id, minimal facts that match that row and no earlier row. */
export const ROW_INPUT: Record<string, EpicFactsInput> = {
  'closed-items': at('ClosedItems'),
  'closed-dropped': at('ClosedDropped'),
  'closed-done': at('ClosedDone'),
  'deferred': at('Deferred'),
  'held-on-hold': at('HeldOnHold'),
  'held-data': at('HeldData'),
  'blocked-marker-held': at('HeldMarker'),
  'blocked-marker-blocked': facts({ markerRefs: [ref(2, 'open')], marker: marker({ status: 'blocked', rawStatus: 'blocked', reason: 'waiting', refs: ['o/r#2'] }) }),
  'blocked-by': at('Blocked'),
  'answer': at('Answer'),
  'proposed': at('Proposed'),
  'verify': at('Verify'),
  'ready': at('Ready'),
  'done-claimed': at('DoneClaimed'),
  'verify-close': { ...at('Verify'), closeHold: null },
}
