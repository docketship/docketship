// reqts/shared-state-consolidation.md section 3: one record set of the state store, held in memory so a synchronous store reads it, written through
// to the store, and kept in step with every other bridge by following the set's change log. Each picker.db table that moves to the store sits on one.
import { z } from 'zod'
import { BLOCK_MS, fellBehindTrim, RELOAD_DELAY_MS, reloadWithBackoff } from './follow-log.js'
import { LOG_FROM_START, type StateStore } from './state-store.js'
import { errorMessage } from '../util/errors.js'

const LOG_MAX_LEN = 1000
const ChangeSchema = z.object({ put: z.array(z.string()), del: z.array(z.string()) })

export interface FollowedRecordsDeps {
  store: StateStore
  /** The record set; its change log is `<set>:changes`. */
  set: string
  warn(message: string): void
  /** Called after a change another bridge made reaches the local copy. */
  onChange?(): void
  /** How long a read of the change log waits for news; default 5000 ms. */
  waitMs?: number
  /** First wait before a reload after a failed read; doubles up to 30 s. Default 2000 ms. */
  reloadDelayMs?: number
}

export interface FollowedRecords {
  /** The local copy: every record the store held at the last load, plus the changes followed and written since. */
  entries(): ReadonlyMap<string, unknown>
  /** Sets the records locally at once and writes them to the store in order after every earlier write. A failed write warns and keeps the local value. */
  put(records: Record<string, unknown>): void
  /** Removes the records locally at once and from the store in order. */
  delete(ids: readonly string[]): void
  /** Loads the set and starts following its log. A failed load leaves the copy empty and retries in the background. */
  start(): Promise<void>
  /** Resolves once every write made so far has reached the store or failed. */
  flush(): Promise<void>
  stop(): Promise<void>
}

export function createFollowedRecords(deps: FollowedRecordsDeps): FollowedRecords {
  const { store, set, warn } = deps
  const log = `${set}:changes`
  const waitMs = deps.waitMs ?? BLOCK_MS
  const reloadDelayMs = deps.reloadDelayMs ?? RELOAD_DELAY_MS
  const local = new Map<string, unknown>()
  /** Ids with a local write not yet in the store: a reload or a followed change leaves them alone, so it cannot undo the write. */
  const pending = new Map<string, number>()
  let chain: Promise<void> = Promise.resolve()
  let cursor = LOG_FROM_START
  let stopped = false

  const enqueue = (ids: readonly string[], write: () => Promise<unknown>, entry: { put: string[]; del: string[] }): void => {
    for (const id of ids) pending.set(id, (pending.get(id) ?? 0) + 1)
    chain = chain.then(async () => {
      try {
        await write()
        await store.append(log, entry, LOG_MAX_LEN)
      } catch (err) {
        warn(`[${set}] writing ${ids.length} record(s) to the state store failed: ${errorMessage(err)}`)
      } finally {
        for (const id of ids) {
          const left = (pending.get(id) ?? 1) - 1
          if (left === 0) pending.delete(id)
          else pending.set(id, left)
        }
      }
    })
  }

  const apply = (ids: readonly string[], records: Record<string, unknown>): boolean => {
    let changed = false
    for (const id of ids) {
      if (pending.has(id)) continue
      if (id in records) {
        local.set(id, records[id])
        changed = true
      } else if (local.delete(id)) changed = true
    }
    return changed
  }

  const load = async (): Promise<void> => {
    const tip = (await store.lastCursor(log)) ?? LOG_FROM_START
    const records = await store.getAllRecords(set) // state-key: seen
    apply([...new Set([...local.keys(), ...Object.keys(records)])], records)
    cursor = tip
  }

  const reloadUntilLoaded = (): Promise<void> =>
    reloadWithBackoff({
      delayMs: reloadDelayMs,
      stopped: () => stopped,
      attempt: async () => {
        await load()
        deps.onChange?.()
      },
      onFailure: (err, retryInMs) => warn(`[${set}] reload failed: ${errorMessage(err)}, retrying in ${retryInMs / 1000} s`),
    })

  const loop = async (): Promise<void> => {
    while (!stopped) {
      try {
        const news = await store.readAfter(log, cursor, { waitMs })
        if (stopped) return
        if (news.length > 0 && (await fellBehindTrim(store, log, cursor))) {
          warn(`[${set}] ${log} was trimmed past cursor ${cursor}, reloading`)
          await load()
          deps.onChange?.()
          continue
        }
        const ids = new Set<string>()
        for (const { cursor: next, entry } of news) {
          const parsed = ChangeSchema.safeParse(entry)
          if (parsed.success) for (const id of [...parsed.data.put, ...parsed.data.del]) ids.add(id)
          else warn(`[${set}] ${log} entry ${next} skipped: ${parsed.error.message.slice(0, 200)}`)
          cursor = next
        }
        if (ids.size > 0 && apply([...ids], await store.getRecords(set, [...ids]))) deps.onChange?.() // state-key: seen
      } catch (err) {
        if (stopped) return
        warn(`[${set}] ${log} read failed: ${errorMessage(err)}, reloading in ${reloadDelayMs / 1000} s`)
        await reloadUntilLoaded()
      }
    }
  }

  const flush = async (): Promise<void> => {
    let last: Promise<void>
    do {
      last = chain
      await last
    } while (last !== chain)
  }

  return {
    entries: () => local,
    put(records) {
      const ids = Object.keys(records)
      if (ids.length === 0) return
      for (const id of ids) local.set(id, records[id])
      enqueue(ids, () => store.putRecords(set, records), { put: ids, del: [] }) // state-key: seen
    },
    delete(ids) {
      const gone = ids.filter((id) => local.delete(id))
      if (gone.length === 0) return
      enqueue(gone, () => store.deleteRecords(set, gone), { put: [], del: gone }) // state-key: seen
    },
    async start() {
      try {
        await load()
      } catch (err) {
        warn(`[${set}] first load failed: ${errorMessage(err)}`)
        void reloadUntilLoaded()
      }
      void loop()
    },
    flush,
    async stop() {
      stopped = true
      await flush()
    },
  }
}
