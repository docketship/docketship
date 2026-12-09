// @vitest-environment jsdom
// DAEMON-10: the page tells the picker server whether it is visible, so conductord can poll GitHub
// slowly while nobody is looking.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newClientId, startPresence } from '../../src/page/presence.js'

let state: 'visible' | 'hidden' = 'visible'

beforeEach(() => {
  vi.useFakeTimers()
  state = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
})

afterEach(() => {
  vi.useRealTimers()
})

function changeTo(next: 'visible' | 'hidden') {
  state = next
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('startPresence', () => {
  it('reports the current visibility at once', () => {
    const send = vi.fn()
    const stop = startPresence({ send })
    expect(send).toHaveBeenCalledExactlyOnceWith(true)
    stop()
  })

  it('reports a page that starts hidden as hidden', () => {
    state = 'hidden'
    const send = vi.fn()
    const stop = startPresence({ send })
    expect(send).toHaveBeenCalledExactlyOnceWith(false)
    stop()
  })

  it('reports a page becoming visible and becoming hidden', () => {
    const send = vi.fn()
    const stop = startPresence({ send })
    send.mockClear()
    changeTo('hidden')
    expect(send).toHaveBeenLastCalledWith(false)
    changeTo('visible')
    expect(send).toHaveBeenLastCalledWith(true)
    expect(send).toHaveBeenCalledTimes(2)
    stop()
  })

  it('repeats visible every heartbeat while visible', () => {
    const send = vi.fn()
    const stop = startPresence({ send, heartbeatMs: 20_000 })
    send.mockClear()
    vi.advanceTimersByTime(60_000)
    expect(send).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenLastCalledWith(true)
    stop()
  })

  it('sends no heartbeat while hidden', () => {
    const send = vi.fn()
    const stop = startPresence({ send, heartbeatMs: 20_000 })
    changeTo('hidden')
    send.mockClear()
    vi.advanceTimersByTime(60_000)
    expect(send).not.toHaveBeenCalled()
    stop()
  })

  it('resumes the heartbeat when the page becomes visible again', () => {
    const send = vi.fn()
    const stop = startPresence({ send, heartbeatMs: 20_000 })
    changeTo('hidden')
    changeTo('visible')
    send.mockClear()
    vi.advanceTimersByTime(20_000)
    expect(send).toHaveBeenCalledExactlyOnceWith(true)
    stop()
  })

  it('stop() ends the heartbeat and the listener', () => {
    const send = vi.fn()
    const stop = startPresence({ send, heartbeatMs: 20_000 })
    stop()
    send.mockClear()
    vi.advanceTimersByTime(60_000)
    changeTo('hidden')
    expect(send).not.toHaveBeenCalled()
  })
})

describe('newClientId', () => {
  it('uses crypto.randomUUID when the page has it', () => {
    const id = newClientId({ randomUUID: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', getRandomValues: crypto.getRandomValues.bind(crypto) })
    expect(id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  })

  it('builds a v4 UUID from getRandomValues on a plain-HTTP page, where randomUUID is undefined', () => {
    const id = newClientId({ getRandomValues: crypto.getRandomValues.bind(crypto) })
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(newClientId({ getRandomValues: crypto.getRandomValues.bind(crypto) })).not.toBe(id)
  })
})
