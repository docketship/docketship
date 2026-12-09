// #1070: the fake of the shared state store (Redis in production), a `StateStore` over the in-memory one. Faults: `down` (every command rejects
// with ECONNREFUSED), `rate-limited` (every command rejects with "max number of clients reached"), `partial` (reads answer, writes reject
// READONLY, as behind a partition that left this client on a replica), `slow`, `flapping`. Like the Redis adapter, it writes the `store`
// dependency to the health registry: down on a failed command, up on an answered one.
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import type { Health } from '../../../src/core/health.js'
import { faultInjector, type Fault, type FaultInjector } from './fault.js'

const WRITES = new Set<keyof StateStore>(['set', 'delete', 'setIfAbsent', 'putRecords', 'deleteRecords', 'append', 'claimLease', 'renewLease', 'releaseLease'])

export interface FakeStateStore {
  store: StateStore
  fault: FaultInjector
}

export function fakeStateStore({ fault = 'up', health, now }: { fault?: Fault; health?: Pick<Health, 'set'>; now?: () => number } = {}): FakeStateStore {
  const injector = faultInjector({ fault })
  const inner = createMemoryStateStore(now)
  const down = (reason: string): Error => {
    health?.set('store', 'down', reason)
    return Object.assign(new Error(reason), { code: reason.includes('ECONNREFUSED') ? 'ECONNREFUSED' : 'ERR' })
  }
  const guarded = (name: keyof StateStore) => async (...args: unknown[]): Promise<unknown> => {
    const v = await injector.verdict()
    if (v === 'down') throw down('connect ECONNREFUSED 127.0.0.1:6379')
    if (v === 'rate-limited') throw down('ERR max number of clients reached')
    if (v === 'partial' && WRITES.has(name)) throw down("READONLY You can't write against a read only replica.")
    const result = await (inner[name] as (...a: unknown[]) => Promise<unknown>)(...args)
    health?.set('store', 'up')
    return result
  }
  const store = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'close' || prop === 'traffic') return Reflect.get(target, prop).bind(target)
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? guarded(prop as keyof StateStore) : value
    },
  })
  return { store, fault: injector }
}
