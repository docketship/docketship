// docketship#5122: the health of the state store. A probe reads one reserved key, writes it back with the time when the store is writable, times
// both, and reads the free space beside the file. It changes nothing else: no vacuum, repair or rotation.
import { statfsSync } from 'node:fs'
import { dirname } from 'node:path'
import { ports } from '../ports/index.js'
import type { StateStore } from './state-store.js'

/** The reserved key the probe reads and writes, as `{ at }`. No record set holds it and nothing else reads it. */
export const STORE_PROBE_KEY = 'health:probe'
/** How long a probe result counts as fresh, and the period of the hub's probe loop. */
export const STORE_PROBE_MS = 10_000

/** Past any of these a store that answers reads `degraded`. */
const SLOW_MS = 500
const LOW_FREE_MB = 512
const STALE_WRITE_MINUTES = 5
const MB = 1024 * 1024

export interface StoreHealth {
  backend: 'sqlite' | 'memory'
  /** `down`: the read or the write threw. `degraded`: it answered slowly, on a nearly full disk, or its last write is old. */
  status: 'up' | 'degraded' | 'down'
  /** The probe's read and write together; null where nothing was probed. */
  latencyMs: number | null
  /** When a probe last answered. */
  lastOkAt: string | null
  /** When the probe key was last written. */
  lastWriteAt: string | null
  /** Bytes free to this user on the file's disk; null with no file, or where the disk does not answer. */
  freeBytes: number | null
  path: string | null
  /** Why the status is not `up`: the store's own error, or each limit passed. */
  reason: string | null
}

/** A hub with no probe holds its state in this process. */
export const MEMORY_STORE_HEALTH: StoreHealth = { backend: 'memory', status: 'up', latencyMs: null, lastOkAt: null, lastWriteAt: null, freeBytes: null, path: null, reason: null }

export interface ProbeOptions {
  backend: StoreHealth['backend']
  /** The database file; null for a store with none. */
  path: string | null
  /** The store was opened read-only: the probe reads and writes nothing. */
  readOnly?: boolean
  /** The probe before this one; a failed probe keeps its times. */
  previous?: StoreHealth
  now?: () => number
  statfs?: (dir: string) => { bavail: number; bsize: number }
}

const writtenAt = (held: unknown): string | null => (typeof held === 'object' && held !== null && 'at' in held && typeof held.at === 'string' ? held.at : null)

const freeBeside = (path: string | null, statfs: NonNullable<ProbeOptions['statfs']>): number | null => {
  if (path === null || path === ':memory:') return null
  try {
    const disk = statfs(dirname(path))
    return disk.bavail * disk.bsize
  } catch {
    return null
  }
}

export async function probeStore(store: Pick<StateStore, 'get' | 'set'>, options: ProbeOptions): Promise<StoreHealth> {
  const now = options.now ?? (() => ports().clock.now())
  const started = now()
  let lastWriteAt = options.previous?.lastWriteAt ?? null
  let thrown: string | null = null
  try {
    lastWriteAt = writtenAt(await store.get(STORE_PROBE_KEY)) ?? lastWriteAt
    if (options.readOnly !== true) {
      const at = new Date(now()).toISOString()
      await store.set(STORE_PROBE_KEY, { at })
      lastWriteAt = at
    }
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error)
  }
  const ended = now()
  const latencyMs = ended - started
  const freeBytes = freeBeside(options.path, options.statfs ?? statfsSync)
  const held = { backend: options.backend, latencyMs, lastWriteAt, freeBytes, path: options.path }
  if (thrown !== null) return { ...held, status: 'down', lastOkAt: options.previous?.lastOkAt ?? null, reason: thrown }
  const passed = [
    ...(latencyMs > SLOW_MS ? [`latency ${latencyMs} ms is over ${SLOW_MS} ms`] : []),
    ...(freeBytes !== null && freeBytes < LOW_FREE_MB * MB ? [`free space ${Math.floor(freeBytes / MB)} MB is under ${LOW_FREE_MB} MB`] : []),
    ...(lastWriteAt !== null && ended - Date.parse(lastWriteAt) > STALE_WRITE_MINUTES * 60_000 ? [`last successful write ${lastWriteAt} is older than ${STALE_WRITE_MINUTES} minutes`] : []),
  ]
  return { ...held, status: passed.length === 0 ? 'up' : 'degraded', lastOkAt: new Date(ended).toISOString(), reason: passed.length === 0 ? null : passed.join('; ') }
}

/** The probe of the store opened from `url`, holding its last result between calls. Null for a URL with no sqlite or memory scheme. */
export function storeProbeOf(url: string, store: Pick<StateStore, 'get' | 'set'>, options: Partial<Omit<ProbeOptions, 'backend' | 'path' | 'previous'>> = {}): (() => Promise<StoreHealth>) | null {
  if (!/^(sqlite|memory):/i.test(url)) return null
  const sqlite = /^sqlite:/i.test(url)
  let previous: StoreHealth | undefined
  return async () => {
    previous = await probeStore(store, { ...options, backend: sqlite ? 'sqlite' : 'memory', path: sqlite ? url.slice('sqlite:'.length) : null, ...(previous === undefined ? {} : { previous }) })
    return previous
  }
}
