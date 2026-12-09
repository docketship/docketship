// docketship#2367: one process holds the relay WebSocket. The hub takes the `relay:owner` lease; a bridge on the same store keeps its relay client closed while that lease is held.
import { describe, expect, it } from 'vitest'
import { RELAY_OWNER_KEY, createRelayOwnerLease, gateDeliveries } from '../../packages/core/src/relay-owner.js'
import type { DeliverySink, DeliverySource } from '../../src/producer/runtime/deliveries.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'

const sink: DeliverySink = { connected: () => undefined, delivery: () => undefined }

/** A source that counts connects and disconnects. */
function countingSource() {
  const seen = { connects: 0, disconnects: 0 }
  const source: DeliverySource = {
    connect: () => {
      seen.connects += 1
      return () => {
        seen.disconnects += 1
      }
    },
  }
  return { seen, source }
}

/** A timer the test steps by hand: `fire()` runs the scheduled poll once. */
function manualTimer() {
  let run: (() => void) | null = null
  return {
    every: (fn: () => void) => {
      run = fn
      return () => {
        run = null
      }
    },
    fire: () => run?.(),
    active: () => run !== null,
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

describe('gateDeliveries (docketship#2367)', () => {
  it('connects the source after the first check says yes, and not before', async () => {
    const { seen, source } = countingSource()
    const timer = manualTimer()
    const gated = gateDeliveries(source, { shouldConnect: async () => true, every: timer.every })
    const stop = gated.connect(sink)
    expect(seen.connects).toBe(0)
    await settle()
    expect(seen.connects).toBe(1)
    stop()
    expect(seen.disconnects).toBe(1)
    expect(timer.active()).toBe(false)
  })

  it('keeps the source closed while the check says no, connects when it turns yes, and disconnects when it turns no again', async () => {
    const { seen, source } = countingSource()
    const timer = manualTimer()
    let want = false
    const changes: boolean[] = []
    const gated = gateDeliveries(source, { shouldConnect: async () => want, every: timer.every, onChange: (connected) => changes.push(connected) })
    gated.connect(sink)
    await settle()
    expect(seen).toEqual({ connects: 0, disconnects: 0 })
    want = true
    timer.fire()
    await settle()
    expect(seen).toEqual({ connects: 1, disconnects: 0 })
    timer.fire()
    await settle()
    expect(seen.connects).toBe(1)
    want = false
    timer.fire()
    await settle()
    expect(seen).toEqual({ connects: 1, disconnects: 1 })
    expect(changes).toEqual([false, true, false])
  })

  it('does not connect a source whose check resolves after the gate was stopped', async () => {
    const { seen, source } = countingSource()
    let release: (value: boolean) => void = () => undefined
    const gated = gateDeliveries(source, { shouldConnect: () => new Promise<boolean>((resolve) => (release = resolve)), every: manualTimer().every })
    const stop = gated.connect(sink)
    stop()
    release(true)
    await settle()
    expect(seen.connects).toBe(0)
  })
})

// docketship#2501: a renewal that times out under load closed the relay, because `tick` threw and the gate read the throw as "do not connect".
describe('the relay owner lease keeps the relay through Redis timeouts until its TTL runs out (docketship#2501)', () => {
  const timeout = (): Promise<never> => Promise.reject(new Error('Command timed out'))

  it('answers true after a renewal that times out while the TTL since the last renewal is not past, and false once it is', async () => {
    let now = 0
    const memory = createMemoryStateStore(() => now)
    let down = false
    const store = { ...memory, renewLease: (key: string, holder: string, ttlMs: number) => (down ? timeout() : memory.renewLease(key, holder, ttlMs)) }
    const hub = createRelayOwnerLease({ store, holder: 'hub-a', ttlMs: 30_000, now: () => now })
    expect(await hub.tick()).toBe(true)
    down = true
    now = 10_000
    expect(await hub.tick()).toBe(true)
    now = 29_999
    expect(await hub.tick()).toBe(true)
    now = 30_000
    expect(await hub.tick()).toBe(false)
  })

  it('a renewal the store answers false is lost at once, and the lease is taken again when the key is free', async () => {
    let now = 0
    const store = createMemoryStateStore(() => now)
    const hub = createRelayOwnerLease({ store, holder: 'hub-a', now: () => now })
    await hub.tick()
    await store.delete(RELAY_OWNER_KEY)
    now = 1_000
    expect(await hub.tick()).toBe(true)
    expect(await store.get(RELAY_OWNER_KEY)).toBe('hub-a')
  })

  it('a hub that restarts under its predecessor\'s live lease retakes the relay once that TTL runs out', async () => {
    let now = 0
    const store = createMemoryStateStore(() => now)
    await store.claimLease(RELAY_OWNER_KEY, 'hub-old', 30_000)
    const hub = createRelayOwnerLease({ store, holder: 'hub-new', now: () => now })
    now = 29_999
    expect(await hub.tick()).toBe(false)
    now = 30_000
    expect(await hub.tick()).toBe(true)
  })
})
