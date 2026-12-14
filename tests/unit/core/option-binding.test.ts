// docketship#3461: which picker verb a brief option presses, from its `op` or its label.
import { describe, expect, it } from 'vitest'
import { bindOption, ownerStepVerb, BINDABLE_VERBS_BY_KIND, bindableVerbsLine } from '../../../src/core/option-binding.js'

const offers = (...ops: string[]) => ops.map((op) => ({ op }))

describe('bindOption', () => {
  it('binds a prose label that names a verb word for word, when the row offers the verb', () => {
    expect(bindOption({ label: 'Mark reviewed' }, offers('mark-reviewed', 'discuss'))).toEqual({ kind: 'verb', op: 'mark-reviewed', note: 'Marked reviewed' })
    expect(bindOption({ label: 'close pr' }, offers('close-pr'))).toEqual({ kind: 'verb', op: 'close-pr', note: 'Closed the PR' })
  })
  it('leaves a prose label unbound when the row does not offer the verb or the label only mentions it', () => {
    expect(bindOption({ label: 'Mark reviewed' }, offers('discuss'))).toEqual({ kind: 'text' })
    expect(bindOption({ label: 'Ready, mark reviewed' }, offers('mark-reviewed'))).toEqual({ kind: 'text' })
    expect(bindOption({ label: 'Needs a fix' }, offers('mark-reviewed'))).toEqual({ kind: 'text' })
  })
  it('binds a verb label that carries the brief contract\'s (Recommended) suffix', () => {
    expect(bindOption({ label: 'Mark reviewed (Recommended)' }, offers('mark-reviewed'))).toEqual({ kind: 'verb', op: 'mark-reviewed', note: 'Marked reviewed' })
  })
  it('binds a structured op the row offers', () => {
    expect(bindOption({ label: 'Ready', op: 'mark-reviewed' }, offers('mark-reviewed'))).toEqual({ kind: 'verb', op: 'mark-reviewed', note: 'Marked reviewed' })
  })
  it('shows a structured op the row offers but its own check disables as disabled with that reason', () => {
    expect(bindOption({ label: 'Ship it', op: 'merge' }, [{ op: 'merge', disabled: 'CI is red at abc1234' }])).toEqual({ kind: 'verb', op: 'merge', note: 'Merged', disabled: 'CI is red at abc1234' })
  })
  it('sends text for a structured op the row does not offer, so the thread can act on it', () => {
    expect(bindOption({ label: 'Ship it', op: 'merge' }, offers('mark-reviewed'))).toEqual({ kind: 'text' })
  })
  // acme/app#1186: after the first press recorded the review, the row offered Merge and no Mark reviewed, so each later press sent
  // "Ready for Sam to mark reviewed" to a thread that cannot merge, and the card came back. Five replies, no merge.
  it('shows a mark-reviewed option as done, not text, on a row that offers Merge instead', () => {
    const done = { kind: 'verb', op: 'mark-reviewed', note: 'Marked reviewed', disabled: 'Already reviewed at this head; press Merge' }
    expect(bindOption({ label: 'Ready for Sam to mark reviewed (Recommended)', op: 'mark-reviewed' }, offers('merge', 'reply', 'settle'))).toEqual(done)
    expect(bindOption({ label: 'Ready' }, offers('merge', 'reply'))).toEqual(done)
  })
  it('sends text for op "reply" and for no op', () => {
    expect(bindOption({ label: 'Mark reviewed', op: 'reply' }, offers('mark-reviewed'))).toEqual({ kind: 'text' })
    expect(bindOption({ label: 'Anything' }, offers('mark-reviewed'))).toEqual({ kind: 'text' })
  })
})

