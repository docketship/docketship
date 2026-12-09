// reqts/no-invented-pick.md: the hub never invents a pick for an answer card. A thread writes the recommendation.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const idleOwner = (need: string, detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need, detail } }) as unknown as RowState
const ASK = 'Has a mechanical engineer reviewed the new L2L channel diameters?'

describe('an idle story answer card the thread gave no recommendation', () => {
  it('carries no recommendation and no pick', () => {
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer', 'close']), { title: 'L2L channels' })
    expect(d.question).toBe(ASK)
    expect(d.recommendation).toBeUndefined()
    expect(d.pick).toBeUndefined()
  })

  it('leaves a current brief with an empty Recommendation empty, and keeps its pick off', () => {
    const brief = { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: '', options: 'o' } }
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer']), { brief })
    expect(d.brief?.recommendation).toBe('')
    expect(d.recommendation).toBeUndefined()
    expect(d.pick).toBeUndefined()
  })
})

describe('an answer card keeps a recommendation a thread or a fact wrote', () => {
  it('keeps a recommendation stated in the question, with its pick', () => {
    const ask = `${ASK} Claude recommends waiting for the review, because the channels are cut on Friday.`
    const d = decisionFor(idleOwner('answer', ask), pres(ask, ['answer']), { title: 'L2L channels' })
    expect(d.recommendation).toBe('Claude recommends waiting for the review, because the channels are cut on Friday.')
    expect(d.pick).toBe('answer')
  })

  it('keeps a brief Recommendation the thread wrote', () => {
    const brief = { head: null, parts: { what: 'w', why: 'y', evidence: 'e', recommendation: 'Wait. The review is Friday.', options: 'o' } }
    const d = decisionFor(idleOwner('answer', ASK), pres(ASK, ['answer']), { brief })
    expect(d.brief?.recommendation).toBe('Wait. The review is Friday.')
    expect(d.pick).toBe('answer')
  })

  it('keeps the stand-in card: no question was written, so the hub says Claude decides', () => {
    const d = decisionFor(idleOwner('answer', 'needs-decision label'), pres('Open question', ['answer']), { title: 'Stale epic counts' })
    expect(d.pick).toBe('answer')
    expect(d.recommendation).toMatch(/^Answer in T3\. /)
  })

  it('keeps the bare approval card', () => {
    const d = decisionFor(idleOwner('answer', 'approve?'), pres('approve?', ['answer', 'approve']), { title: 'Backtest' })
    expect(d.pick).toBe('approve')
    expect(d.recommendation).toMatch(/^Approve\. /)
  })
})

describe('a card that is not an idle story answer ask has no stand-in either (reqts/no-invented-pick.md)', () => {
  it('define has no card default', () => {
    const d = decisionFor(idleOwner('define', 'no ## Done when section'), pres('Define', ['start-new', 'open-issue']))
    expect(d.recommendation).toBeUndefined()
    expect(d.pick).toBeUndefined()
  })

  it('a busy thread question gets no Reply default', () => {
    const state = { kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text: 'Which region should the bucket live in?' } }, facts: { kind: 'ready' } } as unknown as RowState
    const d = decisionFor(state, pres('Asked', ['reply', 'settle']))
    expect(d.pick).toBeUndefined()
    expect(d.recommendation).toBeUndefined()
  })
})
