// Owner, 2026-11-13: an action button's done line names what the press did (src/page/action-feedback.ts).
import { describe, expect, it } from 'vitest'
import { doneText } from '../../../src/page/action-feedback.js'

describe('doneText for Answer', () => {
  it('says the answer thread is open in T3 and that it asks the owner the questions', () => {
    expect(doneText('answer')).toBe('Answer thread started in T3: open it to answer its questions')
  })
})

// docketship#5473 (interface rule 8): a press that is not a link names what it did; the fallback `<op> done` never reaches a viewer.
import { ACTION_OPS } from '../../../src/core/model.js'
import { ACTION_SPEC } from '../../../src/core/action-spec.js'

describe('doneText covers every op that a press performs', () => {
  const pressOps = ACTION_OPS.filter((op) => ACTION_SPEC[op].pending !== 'link')
  it.each(pressOps)('%s has a done line of its own', (op) => {
    expect(doneText(op)).not.toBe(`${op} done`)
  })
})
