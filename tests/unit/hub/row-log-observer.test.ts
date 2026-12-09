import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startRowLogObserver } from '../../../packages/hub/src/row-log-observer.ts'

// STL-12: the observer derives after each change signal, at most once per interval.
describe('the row log observer', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const setup = (derive: () => Promise<unknown> = async () => undefined) => {
    let wake: () => void = () => undefined
    const derived = vi.fn(derive)
    const warn = vi.fn()
    const stop = startRowLogObserver({ subscribe: (w) => { wake = w; return () => { wake = () => undefined } }, derive: derived, now: () => performance.now(), warn })
    return { wake: () => wake(), derived, warn, stop }
  }

  it('derives within the interval of a change signal, and not at all without one', async () => {
    const { wake, derived } = setup()
    await vi.advanceTimersByTimeAsync(5000)
    expect(derived).not.toHaveBeenCalled()
    wake()
    await vi.advanceTimersByTimeAsync(1000)
    expect(derived).toHaveBeenCalledTimes(1)
  })

  it('runs one derive for a burst of 50 signals inside a second, then one more at the window end for a signal that arrives after the first', async () => {
    const { wake, derived } = setup()
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(derived).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 50; i += 1) {
      wake()
      await vi.advanceTimersByTimeAsync(10)
    }
    expect(derived).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(derived).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5000)
    expect(derived).toHaveBeenCalledTimes(2)
  })

  it('derives again after a derive in flight when a signal arrives during it', async () => {
    let release: () => void = () => undefined
    let first = true
    const { wake, derived } = setup(() => (first ? ((first = false), new Promise<void>((resolve) => { release = resolve })) : Promise.resolve()))
    wake()
    await vi.advanceTimersByTimeAsync(0)
    wake()
    await vi.advanceTimersByTimeAsync(3000)
    expect(derived).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(1000)
    expect(derived).toHaveBeenCalledTimes(2)
  })

  it('warns when a derive fails and still derives on the next signal', async () => {
    let fail = true
    const { wake, derived, warn } = setup(async () => { if (fail) { fail = false; throw new Error('store down') } })
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('store down'))
    wake()
    await vi.advanceTimersByTimeAsync(1000)
    expect(derived).toHaveBeenCalledTimes(2)
  })

  it('stops: a pending timer does not fire after stop', async () => {
    const { wake, derived, stop } = setup()
    wake()
    await vi.advanceTimersByTimeAsync(0)
    wake()
    stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(derived).toHaveBeenCalledTimes(1)
  })
})
