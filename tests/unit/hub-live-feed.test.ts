// #2631: the live-events feed publishes from store commits. It arms no interval timer, runs no pass while nothing changed, and wakes once at a source's own deadline.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLiveFeed, createWakeBus, type LiveChange, type LiveSource } from '../../packages/hub/src/live-events.ts'

const row = (key: string): LiveChange => ({ event: 'patched', data: { key } })

const fixture = (options: { wakeAt?: () => number | undefined } = {}) => {
  const pending: LiveChange[] = []
  const calls = { changes: 0, rebase: 0 }
  const source: LiveSource = {
    path: 'api/rows',
    async changes() {
      calls.changes += 1
      return pending.splice(0)
    },
    async rebase() {
      calls.rebase += 1
    },
    ...(options.wakeAt === undefined ? {} : { wakeAt: options.wakeAt }),
  }
  const published: Array<[string, LiveChange]> = []
  const errors: unknown[] = []
  const feed = createLiveFeed({ sources: [source], publish: (path, change) => published.push([path, change]), onError: (error) => errors.push(error), now: () => Date.now() })
  return { feed, pending, calls, published, errors }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('live feed without a poll (#2631)', () => {
  it('arms no interval timer when a socket connects and publishes the change a wake announces', async () => {
    vi.useFakeTimers()
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const { feed, pending, published } = fixture()
    await feed.connected()
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    pending.push(row('story:a#1'))
    feed.wake()
    await feed.tick()
    expect(published).toEqual([['api/rows', row('story:a#1')]])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(setIntervalSpy).not.toHaveBeenCalled()
  })

  it('runs no pass while no wake arrives', async () => {
    vi.useFakeTimers()
    const { feed, calls, published } = fixture()
    await feed.connected()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.changes).toBe(0)
    expect(published).toEqual([])
  })

  it('ignores a wake while no socket is connected, and the next connect rebases', async () => {
    const { feed, calls, pending, published } = fixture()
    pending.push(row('story:a#1'))
    feed.wake()
    await Promise.resolve()
    expect(calls.changes).toBe(0)
    await feed.connected()
    expect(calls.rebase).toBe(1)
    expect(published).toEqual([])
  })

  it('runs one more pass when a wake arrives during a pass, not one per wake', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let passes = 0
    const source: LiveSource = {
      path: 'api/rows',
      async changes() {
        passes += 1
        if (passes === 1) await gate
        return []
      },
      async rebase() {},
    }
    const feed = createLiveFeed({ sources: [source], publish: () => undefined, onError: () => undefined, now: () => Date.now() })
    await feed.connected()
    feed.wake()
    await vi.waitFor(() => expect(passes).toBe(1))
    feed.wake()
    feed.wake()
    feed.wake()
    release()
    await vi.waitFor(() => expect(passes).toBe(2))
    await feed.stop()
    expect(passes).toBe(2)
  })

  it('wakes once at the deadline a source names, with a timeout and no interval', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-09T12:00:00.000Z'))
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const deadline = Date.parse('2026-11-09T12:00:30.000Z')
    const { feed, calls, pending, published } = fixture({ wakeAt: () => deadline })
    await feed.connected()
    expect(vi.getTimerCount()).toBe(1)
    pending.push(row('story:a#1'))
    await vi.advanceTimersByTimeAsync(29_000)
    expect(calls.changes).toBe(0)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(published).toEqual([['api/rows', row('story:a#1')]])
    expect(setIntervalSpy).not.toHaveBeenCalled()
    await feed.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops the deadline timer when the last socket leaves', async () => {
    vi.useFakeTimers()
    const { feed } = fixture({ wakeAt: () => Date.now() + 10_000 })
    await feed.connected()
    expect(vi.getTimerCount()).toBe(1)
    feed.disconnected()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('wake bus (#2631)', () => {
  it('calls each subscriber on a wake and none after its unsubscribe', () => {
    const bus = createWakeBus()
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = bus.subscribe(first)
    bus.subscribe(second)
    bus.wake()
    offFirst()
    bus.wake()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)
  })
})

describe('baseline wait for a page snapshot (#2893)', () => {
  it('stays pending while the first socket\'s baseline is read, resolves after it, and resolves at once when no connect is pending', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const source: LiveSource = { path: 'api/rows', async changes() { return [] }, async rebase() { await gate } }
    const feed = createLiveFeed({ sources: [source], publish: () => undefined, onError: () => undefined })
    await expect(feed.baselined()).resolves.toBeUndefined()
    void feed.connected()
    expect(await Promise.race([feed.baselined().then(() => 'ready'), Promise.resolve().then(() => 'pending')])).toBe('pending')
    release()
    await expect(feed.baselined()).resolves.toBeUndefined()
    await feed.stop()
  })

  it('publishes a change made after a snapshot that waited for the baseline', async () => {
    let rows = ['a']
    let baseline: string[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const published: LiveChange[] = []
    const source: LiveSource = {
      path: 'api/rows',
      async rebase() { await gate; baseline = [...rows] },
      async changes() {
        const changed = rows.filter((r) => !baseline.includes(r))
        baseline = [...rows]
        return changed.map((r) => row(r))
      },
    }
    const feed = createLiveFeed({ sources: [source], publish: (_path, change) => published.push(change), onError: () => undefined })
    void feed.connected()
    release()
    await feed.baselined()
    const snapshot = [...rows]
    rows = ['a', 'b']
    feed.wake()
    await feed.tick()
    expect(snapshot).toEqual(['a'])
    expect(published).toEqual([row('b')])
    await feed.stop()
  })
})
