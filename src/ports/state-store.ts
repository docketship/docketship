// docketship#961, #1030: the picker state that two bridges must agree on goes through these interfaces, so a bridge reads and writes one shared store
// instead of files on its own disk. A backend (sqlite or memory) implements all four and passes `describeStateStoreContract`.
// A name is used for one kind only (a key, a record set or a log); a backend need not keep the three namespaces apart.
// Values are JSON-serializable; a backend may store them in any encoding but must return a value equal to the one saved.

/** Environment variable that names the state store (`sqlite:<path>` or `memory:`); `stateStore.url` in the config beats it. */
export const STATE_URL_ENV = 'DOCKETSHIP_STATE_URL'

/** Cursor for `readAfter` that replays a log from its first retained entry. A cursor is an opaque string; callers use this constant, never a literal. */
export const LOG_FROM_START = '0'
/** Cursor for `readAfter` that returns only entries appended after the call started. */
export const LOG_ONLY_NEW = '$'

/**
 * Orders two cursors of one log: negative when `a` is older than `b`, 0 when equal, positive when newer. Both backends use ids of the form `<n>-<n>`
 * (a sequence number with a `-0` suffix); a cursor of any other shape sorts before every id.
 */
export function compareCursors(a: string, b: string): number {
  const parse = (cursor: string): [number, number] => {
    const [major, minor] = cursor.split('-')
    const m = Number(major)
    const n = Number(minor ?? 0)
    return Number.isFinite(m) && Number.isFinite(n) ? [m, n] : [-1, 0]
  }
  const [am, an] = parse(a)
  const [bm, bn] = parse(b)
  return am !== bm ? am - bm : an - bn
}

/** One value per key. */
export interface KeyValue {
  /** The JSON value saved under `key`; undefined when the key was never set, was deleted, or its claim expired. A saved null or false is returned as saved. */
  get(key: string): Promise<unknown>
  /** Saves `value` under `key`, replacing any earlier value and clearing its expiry. Visible to every later read from any client. */
  set(key: string, value: unknown): Promise<void>
  /** Removes `key`. False when it held nothing (an expired key holds nothing). */
  delete(key: string): Promise<boolean>
  /**
   * Saves `value` under `key` only when the key holds nothing, as one atomic step: of N concurrent claimers on one key exactly one gets true.
   * With `ttlMs` the key frees itself that many milliseconds later, so a claimer that crashed does not hold it forever.
   */
  setIfAbsent(key: string, value: unknown, ttlMs?: number): Promise<boolean>
}

/** Named collections of JSON records, each record keyed by a string id. */
export interface RecordSets {
  /** Saves each entry of `records` into `set`, replacing a record with the same id; does nothing for an empty record. Records not named stay untouched. */
  putRecords(set: string, records: Record<string, unknown>): Promise<void>
  /** Removes `ids` from `set`; returns how many of them existed. */
  deleteRecords(set: string, ids: string[]): Promise<number>
  /** The records for `ids`; an id that does not exist is absent from the result. An empty `ids` returns an empty record. */
  getRecords(set: string, ids: string[]): Promise<Record<string, unknown>>
  /** Every record of `set` by id; an empty record when the set does not exist. */
  getAllRecords(set: string): Promise<Record<string, unknown>>
}

/** An append-only log with a total order; readers resume from a cursor and may wait for news. */
export interface ChangeLog {
  /**
   * Appends `entry` (JSON) to `log` and returns its cursor. Cursors of one log increase in append order. With `maxLen` the log keeps at most about
   * that many newest entries (a backend may trim lazily); a reader behind the trim point skips the lost entries.
   */
  append(log: string, entry: unknown, maxLen?: number): Promise<string>
  /**
   * Entries appended after `cursor`, oldest first, at most `count` (`LOG_FROM_START` reads from the first retained entry, `LOG_ONLY_NEW` only entries
   * appended after the call). With `waitMs` and no entry ready, it waits up to that long and returns as soon as one arrives; on timeout it returns an
   * empty list. A wait must not block other calls on the same store. Each result's `cursor` is the cursor to pass to the next read.
   */
  readAfter(log: string, cursor: string, opts?: { waitMs?: number; count?: number }): Promise<Array<{ cursor: string; entry: unknown }>>
  /** The cursor of the newest entry in `log`; null when the log is empty or does not exist. */
  lastCursor(log: string): Promise<string | null>
  /** The cursor of the oldest entry still retained in `log`; null when the log is empty or does not exist. A reader whose cursor is older than this missed trimmed entries. */
  firstCursor(log: string): Promise<string | null>
}

