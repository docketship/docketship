import { describe, expect, it } from 'vitest'
import { LAUNCH_OPS } from '../../src/core/action-spec.js'
import { LAUNCH_SPEC, type SpecOp } from '../../src/launch/launch-spec.js'

// docketship#1404: every launch op is one `LAUNCH_SPEC` row. The launcher dispatch the bridge route tested here is covered at the hub's boundary (tests/integration/hub/row-launch-gates.test.ts).
// docketship#1483: `start-now` replays a queued press through `perform`, so it has no row and no launcher.
const SPEC_OPS = LAUNCH_OPS.filter((op): op is SpecOp => op !== 'start-now')

describe('LAUNCH_SPEC', () => {
  it('has one row for each launch op but start-now, so a new launch button is one row', () => {
    expect(Object.keys(LAUNCH_SPEC).sort()).toEqual([...SPEC_OPS].sort())
  })

  it('counts retry and start-new as new threads against the cap, and the rest as the row`s own', () => {
    const newThread = SPEC_OPS.filter((op) => LAUNCH_SPEC[op].newThread)
    expect(newThread.sort()).toEqual(['retry', 'start-new'])
  })

  it('names each op\'s branch prefix once, in its row (docketship#1520)', () => {
    const prefixes = Object.fromEntries(SPEC_OPS.map((op) => [op, LAUNCH_SPEC[op].branchPrefix]))
    expect(prefixes).toEqual({
      start: 'story',
      'start-new': 'story',
      retry: null,
      answer: 'answer',
      'answer-with-text': 'answer',
      review: 'review',
      define: 'define',
      repro: 'repro',
      approve: 'approve',
      verify: 'verify',
      unblock: 'unblock',
      fix: 'fix',
      'thread-on-this': 'thread',
      discuss: 'discuss',
    })
  })

  it('focuses the new thread after an answer, a discuss (docketship#5024) and a thread-on-this, and no other op', () => {
    const focus = SPEC_OPS.filter((op) => LAUNCH_SPEC[op].focus)
    expect(focus.sort()).toEqual(['answer', 'discuss', 'thread-on-this'])
  })
})
