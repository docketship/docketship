// docketship#1071: one shared store seen by several bridges, where a test cuts a bridge off. A cut bridge's every store call rejects with
// "store unreachable", as a Redis client with its offline queue disabled does while its connection is down; the other bridges keep the store.
import type { StateStore } from '../../src/state/state-store.js'

export interface PartitionedStore {
  /** The store as `bridge` sees it. `close()` on a view leaves the shared store open. */
  view(bridge: string): StateStore
  /** Cuts each named bridge off from the store. */
  cut(...bridges: string[]): void
  /** Reconnects every bridge. */
  heal(): void
}

export function partitionedStore(store: StateStore): PartitionedStore {
  const down = new Set<string>()
  return {
    view(bridge) {
      const guard = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        if (down.has(bridge)) throw new Error(`store unreachable from ${bridge}`)
        return call(...args)
      }
      return {
        get: guard(store.get),
        set: guard(store.set),
        delete: guard(store.delete),
        setIfAbsent: guard(store.setIfAbsent),
        claimLease: guard(store.claimLease),
        renewLease: guard(store.renewLease),
        releaseLease: guard(store.releaseLease),
        claimFenced: guard(store.claimFenced),
        writeFenced: guard(store.writeFenced),
        releaseFenced: guard(store.releaseFenced),
        putRecords: guard(store.putRecords),
        deleteRecords: guard(store.deleteRecords),
        getRecords: guard(store.getRecords),
        getAllRecords: guard(store.getAllRecords),
        append: guard(store.append),
        readAfter: guard(store.readAfter),
        lastCursor: guard(store.lastCursor),
        firstCursor: guard(store.firstCursor),
        inventory: guard(store.inventory),
        close: async () => undefined,
        traffic: () => store.traffic(),
      }
    },
    cut(...bridges) {
      for (const bridge of bridges) down.add(bridge)
    },
    heal() {
      down.clear()
    },
  }
}