/** docketship#1071: the `KeyValue` key of the store-wide counter `claimFenced` takes each epoch from. */
export const FENCE_EPOCH_KEY = 'fence:epoch'

/** docketship#1071: the value `claimFenced` saves under its key: the holder, the epoch the store granted it, and the `state` the last `writeFenced` saved. */
export interface FencedClaim {
  holder: string
  epoch: number
  /** docketship#2610: when the grant was made (epoch ms on the store's clock). A claim written before this field existed has none, and `claim-stuck` reads its age as unknown. `writeFenced` keeps it. */
  at?: number
  state?: unknown
}

/** Expiring ownership of a key by a named holder. A lease key is also a `KeyValue` key whose value is the holder. */
export interface Leases {
  /** Takes `key` for `holder` for `ttlMs` when nobody holds it, as one atomic step: of N concurrent claimers exactly one gets true. A lapsed lease counts as free. */
  claimLease(key: string, holder: string, ttlMs: number): Promise<boolean>
  /** Resets the expiry of `key` to `ttlMs` from now when `holder` still holds it, as one atomic step. False when the lease is missing, lapsed or held by another. */
  renewLease(key: string, holder: string, ttlMs: number): Promise<boolean>
  /** Frees `key` when `holder` holds it, as one atomic step. False when the lease is missing, lapsed or held by another. */
  releaseLease(key: string, holder: string): Promise<boolean>
  /**
   * docketship#1071: takes `key` for `holder` for `ttlMs` when nobody holds it, as one atomic step, and returns the fencing epoch of the grant:
   * the next value of the store-wide `FENCE_EPOCH_KEY` counter, so every grant on any key gets a higher epoch than every grant before it.
   * The key's value becomes a `FencedClaim`. Null when the key is held; a lapsed claim counts as free. Of N concurrent claimers exactly one gets an epoch.
   */
  claimFenced(key: string, holder: string, ttlMs: number): Promise<number | null>
  /** Saves `state` in the claim on `key` and resets its expiry to `ttlMs` from now, when the claim there carries `epoch`, as one atomic step. False for a stale epoch: the claim lapsed or a newer grant replaced it. */
  writeFenced(key: string, epoch: number, state: unknown, ttlMs: number): Promise<boolean>
  /** Frees `key` when its claim carries `epoch`, as one atomic step. False for a stale epoch. */
  releaseFenced(key: string, epoch: number): Promise<boolean>
}

/** docketship#2812: what a store holds, by name, for the command that copies one store into another. */
interface StoreInventory {
  /** Every live key. `ttlMs` is the time it has left when it expires (a lease, a claim), null when it does not. A key whose claim expired is not listed. */
  keys: Array<{ key: string; ttlMs: number | null }>
  /** Every record set that holds at least one record. */
  sets: string[]
  /** Every log that holds at least one entry. */
  logs: string[]
}

/** Bytes this store instance has moved, an estimate: payload sizes as serialized, not protocol or compression overhead. */
interface StoreTraffic {
  sentBytes: number
  receivedBytes: number
}

/** A backend: every interface above, plus a way to release it and to read its traffic. */
export interface StateStore extends KeyValue, RecordSets, ChangeLog, Leases {
  /** docketship#2812: the name of every key, record set and log in the store (a prefixed view lists its own prefix only, with the prefix removed). A scan of the whole store: for a copy or an audit, not for a request path. */
  inventory(): Promise<StoreInventory>
  /** Releases the connection or file handle and wakes any waiting read; the store is not used afterwards. */
  close(): Promise<void>
  /** Bytes written to and read from the backend since this store was created; an estimate, monotonically increasing. */
  traffic(): StoreTraffic
}
