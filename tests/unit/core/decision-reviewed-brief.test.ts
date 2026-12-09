// acme/app#1577: a held PR's brief asks the owner to Mark reviewed. Once the PR is reviewed at the brief's head, the hold is gone (facts `mergeable`),
// so the card must not offer the brief's question again. Live, 2026-11-18: the "Says done" card kept the brief's Mark reviewed pick after seven presses at 61d5978;
// the row no longer offered mark-reviewed, so each press sent the label to the thread as a reply, the thread ended "done" again, and the card came back.
import { describe, expect, it } from 'vitest'
import { decisionFor, type PrDecisionInput } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const HEAD = '61d597852a4b0c9410956e716aedb1f7f0867d65'
const parts = { what: 'Raises dev memory.', why: 'The PR touches infra/**, so the merge is held.', evidence: 'CI green.', recommendation: 'Mark reviewed (Recommended): 9 lines of config.', options: '- Mark reviewed (Recommended): records the review. - Needs a fix: name it.' }
const questions = [{ question: 'Does Sam approve merging?', header: 'Merge hold', multiSelect: false, options: [
  { label: 'Mark reviewed (Recommended)', description: 'records the review', op: 'mark-reviewed' as const },
  { label: 'Needs a fix', description: 'name it' },
] }]
const pr: PrDecisionInput = { headSha: HEAD, checks: 'success', files: ['infra/tests/bot-task-size.test.ts'], filesTruncated: false, holdPaths: ['infra/**'], createdAt: '2026-10-28T00:00:00Z', closes: [] }
const saysDone = { section: 'needs-you', need: 'review', label: 'Says done', primary: 'settle', actions: ['open', 'reply', 'settle', 'discuss', 'open-issue'].map((op) => ({ op })) } as unknown as Presentation
const ended = { kind: 'ended', ending: { kind: 'claims-done', source: 'prose' }, draining: false, unseen: true }

describe('decisionFor on a PR brief whose Mark reviewed already happened', () => {
  it('drops the brief and its questions once the PR is reviewed at the head (facts mergeable)', () => {
    const state = { kind: 'busy', work: ended, facts: { kind: 'mergeable' } } as unknown as RowState
    const d = decisionFor(state, saysDone, { brief: { head: HEAD, parts, questions }, pr })
    expect(d.brief).toBeUndefined()
    expect(d.questions).toBeUndefined()
    expect(d.options.map((o) => o.op)).toEqual(['reply', 'settle'])
  })

  it('keeps the brief while the PR still needs review at that head', () => {
    const state = { kind: 'busy', work: ended, facts: { kind: 'needs-review', holds: ['touches infra/**'] } } as unknown as RowState
    const d = decisionFor(state, saysDone, { brief: { head: HEAD, parts, questions }, pr })
    expect(d.brief).toEqual(parts)
    expect(d.questions).toEqual(questions)
  })

  it('keeps a mergeable PR brief that asks no review', () => {
    const state = { kind: 'busy', work: ended, facts: { kind: 'mergeable' } } as unknown as RowState
    const other = [{ ...questions[0]!, options: [{ label: 'Merge (Recommended)', description: 'lands it', op: 'merge' as const }] }]
    expect(decisionFor(state, saysDone, { brief: { head: HEAD, parts, questions: other }, pr }).brief).toEqual(parts)
  })
})
