// The owner, 2026-11-18: a step only the owner can do is a task, not a question; a class tag is a chip, not the headline.
import { describe, expect, it } from 'vitest'
import { decisionFor, finishDecision } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

function decide(detail: string, need = 'answer') {
  const p = { section: 'needs-you', need, label: detail, primary: 'answer', actions: [{ op: 'answer' }, { op: 'answer-with-text' }] } as unknown as Presentation
  const state = { kind: 'idle', facts: { kind: 'needs-owner', need, detail } } as unknown as RowState
  return decisionFor(state, p, { title: 'A story' })
}

describe('a leading class tag on the question', () => {
  it.each([
    ['mech-eng. Has a mechanical engineer reviewed the new L2L channel diameters?', 'mech-eng', 'Has a mechanical engineer reviewed the new L2L channel diameters?'],
    ['spend. Should the case 2 cyclic solves run on AWS?', 'spend', 'Should the case 2 cyclic solves run on AWS?'],
    ['HIGH: physics. Which plate count should the engine return?', 'physics', 'Which plate count should the engine return?'],
    ['production-merge. Does the owner promote a new digest to prod?', 'production-merge', 'Do you promote a new digest to prod?'],
    ["spec-approval. Should #594's Won't line allow one write?", 'spec-approval', "Should #594's Won't line allow one write?"],
  ])('%s becomes a tag chip and a clean headline', (raw, tag, question) => {
    const d = decide(raw)
    expect(d.tag).toBe(tag)
    expect(d.question).toBe(question)
  })

  it('strips a bare HIGH: prefix and capitalizes what is left', () => {
    const d = decide('HIGH: customer-visible CFD data, which review should happen?')
    expect(d.question).toBe('Customer-visible CFD data, which review should happen?')
    expect(d.tag).toBeUndefined()
  })

  it('leaves an untagged question alone', () => {
    const d = decide('Which key replaces the denylist line?')
    expect(d.question).toBe('Which key replaces the denylist line?')
    expect(d.tag).toBeUndefined()
  })
})

describe('an owner step is a task', () => {
  it.each([
    ['run `blacksmith auth login` on this Mac and finish the browser OAuth (the Blacksmith login is a credential only the owner holds)', 'Run `blacksmith auth login` on this Mac and finish the browser OAuth (the Blacksmith login is a credential only you hold)'],
    ["press the budget-grant button on this story's row in the picker (only the owner can grant a new budget)", "Press the budget-grant button on this story's row in the picker (only you can grant a new budget)"],
    ['Will the owner click the AWS confirmation email for the dev alerts topic by 2026-11-17?', 'Will you click the AWS confirmation email for the dev alerts topic by 2026-11-17?'],
    ['create the invite in the dev web app (steps above) and hand over the invite link.', 'Create the invite in the dev web app (steps above) and hand over the invite link.'],
  ])('%s', (raw, step) => {
    expect(decide(raw).task).toEqual({ step })
  })

  // reqts/answer-pass-reads-tag.md: `finishDecision` strips the class tag before it asks whether the step is the owner's, so a tagged question read as untagged.
  it('a question tagged physical-action is a task though its text names no physical step', () => {
    expect(decide('physical-action. Switch the lab power strip to the second outlet bank.').task).toEqual({ step: 'Switch the lab power strip to the second outlet bank.' })
  })

  it('negatives: a design question, a non-answer need', () => {
    expect(decide('Which key replaces the denylist line in the allow file?').task).toBeUndefined()
    expect(decide('Answer needed on "a story": the token that may start no workflow').task).toBeUndefined()
    expect(decide('run `x` on this Mac', 'merge').task).toBeUndefined()
  })

  it('negatives: a card that already has an ownerRun, a run, or structured questions', () => {
    const base = decide('run `x` on this Mac')
    expect(base.task).toBeDefined()
    const { task: _task, ...plain } = base
    const q = [{ question: 'q', header: 'h', multiSelect: false, options: [{ label: 'a', description: '' }, { label: 'b', description: '' }] }]
    expect(finishDecision({ ...plain, questions: q }, 'answer').task).toBeUndefined()
    expect(finishDecision({ ...plain, ownerRun: { commands: ['x'] } as unknown as NonNullable<typeof base.ownerRun> }, 'answer').task).toBeUndefined()
    expect(finishDecision({ ...plain, run: {} as unknown as NonNullable<typeof base.run> }, 'answer').task).toBeUndefined()
  })
})

describe('the Settle option', () => {
  const settleOf = (pr: boolean) => {
    const p = { section: 'needs-you', need: 'close', label: 'Done?', primary: 'settle', actions: [{ op: 'settle' }] } as unknown as Presentation
    const state = { kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'Is it done?' } } as unknown as RowState
    return decisionFor(state, p, { title: 'A story', ...(pr ? { pr: { headSha: 'abc1234', checks: 'success' } as never } : {}) }).options.find((o) => o.op === 'settle')
  }
  it('says what happens to the thread and to the PR', () => {
    expect(settleOf(true)).toMatchObject({ label: 'Settle thread', outcome: 'mark the thread settled; the PR stays open and is not merged' })
    expect(settleOf(false)?.outcome).toBe('mark the thread settled; the story and any PR stay as they are')
  })
})
