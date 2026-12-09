// docketship#1408: one errorMessage and one toError replace the inline `instanceof Error ?` copies.
import { describe, expect, it } from 'vitest'
import { ERROR_MESSAGE_SOURCE, errorFirstLine, errorMessage, toError } from '../../../src/util/errors.js'

describe('errorMessage', () => {
  it('returns the message of an Error', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
  })

  it('returns the message of an Error subclass', () => {
    expect(errorMessage(new TypeError('bad type'))).toBe('bad type')
  })

  it('stringifies a thrown string, number, null and undefined', () => {
    expect(errorMessage('plain')).toBe('plain')
    expect(errorMessage(42)).toBe('42')
    expect(errorMessage(null)).toBe('null')
    expect(errorMessage(undefined)).toBe('undefined')
  })

  it('stringifies a plain object that carries a message field', () => {
    expect(errorMessage({ message: 'not an Error' })).toBe('[object Object]')
  })
})

describe('toError', () => {
  it('returns the same Error instance', () => {
    const error = new Error('same')
    expect(toError(error)).toBe(error)
  })

  it('wraps a thrown non-Error in an Error carrying String(value)', () => {
    const wrapped = toError('plain')
    expect(wrapped).toBeInstanceOf(Error)
    expect(wrapped.message).toBe('plain')
  })
})

describe('errorFirstLine', () => {
  it('returns the first line of an Error message', () => {
    expect(errorFirstLine(new Error('first\nsecond'))).toBe('first')
  })

  it('returns an empty string for an Error with an empty message', () => {
    expect(errorFirstLine(new Error(''))).toBe('')
  })

  it('stringifies a thrown non-Error whole, newlines included', () => {
    expect(errorFirstLine('one\ntwo')).toBe('one\ntwo')
  })
})

describe('ERROR_MESSAGE_SOURCE', () => {
  it('evaluates to a function that answers what errorMessage answers', () => {
    const shipped = (0, eval)(`(${ERROR_MESSAGE_SOURCE})`) as typeof errorMessage
    expect(shipped(new Error('boom'))).toBe(errorMessage(new Error('boom')))
    expect(shipped('plain')).toBe('plain')
    expect(shipped(undefined)).toBe('undefined')
  })
})
