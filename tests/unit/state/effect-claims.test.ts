import { describe, expect, it, vi } from 'vitest'
import { createEffectClaims, effectKey, type EffectRef } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { partitionedStore } from '../../helpers/partitioned-store.js'

// docketship#1071: a launch, wake, merge, fix or settle runs only after its bridge claims `effect:<subject>:<kind>:<instance>` in the shared store.
const WAKE: EffectRef = { subject: 'story:acme/app#5', kind: 'wake', instance: 'thread-1:checks:abc' }

function bridges(clock = { now: 0 }) {
  const store = createMemoryStateStore(() => clock.now)
  const net = partitionedStore(store)
  const make = (holder: 'a' | 'b') => createEffectClaims({ store: net.view(holder), holder, warn: vi.fn(), now: () => new Date(clock.now), ttlMs: 1000 })
  return { store, net, a: make('a'), b: make('b'), clock }
}

describe('effect claims (docketship#1071)', () => {
  it('names the key by subject, kind and instance, with the subject in lower case', () => {
    expect(effectKey({ subject: 'story:Acme/App#5', kind: 'merge', instance: 'pr7:abc' })).toBe('effect:story:acme/app#5:merge:pr7:abc')
  })

  it('runs the work on the bridge that claims first, and the other bridge finds the effect held', async () => {
    const { a, b } = bridges()
    const work = vi.fn(async () => 'sent')
    expect(await a.run(WAKE, work)).toEqual({ ran: true, value: 'sent' })
    expect(await b.run(WAKE, work)).toMatchObject({ ran: false, reason: 'held' })
    expect(await a.run(WAKE, work)).toMatchObject({ ran: false, reason: 'held' })
    expect(work).toHaveBeenCalledTimes(1)
  })

  it('frees the claim when the work throws, so the next attempt from either bridge can run it', async () => {
    const { a, b } = bridges()
    await expect(a.run(WAKE, async () => { throw new Error('T3 refused') })).rejects.toThrow('T3 refused')
    const work = vi.fn(async () => 'sent')
    expect(await b.run(WAKE, work)).toEqual({ ran: true, value: 'sent' })
  })

  it('a bridge cut off from the store runs nothing and names the store as down, until a store call answers again', async () => {
    const { a, net } = bridges()
    net.cut('a')
    const work = vi.fn(async () => 'sent')
    expect(await a.run(WAKE, work)).toMatchObject({ ran: false, reason: 'store-down' })
    expect(await a.run(WAKE, work)).toMatchObject({ ran: false, reason: 'store-down' })
    expect(work).not.toHaveBeenCalled()
    expect(a.storeDown()).toMatchObject({ reason: expect.stringContaining('store unreachable') })
    net.heal()
    await a.probe()
    expect(a.storeDown()).toBeNull()
    expect(await a.run(WAKE, work)).toEqual({ ran: true, value: 'sent' })
  })

  it('counts a store call that never answers within callMs as down', async () => {
    const store = createMemoryStateStore()
    const hung = { ...store, claimFenced: () => new Promise<number | null>(() => undefined) }
    const claims = createEffectClaims({ store: hung, holder: 'a', warn: vi.fn(), now: () => new Date(), callMs: 20 })
    expect(await claims.claim(WAKE)).toMatchObject({ claimed: false, reason: 'store-down', detail: expect.stringContaining('timed out') })
    expect(await claims.claim(WAKE)).toMatchObject({ claimed: false, reason: 'store-down', detail: expect.stringContaining('timed out') })
    expect(claims.storeDown()).not.toBeNull()
  })

  // docketship#1911: after a restart the first store call can be slow or hit `Connection is closed` while Redis is up. One such call must not paint the banner.
  describe('a cold start (docketship#1911)', () => {
    const hungStore = () => ({ ...createMemoryStateStore(), claimFenced: () => new Promise<number | null>(() => undefined) })

    it('leaves storeDown() null after one slow first call, and sets it when a second call is slow too', async () => {
      const claims = createEffectClaims({ store: hungStore(), holder: 'a', warn: vi.fn(), now: () => new Date(), callMs: 20 })
      expect(await claims.claim(WAKE)).toMatchObject({ claimed: false, reason: 'store-down' })
      expect(claims.storeDown()).toBeNull()
      expect(await claims.claim(WAKE)).toMatchObject({ claimed: false, reason: 'store-down' })
      expect(claims.storeDown()).not.toBeNull()
    })

    it('leaves storeDown() null after one rejected first call, and sets it when a second call is rejected too', async () => {
      const net = partitionedStore(createMemoryStateStore())
      const onChange = vi.fn()
      const claims = createEffectClaims({ store: net.view('a'), holder: 'a', warn: vi.fn(), now: () => new Date(), onChange })
      net.cut('a')
      await claims.probe()
      expect(claims.storeDown()).toBeNull()
      expect(onChange).not.toHaveBeenCalled()
      await claims.probe()
      expect(claims.storeDown()).toMatchObject({ reason: expect.stringContaining('store unreachable') })
      expect(onChange).toHaveBeenCalledTimes(1)
    })

    it('runs the next claim normally when the first call failed and the second answers', async () => {
      const net = partitionedStore(createMemoryStateStore())
      const claims = createEffectClaims({ store: net.view('a'), holder: 'a', warn: vi.fn(), now: () => new Date() })
      net.cut('a')
      expect(await claims.claim(WAKE)).toMatchObject({ claimed: false, reason: 'store-down' })
      net.heal()
      expect(await claims.claim(WAKE)).toMatchObject({ claimed: true })
      expect(claims.storeDown()).toBeNull()
    })

    it('marks the store down on the first failure once any call has answered', async () => {
      const net = partitionedStore(createMemoryStateStore())
      const claims = createEffectClaims({ store: net.view('a'), holder: 'a', warn: vi.fn(), now: () => new Date() })
      await claims.probe()
      net.cut('a')
      await claims.probe()
      expect(claims.storeDown()).not.toBeNull()
    })
  })

  // A bridge whose event loop is blocked past callMs runs the timeout timer before it reads a reply already waiting on the socket (timers run before poll).
  // `setImmediate` stands in for that reply: it runs after the timers phase, and the busy loop holds the thread past callMs before either can run.
  it('counts a store call that answered while the event loop was blocked past callMs as answered, not down', async () => {
    const store = createMemoryStateStore()
    const stalled = {
      ...store,
      claimFenced: () =>
        new Promise<number | null>((resolve) => {
          // The block starts after the claim set its timeout timer, inside a callback that already ran (check phase), as a derive tick does on a
          // running bridge. libuv reads the clock once per iteration, so the expired timer fires at the start of the next one, before the reply.
          setImmediate(() => {
            setImmediate(() => resolve(1))
            const until = performance.now() + 60
            while (performance.now() < until) { /* blocks the loop like a long synchronous derive */ }
          })
        }),
    }
    const claims = createEffectClaims({ store: stalled, holder: 'a', warn: vi.fn(), now: () => new Date(), callMs: 20 })
    expect(await claims.claim(WAKE)).toMatchObject({ claimed: true })
    expect(claims.storeDown()).toBeNull()
  })

  it('each claim carries a fencing epoch, and a confirm with an epoch whose claim lapsed and was taken again is stale', async () => {
    const { a, b, clock } = bridges()
    const first = await a.claim(WAKE)
    if (!first.claimed) throw new Error('a did not claim')
    clock.now += 2000
    const second = await b.claim(WAKE)
    if (!second.claimed) throw new Error('b did not claim')
    expect(second.claim.epoch).toBeGreaterThan(first.claim.epoch)
    expect(await a.confirm(first.claim, { sent: true })).toBe('stale')
    expect(await b.confirm(second.claim, { sent: true })).toBe('ok')
  })

  it('calls onChange when the store goes down and when it comes back', async () => {
    const store = createMemoryStateStore()
    const net = partitionedStore(store)
    const onChange = vi.fn()
    const claims = createEffectClaims({ store: net.view('a'), holder: 'a', warn: vi.fn(), now: () => new Date(), onChange })
    net.cut('a')
    await claims.probe()
    await claims.probe()
    net.heal()
    await claims.probe()
    expect(onChange).toHaveBeenCalledTimes(2)
  })
  // The hub's merge lane stalled 24 h on one claim whose release failed during a Redis outage: a claim whose effect has not been confirmed lapses in minutes.
  describe('claim lifetime', () => {
    const MIN = 60_000
    const HOUR = 60 * MIN
    const alone = (clock: { now: number }, over: { ttlMs?: number; inFlightMs?: number } = {}) => {
      const store = createMemoryStateStore(() => clock.now)
      const make = (holder: string) => createEffectClaims({ store, holder, warn: vi.fn(), now: () => new Date(clock.now), ...over })
      return { a: make('a'), b: make('b') }
    }

    it('frees an unconfirmed claim after the in-flight ttl, which defaults to 10 minutes', async () => {
      const clock = { now: 0 }
      const { a, b } = alone(clock)
      expect((await a.claim(WAKE)).claimed).toBe(true)
      clock.now = 10 * MIN - 1
      expect(await b.claim(WAKE)).toMatchObject({ claimed: false, reason: 'held' })
      clock.now = 10 * MIN + 1
      expect((await b.claim(WAKE)).claimed).toBe(true)
    })

    it('keeps a confirmed claim for the long ttl, which defaults to 24 hours', async () => {
      const clock = { now: 0 }
      const { a, b } = alone(clock)
      const first = await a.claim(WAKE)
      if (!first.claimed) throw new Error('a did not claim')
      expect(await a.confirm(first.claim, { done: 'now' })).toBe('ok')
      clock.now = 23 * HOUR
      expect(await b.claim(WAKE)).toMatchObject({ claimed: false, reason: 'held' })
      clock.now = 24 * HOUR + 1
      expect((await b.claim(WAKE)).claimed).toBe(true)
    })

    it('takes the in-flight ttl from inFlightMs and the confirmed ttl from ttlMs', async () => {
      const clock = { now: 0 }
      const { a, b } = alone(clock, { ttlMs: 10_000, inFlightMs: 1000 })
      const first = await a.claim(WAKE)
      if (!first.claimed) throw new Error('a did not claim')
      await a.confirm(first.claim, { done: 'now' })
      clock.now = 5000
      expect(await b.claim(WAKE)).toMatchObject({ claimed: false, reason: 'held' })
      clock.now = 10_001
      const second = await b.claim(WAKE)
      if (!second.claimed) throw new Error('b did not claim')
      clock.now = 11_002
      expect((await a.claim(WAKE)).claimed).toBe(true)
    })

    it('lets a caller whose effect runs longer than the default give its claim an explicit ttl', async () => {
      const clock = { now: 0 }
      const { a, b } = alone(clock)
      expect((await a.claim(WAKE, { ttlMs: 2 * HOUR })).claimed).toBe(true)
      clock.now = HOUR
      expect(await b.claim(WAKE)).toMatchObject({ claimed: false, reason: 'held' })
      clock.now = 2 * HOUR + 1
      expect((await b.claim(WAKE)).claimed).toBe(true)
    })
  })

  describe('a failed release', () => {
    function flaky() {
      const clock = { now: 0 }
      const store = createMemoryStateStore(() => clock.now)
      const state = { releases: 'fail' as 'fail' | 'ok' }
      const view = { ...store, releaseFenced: async (key: string, epoch: number) => { if (state.releases === 'fail') throw new Error("Stream isn't writeable and enableOfflineQueue options is false"); return store.releaseFenced(key, epoch) } }
      const warn = vi.fn()
      const make = (holder: string, s: typeof view | typeof store) => createEffectClaims({ store: s, holder, warn, now: () => new Date(clock.now) })
      return { clock, state, warn, a: make('a', view), b: make('b', store) }
    }

    it('is kept and freed by the next retryReleases once the store answers, with one log line', async () => {
      const { a, b, state, warn } = flaky()
      const first = await a.claim(WAKE)
      if (!first.claimed) throw new Error('a did not claim')
      await a.release(first.claim)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(await b.claim(WAKE)).toMatchObject({ claimed: false, reason: 'held' })
      await a.retryReleases()
      expect(await b.claim(WAKE)).toMatchObject({ claimed: false, reason: 'held' })
      state.releases = 'ok'
      await a.retryReleases()
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('released'))
      expect((await b.claim(WAKE)).claimed).toBe(true)
      await a.retryReleases()
      expect(warn).toHaveBeenCalledTimes(2)
    })

    it('is dropped without a log when its claim lapsed and another bridge took the effect', async () => {
      const { a, b, clock, state, warn } = flaky()
      const first = await a.claim(WAKE)
      if (!first.claimed) throw new Error('a did not claim')
      await a.release(first.claim)
      clock.now = 11 * 60_000
      const second = await b.claim(WAKE)
      expect(second.claimed).toBe(true)
      state.releases = 'ok'
      await a.retryReleases()
      expect(await a.claim(WAKE)).toMatchObject({ claimed: false, reason: 'held' })
      expect(warn).toHaveBeenCalledTimes(1)
    })
  })
})
