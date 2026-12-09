// docketship#2706: a StateStore that holds one kind of call (a record-set write or a key read) until the test opens it, so a test can stop a dual-write between its Redis half and
// its SQLite half the way a slow Redis round trip does in production.
import type { StateStore } from '../../src/state/state-store.ts'

export interface HeldStateStore {
  store: StateStore
  /** From now on each matching call waits until `open` runs. */
  arm(): void
  /** Lets every held call through and stops holding new ones. */
  open(): void
  /** How many matching calls are waiting now. */
  waiting(): number
}

/** `inner` with each `putRecords` and `get` whose name `holds` accepts held while armed. Every other call passes straight through. */
export function heldStateStore(inner: StateStore, holds: (call: 'putRecords' | 'get', name: string) => boolean): HeldStateStore {
  let gate: Promise<void> | null = null
  let release = (): void => undefined
  let held = 0
  const pass = async (call: 'putRecords' | 'get', name: string): Promise<void> => {
    if (gate === null || !holds(call, name)) return
    held += 1
    await gate
    held -= 1
  }
  return {
    store: {
      ...inner,
      putRecords: async (set, records) => {
        await pass('putRecords', set)
        return inner.putRecords(set, records)
      },
      get: async (key) => {
        await pass('get', key)
        return inner.get(key)
      },
    },
    arm() {
      gate = new Promise((resolve) => {
        release = resolve
      })
    },
    open() {
      gate = null
      release()
    },
    waiting: () => held,
  }
}
