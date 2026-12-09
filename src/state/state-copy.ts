// docketship#2812 (epic #2591, #2634): copies every key, record set and log of one state store into another, so the hub can boot on a `sqlite:` store with the old store stopped.
// It reads through the `StateStore` interface only (`inventory` names what exists), so any pair of backends works. A second run writes nothing when the source has not changed.
// The copy never deletes: a record the target holds and the source lacks stays.
import { isDeepStrictEqual } from 'node:util'
import { FENCE_EPOCH_KEY, LOG_FROM_START, type StateStore } from './state-store.js'

/** Records written per `putRecords` call, so one call stays a modest SQLite transaction. */
const RECORD_BATCH = 500
/** Entries read per `readAfter` call. */
const LOG_PAGE = 1000

export interface CopyReport {
  /** Keys read from the source (an expired one is not counted), and likewise for the rest of this block. */
  keys: number
  /** Record sets with at least one record. */
  sets: number
  logs: number
  records: number
  entries: number
  /** What changed in the target: zero on a second run over an unchanged source. */
  written: { keys: number; records: number; entries: number }
}

async function readLog(store: StateStore, log: string): Promise<unknown[]> {
  const entries: unknown[] = []
  let cursor = LOG_FROM_START
  for (;;) {
    const page = await store.readAfter(log, cursor, { count: LOG_PAGE })
    if (page.length === 0) return entries
    for (const item of page) entries.push(item.entry)
    cursor = page[page.length - 1]?.cursor ?? cursor
  }
}

/**
 * How many entries at the end of `held` equal the start of `incoming`, the most that can be: the copy appends what comes after them. A source that trimmed its oldest
 * entries since the last run still starts inside what the target holds, and a source that gained entries continues from the target's last one.
 */
function overlapOf(held: readonly string[], incoming: readonly string[]): number {
  for (let k = Math.min(held.length, incoming.length); k > 0; k--) {
    const start = held.length - k
    let same = true
    for (let i = 0; i < k && same; i++) same = held[start + i] === incoming[i]
    if (same) return k
  }
  return 0
}

export async function copyState(source: StateStore, target: StateStore): Promise<CopyReport> {
  const report: CopyReport = { keys: 0, sets: 0, logs: 0, records: 0, entries: 0, written: { keys: 0, records: 0, entries: 0 } }
  const found = await source.inventory()

  for (const { key, ttlMs } of found.keys) {
    if (ttlMs !== null && ttlMs <= 0) continue
    const value = await source.get(key)
    // A key that expired or was deleted between the listing and the read is gone.
    if (value === undefined) continue
    report.keys++
    if (ttlMs !== null) {
      // A lease or claim keeps the time it has left. A live one in the target belongs to whoever holds it there, so it stays.
      if ((await target.get(key)) !== undefined) continue
      if (await target.setIfAbsent(key, value, ttlMs)) report.written.keys++
      continue
    }
    const held = await target.get(key)
    if (isDeepStrictEqual(held, value)) continue
    // The fence counter only grows: a target that has already granted a higher epoch keeps it.
    if (key === FENCE_EPOCH_KEY && typeof held === 'number' && typeof value === 'number' && held > value) continue
    await target.set(key, value)
    report.written.keys++
  }

  for (const set of found.sets) {
    const records = await source.getAllRecords(set)
    const ids = Object.keys(records)
    if (ids.length === 0) continue
    report.sets++
    report.records += ids.length
    const held = await target.getAllRecords(set)
    const changed = ids.filter((id) => !(Object.hasOwn(held, id) && isDeepStrictEqual(held[id], records[id])))
    for (let at = 0; at < changed.length; at += RECORD_BATCH) {
      await target.putRecords(set, Object.fromEntries(changed.slice(at, at + RECORD_BATCH).map((id) => [id, records[id]])))
    }
    report.written.records += changed.length
  }

  for (const log of found.logs) {
    const incoming = await readLog(source, log)
    if (incoming.length === 0) continue
    report.logs++
    report.entries += incoming.length
    const held = await readLog(target, log)
    const overlap = overlapOf(held.map((entry) => JSON.stringify(entry)), incoming.map((entry) => JSON.stringify(entry)))
    for (const entry of incoming.slice(overlap)) await target.append(log, entry)
    report.written.entries += incoming.length - overlap
  }
  return report
}
