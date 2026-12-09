// #2061: the live hub shares one state store with the bridge. Every key, record set and log the hub touches carries one prefix, so the hub reads and writes
// nothing the bridge owns. The store-wide fencing counter (`FENCE_EPOCH_KEY`) sits inside the backend's `claimFenced` and stays unprefixed; the hub calls no fenced claim.
import type { StateStore } from '../../../src/state/state-store.ts'

const HUB_KEY_PREFIX = 'hub:'

/** `store` with `prefix` put in front of every key, record-set name, log name and lease key. Values, cursors and ids pass through unchanged. */
export function withKeyPrefix(store: StateStore, prefix: string = HUB_KEY_PREFIX): StateStore {
  const named = (name: string): string => `${prefix}${name}`
  return {
    get: (key) => store.get(named(key)),
    set: (key, value) => store.set(named(key), value),
    delete: (key) => store.delete(named(key)),
    setIfAbsent: (key, value, ttlMs) => store.setIfAbsent(named(key), value, ttlMs),
    putRecords: (set, records) => store.putRecords(named(set), records),
    deleteRecords: (set, ids) => store.deleteRecords(named(set), ids),
    getRecords: (set, ids) => store.getRecords(named(set), ids),
    getAllRecords: (set) => store.getAllRecords(named(set)),
    append: (log, entry, maxLen) => store.append(named(log), entry, maxLen),
    readAfter: (log, cursor, opts) => store.readAfter(named(log), cursor, opts),
    lastCursor: (log) => store.lastCursor(named(log)),
    firstCursor: (log) => store.firstCursor(named(log)),
    claimLease: (key, holder, ttlMs) => store.claimLease(named(key), holder, ttlMs),
    renewLease: (key, holder, ttlMs) => store.renewLease(named(key), holder, ttlMs),
    releaseLease: (key, holder) => store.releaseLease(named(key), holder),
    claimFenced: (key, holder, ttlMs) => store.claimFenced(named(key), holder, ttlMs),
    writeFenced: (key, epoch, state, ttlMs) => store.writeFenced(named(key), epoch, state, ttlMs),
    releaseFenced: (key, epoch) => store.releaseFenced(named(key), epoch),
    inventory: async () => {
      const found = await store.inventory()
      const own = <T>(items: T[], name: (item: T) => string): T[] => items.filter((item) => name(item).startsWith(prefix))
      const bare = (name: string): string => name.slice(prefix.length)
      return {
        keys: own(found.keys, (entry) => entry.key).map((entry) => ({ key: bare(entry.key), ttlMs: entry.ttlMs })),
        sets: own(found.sets, (name) => name).map(bare),
        logs: own(found.logs, (name) => name).map(bare),
      }
    },
    close: () => store.close(),
    traffic: () => store.traffic(),
  }
}
