// docketship#1408: one withDeadline replaces `within` (twice) and `withDeadline`, and keeps the message `<what> timed out after <ms> ms`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withDeadline } from '../../helpers/with-deadline.js'

describe('withDeadline', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves with the work value and clears the timer', async () => {
    await expect(withDeadline(Promise.resolve('done'), 50, 'a read')).resolves.toBe('done')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects with `<what> timed out after <ms> ms` when the work never settles', async () => {
    const hung = withDeadline(new Promise<never>(() => undefined), 50, 'a read')
    const caught = expect(hung).rejects.toThrow('a read timed out after 50 ms')
    await vi.advanceTimersByTimeAsync(50)
    await caught
  })

  it('rejects with the work error and clears the timer', async () => {
    await expect(withDeadline(Promise.reject(new Error('store down')), 50, 'a read')).rejects.toThrow('store down')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('wraps a non-Error rejection in an Error', async () => {
    const result = await withDeadline(Promise.reject('plain'), 50, 'a read').catch((error: unknown) => error)
    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toBe('plain')
  })

  it('raises the error `fail` builds from the message, and a function `what` builds the message', async () => {
    class Refused extends Error {}
    const hung = withDeadline(new Promise<never>(() => undefined), 2_000, (ms) => `a write timed out after ${ms / 1000} s`, (message) => new Refused(message))
    const caught = hung.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(2_000)
    const error = await caught
    expect(error).toBeInstanceOf(Refused)
    expect((error as Error).message).toBe('a write timed out after 2 s')
  })
})
