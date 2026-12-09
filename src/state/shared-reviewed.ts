// #2230: the PR rows the owner marked reviewed, as a shared record set. `reviewed.json` (src/state/reviewed-store.ts) held them per machine; the `reviewed` set holds
// `{ [PR row id]: { headSha, at } }` in the bridges' shared store, so the hub and every bridge show the same marks. The bridge passes its file as `file`, whose marks stay readable
// beside the set; the hub passes none. When the file and the set hold different marks for one PR row, the newer `at` wins (a mark with no time, from the old file format or a bare-sha record, is oldest).
// Reads are synchronous over a cache that `load` fills. `load` replaces the cache with the set, except for this reader's own marks that have not reached the store yet, and it reads the set only
// when its `recordver` counter moved (a store with no counter is read each time). `mark` and `prune` write the store in the background, and `flush` waits.
import type { ReviewedStore } from './reviewed-store.js'
import type { StateStore } from './state-store.js'

const SET = 'reviewed'
/** The bridges' change log: each write to a shared set names its record here, so the other bridges reload it. */
const CHANGES_LOG = 'ledger:changes'
const CHANGES_MAX_LEN = 5000

interface Mark {
  sha: string
  /** ISO time of the mark; null for a mark that carries none. */
  at: string | null
}

export interface SharedReviewed extends Pick<ReviewedStore, 'get' | 'has' | 'mark' | 'prune'> {
  /** Replaces the cache with the shared set, keeping this reader's own marks that are not written yet. A no-op while the set's `recordver` has not moved. */
  load(): Promise<void>
  /** Moves whenever a mark is added, changed or dropped (by this reader or by a `load` that found a different one); a rows stamp reads it. */
  version(): number
  /** Resolves once every write `mark` and `prune` started has reached the store; rejects with the first write error since the last flush. */
  flush(): Promise<void>
}

export interface SharedReviewedOptions {
  store: StateStore
  /** The bridge's own file; its marks stay readable and each `mark` is written to it too. */
  file?: ReviewedStore
  /** The clock a mark's time comes from. */
  now: () => Date
  warn?: (message: string) => void
}

const newer = (a: Mark | undefined, b: Mark | undefined): Mark | undefined => {
  if (a === undefined) return b
  if (b === undefined) return a
  return (b.at ?? '') > (a.at ?? '') ? b : a
}

const markOf = (value: unknown): Mark | null => {
  if (typeof value === 'string') return { sha: value, at: null }
  if (typeof value === 'object' && value !== null && 'headSha' in value && typeof value.headSha === 'string') return { sha: value.headSha, at: 'at' in value && typeof value.at === 'string' ? value.at : null }
  return null
}

export function createSharedReviewed({ store, file, now, warn = () => undefined }: SharedReviewedOptions): SharedReviewed {
  let cache = new Map<string, Mark>()
  /** This reader's marks that the store has not confirmed, by key; a load keeps them over the set's. */
  const pending = new Map<string, Mark>()
  let seenVersion: number | null = null
  let queue: Promise<void> = Promise.resolve()
  let failure: unknown
  let version = 0

  const enqueue = (write: () => Promise<void>): void => {
    queue = queue.then(write).catch((error: unknown) => {
      failure ??= error
      warn(`reviewed: shared write failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  const markFor = (key: string): Mark | undefined => {
    const own = cache.get(key)
    const stored = file?.entry(key)
    return newer(stored === undefined ? undefined : { sha: stored.sha, at: stored.at }, own)
  }
  const get = (key: string): string | undefined => markFor(key)?.sha

  return {
    get,
    has: (key, headSha) => get(key) === headSha,
    mark(key, headSha) {
      const mark: Mark = { sha: headSha, at: now().toISOString() }
      cache.set(key, mark)
      pending.set(key, mark)
      file?.markAt(key, headSha, mark.at ?? '')
      version += 1
      enqueue(async () => {
        await store.putRecords(SET, { [key]: { headSha: mark.sha, at: mark.at } })
        await store.append(CHANGES_LOG, { set: SET, id: key }, CHANGES_MAX_LEN)
        if (pending.get(key) === mark) pending.delete(key)
      })
    },
    prune(liveKeys) {
      file?.prune(liveKeys)
      const dropped = [...cache.keys()].filter((key) => !liveKeys.has(key))
      if (dropped.length === 0) return
      for (const key of dropped) {
        cache.delete(key)
        pending.delete(key)
      }
      version += 1
      enqueue(async () => {
        await store.deleteRecords(SET, dropped)
        for (const id of dropped) await store.append(CHANGES_LOG, { set: SET, id }, CHANGES_MAX_LEN)
      })
    },
    version: () => version,
    async load() {
      // The counter is read before the set, so a write between the two reads is seen at the next load.
      const counter = await store.get('recordver:reviewed')
      if (typeof counter === 'number' && counter === seenVersion) return
      const next = new Map<string, Mark>()
      for (const [key, value] of Object.entries(await store.getAllRecords(SET))) {
        const mark = markOf(value)
        if (mark === null) warn(`reviewed: shared record ${key} skipped: not a head sha`)
        else next.set(key, mark)
      }
      for (const [key, mark] of pending) next.set(key, mark)
      const changed = next.size !== cache.size || [...next].some(([key, mark]) => cache.get(key)?.sha !== mark.sha || cache.get(key)?.at !== mark.at)
      cache = next
      seenVersion = typeof counter === 'number' ? counter : null
      if (changed) version += 1
    },
    async flush() {
      await queue
      if (failure !== undefined) {
        const error = failure
        failure = undefined
        throw error
      }
    },
  }
}
