// reqts/parked-answer-pass.md "Parked again": a card whose question went back through the `parked-answer` Answer launch and came back says so in its why line.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const idleOwner = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } }) as unknown as RowState
const ASK = 'Should story 4 cache the lookup in memory or on disk? Claude recommends memory, because the lookup is 2 KB.'

describe('an answer card whose Answer launch parked the question again', () => {
  it('notes in the why line that the thread parked it twice, and keeps the thread recommendation and pick', () => {
    const d = decisionFor(idleOwner(ASK), pres(ASK, ['answer']), { title: 'Cache', parkedAnswered: true })
    expect(d.why).toContain('The thread parked this question twice')
    expect(d.recommendation).toBe('Claude recommends memory, because the lookup is 2 KB.')
    expect(d.pick).toBe('answer')
  })

  it('leaves the why line alone when no Answer launch went out', () => {
    const d = decisionFor(idleOwner(ASK), pres(ASK, ['answer']), { title: 'Cache' })
    expect(d.why).not.toContain('twice')
  })
})
