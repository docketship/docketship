// docketship#1030: one bridge at a time reads GitHub and writes the result to the state store. That bridge holds this lease; the others follow.
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { KeyValue, Leases } from '../../../src/ports/state-store.js'

/** A fresh holder id, `<host>:<pid>:<uuid>`, unique per process start. */
export function holderId(): string {
  return `${hostname()}:${process.pid}:${randomUUID()}`
}

export interface SyncLease {
  /** Claims the lease when nobody holds it; true when this lease now holds it. */
  tryAcquire(): Promise<boolean>
  /** Extends the lease by its ttl; false when another holder owns it or it expired. */
  renew(): Promise<boolean>
  /** Frees the lease when this lease holds it; false otherwise. */
  release(): Promise<boolean>
  /** True when the lease key holds this lease's id right now; a write fence reads it right before writing. */
  holds(): Promise<boolean>
  /** The id this lease writes as the key's value. */
  holder: string
}

export interface SyncLeaseOptions {
  store: Leases & KeyValue
  /** Defaults to `sync:lease`. */
  key?: string
  holder: string
  /** Defaults to 30 000 ms. */
  ttlMs?: number
}

/** A lease on one store key, built on `claimLease`, `renewLease` and `releaseLease`; of two leases on a key at most one holds it. */
export function createSyncLease({ store, key = 'sync:lease', holder, ttlMs = 30_000 }: SyncLeaseOptions): SyncLease {
  return {
    holder,
    tryAcquire: () => store.claimLease(key, holder, ttlMs),
    renew: () => store.renewLease(key, holder, ttlMs),
    release: () => store.releaseLease(key, holder),
    holds: async () => (await store.get(key)) === holder,
  }
}