describe('bindable verbs per row kind', () => {
  it('lists the verbs a PR card and an issue card can press', () => {
    expect(BINDABLE_VERBS_BY_KIND).toEqual({ pr: ['mark-reviewed', 'merge', 'close-pr'], issue: ['close', 'approve'] })
    expect(bindableVerbsLine()).toBe('on a PR card `mark-reviewed`, `merge` or `close-pr`; on an issue card `close` or `approve`')
  })
})

describe('owner-step labels bind to the row verb (a thread cannot press them)', () => {
  const cases: Array<[string, string]> = [
    ['Ready', 'mark-reviewed'], ['Mark reviewed', 'mark-reviewed'], ['Ready for review', 'mark-reviewed'], ['Approve', 'approve'], ['Approve it (Recommended)', 'approve'],
    ['Activate', 'activate'], ['Resume', 'resume'], ['Merge', 'merge'], ['Merge it', 'merge'],
  ]
  for (const [label, op] of cases) {
    it(`binds "${label}" to ${op} when the row offers it`, () => {
      expect(bindOption({ label }, offers(op))).toMatchObject({ kind: 'verb', op })
    })
    it(`sends "${label}" as text when the row does not offer ${op}`, () => {
      expect(bindOption({ label }, offers('discuss'))).toEqual({ kind: 'text' })
    })
  }
  it('never binds merge on a held row that offers only mark-reviewed', () => {
    expect(bindOption({ label: 'Merge' }, offers('mark-reviewed'))).toEqual({ kind: 'text' })
  })
  it('names the verb only for an exact owner-step phrase', () => {
    expect(ownerStepVerb('Ready')).toBe('mark-reviewed')
    expect(ownerStepVerb('Ready, but fix the typo first')).toBeNull()
  })
})

// docketship#208: eleven live looks-done cards offered "Close the story as done by the merged PR", which bound to no verb, so each press started a thread that removed a label and left the issue open.
describe('story Close and Approve phrases bind to the row verb', () => {
  const close = ['Close story', 'Close the story', 'Close story #5', 'Close the story #12', 'Close the story as done', 'Close the story as done by the merged PR', 'Close story as completed', 'Close issue', 'Close the issue', 'Close the issue #9', 'Close it', 'Close the story as done by the merged PR (Recommended)']
  it.each(close)('"%s" is close', (label) => {
    expect(ownerStepVerb(label)).toBe('close')
    expect(bindOption({ label }, offers('close', 'discuss'))).toMatchObject({ kind: 'verb', op: 'close' })
  })
  it.each(close)('"%s" is text on a row with no Close', (label) => {
    expect(bindOption({ label }, offers('discuss', 'reply'))).toEqual({ kind: 'text' })
  })
  it.each(['Close PR', 'Close the PR', 'close pr'])('"%s" is close-pr, never close', (label) => {
    expect(ownerStepVerb(label)).toBe('close-pr')
    expect(bindOption({ label }, offers('close', 'close-pr'))).toMatchObject({ kind: 'verb', op: 'close-pr' })
  })
  it.each(['Approve story #5', 'Approve the story', 'Approve story', 'Approve the issue #7', 'Approve issue'])('"%s" is approve', (label) => {
    expect(ownerStepVerb(label)).toBe('approve')
    expect(bindOption({ label }, offers('approve'))).toMatchObject({ kind: 'verb', op: 'approve' })
  })
  it.each([
    'Close after fixing the typo', 'Close the story once the PR merges', 'Close the story and file a follow-up', 'Close the story as done, but reopen #4',
    'Close the PR and the story', 'Approve story #5 after the spec changes', 'Approve the story if CI passes', 'Do not close the story', 'Close',
  ])('"%s" stays free text unless it is the bare verb label', (label) => {
    if (label === 'Close') {
      expect(bindOption({ label }, offers('close'))).toMatchObject({ kind: 'verb', op: 'close' })
      return
    }
    expect(ownerStepVerb(label)).toBeNull()
    expect(bindOption({ label }, offers('close', 'approve', 'close-pr'))).toEqual({ kind: 'text' })
  })
})
