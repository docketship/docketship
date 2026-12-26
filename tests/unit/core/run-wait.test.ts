// An after-merge Run step holds its card until the PR it names merges, then shows it as a hands-on card.
import { describe, expect, it } from 'vitest'
import { afterMergePr } from '../../../src/core/run-wait.js'
import { decisionFor } from '../../../src/core/decision.js'
import { present } from '../../../src/core/present.js'
import { needsVerdict } from '../../../src/core/needs-matrix.js'
import type { Brief } from '../../../src/core/brief.js'
import type { PresentAnnotations, RepoPolicy, RowState } from '../../../src/core/model.js'
import { parseRunComment } from '../../../src/core/run-step.js'

describe('afterMergePr', () => {
  it.each([
    ['after #3651 merges', 3651],
    ['After #3651 merges into develop', 3651],
    ['after PR #3651 merges', 3651],
    ['after the merge of #3651', 3651],
    ['AFTER THE MERGE OF #12', 12],
  ])('reads %s', (text, n) => expect(afterMergePr(text)).toBe(n))
  it.each([['now'], [null], ['after the deploy'], ['']])('returns null for %s', (text) => expect(afterMergePr(text)).toBeNull())
})

const brief = (when: string): Brief => ({
  head: null,
  parts: { what: 'Count rows.', why: 'Only Dana Okafor has production access.', evidence: 'none', recommendation: 'Run it after the merge.', options: 'Run it' },
  ownerRun: { commands: ['select count(*) from events'], where: 'the production database', when, changes: 'read-only', pasteBack: 'the count' },
})
const QUESTION = 'Run this after the merge, or drop your item now?'
const state: RowState = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: QUESTION } } as unknown as RowState
const annotations = { snoozed: null } as unknown as PresentAnnotations
const policy = {} as unknown as RepoPolicy
const make = (when: string, prs: { open?: number[]; merged?: number[]; closed?: number[] }) =>
  present(state, annotations, policy, { kind: 'story', number: 5, decision: { brief: brief(when), title: 'Count', afterMerge: { open: prs.open ?? [], merged: prs.merged ?? [], closed: prs.closed ?? [] } } } as never)

describe('a brief Run step that waits on a PR', () => {
  it('holds the card in waiting while the PR is open', () => {
    const p = make('after #77 merges', { open: [77] })
    expect(p.section).toBe('waiting')
    expect(p.label).toBe('Waits on #77 merging, then a step for you')
    expect(p.decision).toBeUndefined()
    expect(p.need).toBeUndefined()
  })

  it('shows a hands-on card with the merged headline once the PR merged', () => {
    const p = make('after #77 merges', { merged: [77] })
    expect(p.section).toBe('needs-you')
    expect(p.decision?.question).toBe('#77 merged. Run this step now?')
    expect(p.decision?.ownerRun?.gate).toEqual({ open: true, text: 'After #77 merged: open' })
    expect(needsVerdict({ key: 'story:o/r#5', kind: 'story', repo: 'o/r', presentation: p, state } as never, {}).bucket).toBe('hands-on')
  })

  it('keeps the card with a closed gate when the PR closed without merging', () => {
    const p = make('after #77 merges', { closed: [77] })
    expect(p.section).toBe('needs-you')
    expect(p.decision?.ownerRun?.gate).toEqual({ open: false, text: '#77 closed without merging; this step cannot run' })
  })

  it('leaves a `now` step as it is today', () => {
    const p = make('now', { open: [77] })
    expect(p.section).toBe('needs-you')
    expect(p.decision?.ownerRun?.gate).toBeUndefined()
  })

  it('leaves a PR that no list names as it is today', () => {
    const p = make('after #77 merges', { open: [12] })
    expect(p.section).toBe('needs-you')
    expect(p.decision?.ownerRun?.gate).toBeUndefined()
  })

  it('holds the card even when the decision carries other questions', () => {
    const p = make('after #77 merges', { open: [77] })
    expect(p.decision).toBeUndefined()
  })
})

describe('a Run marker that waits on a PR', () => {
  const read = (prState: 'open' | 'merged' | 'closed' | null) => ({
    step: parseRunComment('<!-- docketship:run {"when":{"kind":"after-merge","pr":77,"base":"develop"},"where":{"machine":"build-box","repo":"o/r"},"command":"make x","changes":"the stack"} -->')!,
    prState,
  })
  const withRun = (prState: 'open' | 'merged' | 'closed' | null) => present(state, annotations, policy, { kind: 'story', number: 5, decision: { run: read(prState), title: 'Count' } } as never)

  it('holds on an open PR', () => {
    const p = withRun('open')
    expect(p.section).toBe('waiting')
    expect(p.label).toBe('Waits on #77 merging, then a step for you')
  })
  it('does not hold the PR row that asks for the merge', () => {
    const p = present(state, annotations, policy, { kind: 'pr', number: 5, decision: { run: read('open'), title: 'Count' } } as never)
    expect(p.section).toBe('needs-you')
  })
  it('stays on needs-you once the PR merged', () => expect(withRun('merged').section).toBe('needs-you'))
  it('stays on needs-you with no PR state', () => expect(withRun(null).section).toBe('needs-you'))
})

describe('decisionFor with the PR lists', () => {
  it('does not change a card that has no Run step', () => {
    const d = decisionFor(state, { section: 'needs-you', label: QUESTION, actions: [{ op: 'answer' }] } as never, { afterMerge: { open: [77], merged: [], closed: [] } } as never)
    expect(d.question).toBe(QUESTION)
  })
})

// Live, 2026-12-24: two stories asked the owner to decide something while their after-merge step waited on an open PR, and the hold hid the question with the step.
describe('a question for the owner beside a step that waits on a PR', () => {
  const ASK = 'Should Dana and Lee hold maintain instead of admin on this repository?'
  const run = { step: parseRunComment('<!-- docketship:run {"when":{"kind":"after-merge","pr":77,"base":"develop"},"where":{"machine":"build-box","repo":"o/r"},"command":"make x","changes":"the stack"} -->')!, prState: 'open' as const }
  const afterMerge = { open: [77], merged: [], closed: [] }
  const parked = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: ASK } } as unknown as RowState
  const show = (s: RowState, decision: object) => present(s, annotations, policy, { kind: 'story', number: 5, decision: { title: 'Count', ...decision } } as never)

  it.each([
    ['a Run marker', { run }],
    ['a brief Run step', { brief: brief('after #77 merges'), afterMerge }],
  ])('stays in needs-you and leaves out the step that cannot run yet: %s', (_name, decision) => {
    const p = show(parked, decision)
    expect(p.section).toBe('needs-you')
    expect(p.decision?.question).toBe(ASK)
    expect(p.decision?.run).toBeUndefined()
    expect(p.decision?.ownerRun).toBeUndefined()
    expect(needsVerdict({ key: 'story:o/r#5', kind: 'story', repo: 'o/r', presentation: p, state: parked } as never, {}).bucket).not.toBe('hands-on')
  })

  it('stays when the thread ended on the parked question', () => {
    const ended = { kind: 'busy', work: { kind: 'ended', thread: { threadId: 't1' }, ending: { kind: 'question', text: ASK, parked: true }, draining: false }, facts: { kind: 'needs-owner', need: 'answer', detail: ASK } } as unknown as RowState
    const p = show(ended, { run })
    expect(p.section).toBe('needs-you')
    expect(p.decision?.question).toBe(ASK)
  })
})
