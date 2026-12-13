// docketship#57: a thread's question that fails the question lint gets a question the hub drafted; the thread's words ride along as `threadQuestion` for the Story fold.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Presentation, RowState } from '../../../src/core/model.js'

const pres = (ops: string[] = ['answer', 'close']): Presentation => ({ section: 'needs-you', need: 'answer', label: 'x', actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const owner = (detail: string): RowState => ({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail }, t3: 'ok' }) as unknown as RowState
const ended = (text: string): RowState => ({ kind: 'busy', work: { kind: 'ended', thread: { threadId: 't' }, draining: false, ending: { kind: 'question', text } }, facts: { kind: 'needs-owner', need: 'answer', detail: 'x' } }) as unknown as RowState
const TITLE = 'Send the invite'

describe('a thread question that fails the lint (docketship#57)', () => {
  it.each([
    ['Secret?', 'Answer what "Send the invite" asks about a credential or secret?'],
    ['PR #<N>?', 'Answer what "Send the invite" asks?'],
    ['Restart OrbStack?', 'Restart OrbStack for "Send the invite"?'],
    ['Production data. The second Done-when item?', 'Answer what "Send the invite" asks about production data, the second Done-when item?'],
  ])('an ended thread asking %j shows a drafted question and keeps its words', (text, drafted) => {
    const d = decisionFor(ended(text), pres(), { title: TITLE })
    expect(d.question).toBe(drafted)
    expect(d.threadQuestion).toBe(text)
    expect(d.threadAsk).toBeUndefined()
  })

  it('an idle story whose parked question fails the lint gets the same draft', () => {
    const d = decisionFor(owner('Secret?'), pres(), { title: TITLE })
    expect(d.question).toBe('Answer what "Send the invite" asks about a credential or secret?')
    expect(d.threadQuestion).toBe('Secret?')
  })

  it('a thread question that passes the lint stays as written, with no threadQuestion', () => {
    const ask = 'Merge the change that lets release PRs start their own checks?'
    const d = decisionFor(ended(ask), pres(), { title: TITLE })
    expect(d.question).toBe(ask)
    expect(d.threadAsk).toBe(ask)
    expect(d.threadQuestion).toBeUndefined()
  })

  it('a question the hub framed is not linted', () => {
    const d = decisionFor(owner('needs-decision'), pres(), { title: TITLE })
    expect(d.threadQuestion).toBeUndefined()
  })
})
