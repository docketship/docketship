// @vitest-environment jsdom
// A hidden tab sends no polled requests: the interval keeps running, its ticks are skipped, and one tick runs when the tab shows again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startVisiblePoll } from '../../src/page/v2/visible-poll.js'
import './../helpers/test-owner.js'

let state: DocumentVisibilityState = 'visible'
const show = (next: DocumentVisibilityState): void => {
  state = next
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  state = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'visibilityState')
})

describe('startVisiblePoll', () => {
  it('ticks on every interval while the tab is visible', () => {
    const tick = vi.fn()
    const stop = startVisiblePoll(tick, 1000)
    vi.advanceTimersByTime(3000)
    expect(tick).toHaveBeenCalledTimes(3)
    stop()
  })

  it('skips the ticks that fall while the tab is hidden', () => {
    const tick = vi.fn()
    const stop = startVisiblePoll(tick, 1000)
    state = 'hidden'
    vi.advanceTimersByTime(5000)
    expect(tick).not.toHaveBeenCalled()
    stop()
  })

  it('ticks once when the tab shows again after a skipped tick', () => {
    const tick = vi.fn()
    const stop = startVisiblePoll(tick, 1000)
    show('hidden')
    vi.advanceTimersByTime(5000)
    show('visible')
    expect(tick).toHaveBeenCalledTimes(1)
    stop()
  })

  it('does not tick on resume when the tab hid and showed between two intervals', () => {
    const tick = vi.fn()
    const stop = startVisiblePoll(tick, 1000)
    show('hidden')
    vi.advanceTimersByTime(400)
    show('visible')
    expect(tick).not.toHaveBeenCalled()
    stop()
  })

  it('stops the interval and the listener when stopped', () => {
    const tick = vi.fn()
    const stop = startVisiblePoll(tick, 1000)
    show('hidden')
    vi.advanceTimersByTime(2000)
    stop()
    show('visible')
    vi.advanceTimersByTime(5000)
    expect(tick).not.toHaveBeenCalled()
  })
})
