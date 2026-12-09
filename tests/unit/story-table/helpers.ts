// Shared builders for the story-table tests: one facts builder per story state, so a transition row can start from its `from` state.
import type { StoryFactsInput, StoryStateName } from '../../../packages/core/src/index.ts'
import { DEFAULT_REPO_POLICY, UNDELIVERED_WAKE_REASON, type IssueFacts, type Marker, type RepoPolicy } from '../../../src/core/model.js'

export const now = new Date(2026, 10, 5, 12, 0, 0)

export const issue = (over: Partial<IssueFacts> = {}): IssueFacts => ({
  key: 'story:o/r#1', repo: 'o/r', number: 1, kind: 'story', title: 't', url: 'https://github.com/o/r/issues/1',
  state: 'open', stateReason: null, createdAt: '2026-11-03T12:00:00.000Z', updatedAt: '2026-11-04T12:00:00.000Z', closedAt: null, labels: [], marker: null,
  blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [],
  epic: null, dataFindings: [], closingPrs: [], ...over,
})

export const marker = (over: Partial<Marker> = {}): Marker => ({ status: 'ready', rawStatus: 'ready', reason: null, until: null, confirmedAt: null, ...over })
export const policy = (over: Partial<RepoPolicy> = {}): RepoPolicy => ({ ...DEFAULT_REPO_POLICY, ...over })
const pr = { repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }
export const claimed = { idle: true, settledDone: true, launchedLater: false, hold: null } as const

export const facts = (over: Partial<IssueFacts> = {}, p: RepoPolicy = policy(), doneClaim?: StoryFactsInput['doneClaim']): StoryFactsInput =>
  doneClaim === undefined ? { issue: issue(over), policy: p } : { issue: issue(over), policy: p, doneClaim }

/** Minimal facts that read as `state`. */
export function at(state: StoryStateName): StoryFactsInput {
  switch (state) {
    case 'Ready': return facts()
    case 'InReview': return facts({ closingPrs: [pr] })
    case 'ClosedDone': return facts({ state: 'closed' })
    case 'ClosedDropped': return facts({ state: 'closed', stateReason: 'NOT_PLANNED' })
    case 'ClosedItems': return facts({ state: 'closed', reviewItems: [{ text: 'check it', referencePath: null }] })
    case 'Define': return facts({ hasDoneWhen: false })
    case 'Repro': return facts({ labels: ['defect'], reproPosted: false })
    case 'Review': return facts({ labels: ['needs-review'] })
    case 'Answer': return facts({ parked: ['which way?'] })
    case 'Approve': return facts({ labels: ['risk/security'] })
    case 'Stopped': return facts({ marker: marker({ status: 'active', rawStatus: 'active' }) })
    case 'DoneClaimed': return facts({}, policy(), claimed)
    case 'Blocked': return facts({ blockedBy: [{ ref: 'o/r#2', state: 'open' }] })
    case 'Deferred': return facts({ marker: marker({ status: 'deferred', rawStatus: 'deferred', until: '2026-11-10' }) })
    case 'HeldOnHold': return facts({ labels: ['on-hold'] })
    case 'HeldMarker': return facts({ marker: marker({ status: 'blocked', rawStatus: 'blocked', reason: 'waiting' }) })
    case 'HeldData': return facts({ dataFindings: [{ code: 'no-epic', text: 'no epic' }] })
    case 'HeldUntrusted': return facts({ author: { login: 'mallory', isBot: false, association: 'NONE' } })
    case 'HeldExternal': return facts({ labels: ['ext'] }, policy({ holds: [{ labels: ['ext'], unless: null, waitingOn: 'outside review' }] }))
  }
}

/** For each row id, minimal facts that match that row and no earlier row. */
export const ROW_INPUT: Record<string, StoryFactsInput> = {
  'closed-items': at('ClosedItems'),
  'closed-dropped': at('ClosedDropped'),
  'closed-done': at('ClosedDone'),
  'deferred': at('Deferred'),
  'held-untrusted-author': at('HeldUntrusted'),
  'held-external': at('HeldExternal'),
  'held-on-hold': at('HeldOnHold'),
  'held-data': at('HeldData'),
  'blocked-marker-held': at('HeldMarker'),
  'blocked-marker-blocked': facts({ markerRefs: [{ ref: 'o/r#2', state: 'open' }], marker: marker({ status: 'blocked', rawStatus: 'blocked', reason: 'waiting', refs: ['o/r#2'] }) }),
  'blocked-by': at('Blocked'),
  'decision-over-review': facts({ labels: ['needs-decision'], closingPrs: [pr] }),
  'in-review': at('InReview'),
  'owner-inputs': facts({ ownerInputs: [{ text: 'STRIPE_KEY: the live Stripe secret', answered: false }] }),
  'approve': at('Approve'),
  'answer': at('Answer'),
  'review': at('Review'),
  'repro': at('Repro'),
  'define': at('Define'),
  'stopped': at('Stopped'),
  'ready': at('Ready'),
  'claimed-in-review': facts({ marker: marker({ reason: UNDELIVERED_WAKE_REASON }), closingPrs: [pr] }, policy(), claimed),
  'done-claimed': at('DoneClaimed'),
}
