import { describe, expect, it } from 'vitest'
import { internalFailureText, internalStepOf, isProgrammingError } from '../../../src/core/internal-failure.js'

// docketship#1931: the error text of an `internal` launch failure names the step and keeps the stack.
describe('internalFailureText', () => {
  it('starts with the step name, then the error name and message, then stack frames', () => {
    const text = internalFailureText('brief', new TypeError('boom'))
    expect(text.split('\n')[0]).toBe('step brief: TypeError: boom')
    expect(text.split('\n')[1]).toMatch(/^\s+at /)
  })

  it('keeps 20 lines at most', () => {
    const error = new Error('long')
    error.stack = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')
    expect(internalFailureText('brief', error).split('\n')).toHaveLength(20)
  })

  it('names a thrown string without a stack', () => {
    expect(internalFailureText('model', 'nope')).toBe('step model: nope')
  })

  it('round-trips the step name, and reads null from any other text', () => {
    expect(internalStepOf(internalFailureText('worktree', new RangeError('x')))).toBe('worktree')
    expect(internalStepOf('git worktree add failed')).toBeNull()
    expect(internalStepOf(null)).toBeNull()
  })

  it('treats TypeError, ReferenceError, RangeError and SyntaxError as bugs, and a plain Error as not', () => {
    expect([new TypeError('a'), new ReferenceError('a'), new RangeError('a'), new SyntaxError('a')].every(isProgrammingError)).toBe(true)
    expect(isProgrammingError(new Error('git failed'))).toBe(false)
  })
})
