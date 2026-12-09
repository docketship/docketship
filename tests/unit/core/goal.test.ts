import { describe, expect, it } from 'vitest'
import { GOAL_MARKER, parseGoalLine } from '../../../src/core/goal.js'

// Ported from the deleted tests/unit/goal-watch.test.ts (PICKER-11): the parser moved to the pure core with the rule that calls it.
describe('parseGoalLine (PICKER-11)', () => {
  it('names the marker a thread ends its first reply with', () => {
    expect(GOAL_MARKER).toBe('GOAL:')
  })

  it('takes the text after GOAL: on the last such line, through the end of the reply', () => {
    expect(parseGoalLine('Done-when written.\nGOAL: x')).toBe('x')
    expect(parseGoalLine('GOAL: old\nmore\nGOAL: first line\nsecond line\n')).toBe('first line\nsecond line')
  })

  it('accepts the line wrapped in markdown (backticks, bold, quote, bullet)', () => {
    expect(parseGoalLine('Done.\n`GOAL: x`')).toBe('x')
    expect(parseGoalLine('**GOAL:** x')).toBe('x')
    expect(parseGoalLine('> GOAL: x')).toBe('x')
    expect(parseGoalLine('- GOAL: x')).toBe('x')
    expect(parseGoalLine('**GOAL: x**')).toBe('x')
  })

  it('keeps a multi-line condition after GOAL: intact', () => {
    expect(parseGoalLine('GOAL: a\n- item one\n- item two\n`cmd: x`')).toBe('a\n- item one\n- item two\n`cmd: x`')
  })

  it('returns null for no GOAL: line or an empty condition', () => {
    expect(parseGoalLine('no marker here')).toBeNull()
    expect(parseGoalLine('text GOAL: inline is not a line start')).toBeNull()
    expect(parseGoalLine('GOAL:   \n')).toBeNull()
    expect(parseGoalLine('')).toBeNull()
  })
})
