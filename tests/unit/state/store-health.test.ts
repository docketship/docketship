// docketship#5122: the state store's health probe. It reads and writes one reserved key, times both, and reads the free space beside the file.
import { describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { probeStore, STORE_PROBE_KEY, storeProbeOf, type ProbeOptions } from '../../../src/state/store-health.js'
import type { StateStore } from '../../../src/state/state-store.js'

const MB = 1024 * 1024
const START = Date.parse('2026-12-02T12:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()

/** A probe's options on a clock the test moves, with plenty of free space. */
const setup = (over: Partial<ProbeOptions> = {}) => {
  const clock = { at: START }
  const options: ProbeOptions = { backend: 'sqlite', path: '/data/state.sqlite', now: () => clock.at, statfs: () => ({ bavail: 4096, bsize: MB }), ...over }
  return { clock, options }
}

/** The memory store with one call replaced. */
const storeWith = (over: Partial<StateStore>): StateStore => ({ ...createMemoryStateStore(), ...over })

describe('probeStore', () => {
  it('reports a healthy store up, writes the probe key and names the write', async () => {
    const store = createMemoryStateStore()
    const dirs: string[] = []
    const { options } = setup({ statfs: (dir) => (dirs.push(dir), { bavail: 4096, bsize: MB }) })
    expect(await probeStore(store, options)).toEqual({ backend: 'sqlite', status: 'up', latencyMs: 0, lastOkAt: iso(START), lastWriteAt: iso(START), freeBytes: 4096 * MB, path: '/data/state.sqlite', reason: null })
    expect(await store.get(STORE_PROBE_KEY)).toEqual({ at: iso(START) })
    expect(dirs).toEqual(['/data'])
  })

  it('reports down with the error of a read that throws, writes nothing and keeps the last good times', async () => {
    const writes: string[] = []
    const store = storeWith({ get: async () => Promise.reject(new Error('database is locked')), set: async (key) => void writes.push(key) })
    const { clock, options } = setup()
    const previous = await probeStore(createMemoryStateStore(), options)
    clock.at += 10_000
    expect(await probeStore(store, { ...options, previous })).toMatchObject({ status: 'down', reason: 'database is locked', lastOkAt: iso(START), lastWriteAt: iso(START) })
    expect(writes).toEqual([])
  })

  it('reports down with the error of a write that throws, and the last write the store holds', async () => {
    const written = iso(START - 60_000)
    const store = storeWith({ get: async () => ({ at: written }), set: async () => Promise.reject(new Error('attempt to write a readonly database')) })
    expect(await probeStore(store, setup().options)).toMatchObject({ status: 'down', reason: 'attempt to write a readonly database', lastWriteAt: written, lastOkAt: null })
  })

  it('reports degraded when the read and write take over 500 ms', async () => {
    const memory = createMemoryStateStore()
    const { clock, options } = setup()
    const slow = storeWith({ get: async (key) => { clock.at += 600; return memory.get(key) } })
    expect(await probeStore(slow, options)).toMatchObject({ status: 'degraded', latencyMs: 600, reason: 'latency 600 ms is over 500 ms', lastOkAt: iso(START + 600) })
  })

  it('reports degraded when less than 512 MB is free beside the file', async () => {
    const { options } = setup({ statfs: () => ({ bavail: 100, bsize: MB }) })
    expect(await probeStore(createMemoryStateStore(), options)).toMatchObject({ status: 'degraded', freeBytes: 100 * MB, reason: 'free space 100 MB is under 512 MB' })
  })

  it('reports a read-only probe degraded when the last write is older than five minutes, and writes nothing', async () => {
    const written = iso(START - 6 * 60_000)
    const writes: string[] = []
    const store = storeWith({ get: async () => ({ at: written }), set: async (key) => void writes.push(key) })
    const { options } = setup({ readOnly: true })
    expect(await probeStore(store, options)).toMatchObject({ status: 'degraded', lastWriteAt: written, reason: `last successful write ${written} is older than 5 minutes` })
    expect(writes).toEqual([])
  })

  it('leaves freeBytes null for a store with no file', async () => {
    expect(await probeStore(createMemoryStateStore(), setup({ backend: 'memory', path: null }).options)).toMatchObject({ backend: 'memory', status: 'up', freeBytes: null, path: null })
  })
})

describe('storeProbeOf', () => {
  it('names the backend and file of a state URL, and has no probe for a scheme the store cannot open', async () => {
    const { options } = setup()
    expect(storeProbeOf('postgres://127.0.0.1:5432', createMemoryStateStore())).toBeNull()
    expect(storeProbeOf('/var/lib/docketship/state.db', createMemoryStateStore())).toBeNull()
    expect(await storeProbeOf('sqlite:/data/state.sqlite', createMemoryStateStore(), options)!()).toMatchObject({ backend: 'sqlite', path: '/data/state.sqlite' })
    expect(await storeProbeOf('memory:', createMemoryStateStore(), options)!()).toMatchObject({ backend: 'memory', path: null })
  })

  it('carries the last good probe into one that fails', async () => {
    const broken = { on: false }
    const memory = createMemoryStateStore()
    const store = storeWith({ get: async (key) => (broken.on ? Promise.reject(new Error('disk I/O error')) : memory.get(key)) })
    const { clock, options } = setup()
    const probe = storeProbeOf('sqlite:/data/state.sqlite', store, options)!
    await probe()
    broken.on = true
    clock.at += 10_000
    expect(await probe()).toMatchObject({ status: 'down', reason: 'disk I/O error', lastOkAt: iso(START), lastWriteAt: iso(START) })
  })
})
