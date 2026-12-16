// docketship#209: the model read (TypeSafe's pick, Haiku's reason, the After this candidates) is built from the card's FINAL choices:
// the structured questions the card renders, plus the buttons `withDoneOption` adds. After this names only the option the card recommends.
import { describe, expect, it } from 'vitest'
import { decisionFor, DONE_LABEL, prDecisionInput } from '../../../src/core/decision.js'
import type { Presentation, PrSnapshot, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[], need?: string): Presentation => ({ section: 'needs-you', label, ...(need === undefined ? {} : { need }), actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const DRAFT = { storyTitle: 'Approve the spec', storyOutcome: 'The owner approves the story before any thread starts on it.' }

const asking = (question: string, questions: unknown): RowState =>
  ({ kind: 'busy', work: { kind: 'asking', thread: { threadId: 't' }, question, questions }, facts: { kind: 'in-review', prs: [] } }) as unknown as RowState

const APPROVE = [{ question: 'Approve story #5?', header: 'Approve', multiSelect: false, options: [{ label: 'Approve story #5', description: 'the story gets the approved label.' }, { label: 'Not yet', description: 'leave the story as it is.' }] }]

describe('the model read of a card with structured questions', () => {
  it('offers the question choices to the pick, not the generic Reply and Settle buttons', () => {
    const d = decisionFor(asking('Approve story #5?', APPROVE), pres('Asking: Approve story #5?', ['open', 'reply', 'settle']), { title: 'Story five', draft: DRAFT })
    expect(d.options.map((o) => o.op)).toEqual(['reply', 'settle'])
    expect(d.recommendationRead?.options.map((o) => o.label)).toEqual(['Approve story #5', 'Not yet'])
    expect(d.recommendationRead?.options.map((o) => o.outcome)).toEqual(['the story gets the approved label', 'leave the story as it is'])
  })

  it('keys each choice by its own op so a pick finds exactly one', () => {
    const d = decisionFor(asking('Approve story #5?', APPROVE), pres('Asking: Approve story #5?', ['open', 'reply', 'settle']), { title: 'Story five', draft: DRAFT })
    const ops = d.recommendationRead!.options.map((o) => o.op)
    expect(new Set(ops).size).toBe(2)
    expect(ops).not.toContain('reply')
    expect(ops).not.toContain('settle')
  })

  it('leaves the options as the buttons when the questions hold two questions, with no pick read to draft', () => {
    const two = [...APPROVE, { question: 'Who reviews?', header: 'Who', multiSelect: false, options: [{ label: 'Alex Rivera', description: 'a' }, { label: 'Sam Chen', description: 'b' }] }]
    const d = decisionFor(asking('Approve story #5?', two), pres('Asking: Approve story #5?', ['open', 'reply', 'settle']), { title: 'Story five', draft: DRAFT })
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('offers no pick read when a multiSelect question holds the choices', () => {
    const multi = [{ ...APPROVE[0]!, multiSelect: true }]
    const d = decisionFor(asking('Approve story #5?', multi), pres('Asking: Approve story #5?', ['open', 'reply', 'settle']), { title: 'Story five', draft: DRAFT })
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })
})

describe('After this on a card whose recommended choice is known', () => {
  const MARKED = [{ question: 'How should #1602 merge?', header: 'Merge', multiSelect: false, options: [{ label: 'Merge now (Recommended)', description: 'Claude merges the PR.' }, { label: 'Hold', description: 'leave it open.' }] }]

  it('lists only the (Recommended) choice as the After this candidate, and draws no pick from the model', () => {
    const d = decisionFor(asking('How should #1602 merge?', MARKED), pres('Asking: How should #1602 merge?', ['open', 'reply', 'settle']), { title: 'Story', draft: DRAFT })
    expect(d.recommendationRead?.insight?.after).toEqual(['After Merge now: Claude merges the PR.'])
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('lists only the choice a written recommendation leads with', () => {
    const questions = [{ question: 'Is it done?', header: 'Done', multiSelect: false, options: [{ label: 'Leave the story open', description: 'the thread keeps the story open.' }, { label: 'Close it', description: 'the story closes.' }] }]
    const ask = 'Is the story done?\nClaude recommends: Leave the story open. The second Done-when line has no test yet.'
    const d = decisionFor(asking(ask, questions), pres('Asking: Is the story done?', ['open', 'reply', 'settle']), { title: 'Story', draft: DRAFT })
    expect(d.recommendation).toMatch(/^The second Done-when|^Leave the story open/)
    expect(d.recommendationRead?.insight?.after).toEqual(['After Leave the story open: the thread keeps the story open.'])
  })

  it('does not offer Close PR or Start review as After this when the card recommends Merge', () => {
    const ok = (name: string) => ({ name, conclusion: 'SUCCESS', state: null })
    const snap = { number: 3787, headSha: 'bce6faa01dea383c55747557e4953d2451446814', checks: 'success', files: ['a.ts'], filesTruncated: false, createdAt: '2026-12-13T10:00:00Z', closes: ['story:acme/widgets#9'], body: 'Widens the channels to 6 mm.', baseRef: 'develop', headRef: 'story/x', checkContexts: [ok('test')], fileStats: [{ path: 'a.ts', additions: 3, deletions: 1 }] } as unknown as PrSnapshot
    const state = { kind: 'idle', facts: { kind: 'needs-review', holds: ['needs-review label'] }, t3: 'ok' } as unknown as RowState
    const d = decisionFor(state, pres('Review', ['merge', 'review', 'close-pr'], 'review'), { brief: null, pr: prDecisionInput(snap, ['infra/**']) })
    expect(d.pick).toBe('merge')
    const after = d.recommendationRead!.insight!.after
    expect(after).toHaveLength(2)
    expect(after[0]).toBe('The PR merges and closes #9.')
    expect(after[1]).toMatch(/^After Merge: /)
  })
})

describe('After this on a parked card whose pick is the hidden Answer button (docketship#235)', () => {
  const idle = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail }, t3: 'ok' }) as unknown as RowState
  const presentation = pres('answer', ['answer', 'answer-with-text', 'open', 'settle'], 'answer')
  const ASK = 'Is the story done? Options: (a) Leave the story open; (b) Close the story as done by the merged PR.'

  it('writes no After sentence for the marked choice, and never the Answer in T3 button, when the thread recommended one', () => {
    const d = decisionFor(idle(`${ASK} Claude recommends (b): the merged PR passes every Done-when line.`), presentation, { title: 'Story', draft: DRAFT })
    const after = d.recommendationRead?.insight?.after ?? []
    expect(after.join(' ')).not.toMatch(/Answer in T3/)
    // docketship#278: the question's inline options carry no description, so no After sentence ends in "After Close the story as done by the merged PR: ."
    expect(after).toEqual([])
  })

  it('writes no After sentence for choices with no description, and never the Answer in T3 button, when the thread recommended none', () => {
    const d = decisionFor(idle(ASK), presentation, { title: 'Story', draft: DRAFT })
    const after = d.recommendationRead?.insight?.after ?? []
    expect(after.join(' ')).not.toMatch(/Answer in T3/)
    expect(after).toEqual([])
  })
})

describe('the model read of a card withDoneOption changes', () => {
  const taskState = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'run `blacksmith auth login` on this Mac and finish the browser OAuth (the Blacksmith login is a credential only the owner holds)' } } as unknown as RowState
  const taskPres = pres('answer', ['answer', 'answer-with-text'], 'answer')

  it('gives a task card no pick read, so no Reply recommendation draws above a hidden RecBox', () => {
    const d = decisionFor(taskState, taskPres, { title: 'A story', draft: DRAFT })
    expect(d.task).toBeDefined()
    expect(d.options.some((o) => o.label === DONE_LABEL)).toBe(true)
    expect(d.recommendationRead?.options ?? []).toEqual([])
  })

  it('names the Done button to the pick of a secret-step card that is no task', () => {
    const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'Can you paste a Fly access token into this thread?' } } as unknown as RowState
    const d = decisionFor(state, pres('answer', ['answer', 'answer-with-text'], 'answer'), { title: 'A story', draft: DRAFT })
    expect(d.options.some((o) => o.label === DONE_LABEL)).toBe(true)
    expect(d.task).toBeUndefined()
    // docketship#222: the bare Answer in T3 is the card's blank text box, so the read offers every button but that one.
    expect(d.recommendationRead?.options.map((o) => o.label)).toEqual(d.options.filter((o) => o.label !== 'Answer in T3').map((o) => o.label))
    expect(d.recommendationRead?.options.map((o) => o.label)).toContain(DONE_LABEL)
  })
})
