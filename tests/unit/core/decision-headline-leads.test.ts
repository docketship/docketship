// docketship#3792: the card's question starts at the ask. Leads a thread or the hub put on it (a class word, a date, the owner's name) drop; an owner step opening apply, copy, merge or add is a task; a budget park asks for a new budget window.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import { ownerName } from "../../../src/core/owner.js"
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', need: 'answer', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const needsOwner = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail } }) as unknown as RowState
const ask = (detail: string, title?: string) => decisionFor(needsOwner(detail), pres(detail, ['answer', 'close']), title === undefined ? {} : { title })

describe('a question with leads in front of the ask', () => {
  it('drops a class word followed by a newline', () => {
    expect(ask('production-merge\n\nShould the release go out today?').question).toBe('Should the release go out today?')
  })
  it('drops a class phrase ended by a period', () => {
    expect(ask('Customer-visible numbers. Should the figure change on the landing page?').question).toBe('Should the figure change on the landing page?')
  })
  it('drops an ISO date and colon', () => {
    expect(ask('2026-11-14: Should the example store keep the old key?').question).toBe('Should the example store keep the old key?')
  })
  it('drops the owner name that follows a class tag', () => {
    const d = ask(`Owner-only: irreversible. ${ownerName()}: copy the example token into the vault and say when it is done.`)
    expect(d.question).not.toMatch(new RegExp(ownerName() + ':'))
    expect(d.question).toBe('Copy the example token into the vault and say when it is done.')
  })
})

describe('a step that opens apply, copy, merge or add', () => {
  it.each(['Apply the dev stack with pulumi up and say when it finishes.', 'Copy the example key into the vault.', 'Merge the example PR by hand and say so.', 'Add the example DNS record and say when it is live.'])('is a task card: %s', (step) => {
    expect(ask(step).task?.step).toBe(step)
  })
  it('keeps a question about merging as a question', () => {
    expect(ask('Merge the example PR now, or wait for CI?').task).toBeUndefined()
  })
})

describe('a budget-parked story', () => {
  const parked = 'docketship stopped spending on this story: its hour budget ran out (165.7 of 72 hours)'
  it('asks whether to grant a new budget window and the answer button says what pressing grants', () => {
    const d = ask(parked, 'Example story')
    expect(d.question).toBe('Grant "Example story" a new budget window? Its hour budget ran out (165.7 of 72 hours).')
    const answer = d.options.find((o) => o.op === 'answer')
    expect(answer?.label).toBe('Grant a new budget and start a thread')
    expect(answer?.outcome).toBe('the story gets a new budget window and a thread starts on it')
  })
  it('keeps the **Parked:** comment prefix out of the question', () => {
    expect(ask(`**Parked:** ${parked}.`, 'Example story').question).toContain('Grant "Example story"')
  })
})
