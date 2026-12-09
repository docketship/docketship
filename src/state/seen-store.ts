import { z } from 'zod'
import { SEEN_KINDS, emptySeen, type SeenKind, type SeenSnapshot } from '../page/seen-model.js'
import { ports } from '../ports/index.js'
import type { FollowedRecords } from './followed-records.js'

/** #896: how long a new-marker entry survives; every write deletes older ones. Acks never expire: a row unchanged for a month would read NEW again. */
const SEEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** reqts/shared-state-consolidation.md section 3: the state store record set holding every viewer's seen entries. */
export const SEEN_SET = 'seen'
const SeenRecordSchema = z.object({ value: z.string(), at: z.string() })
const IdSchema = z.tuple([z.string(), z.string(), z.string()])
const idOf = (viewer: string, kind: SeenKind, key: string): string => JSON.stringify([viewer, kind, key])

/** #896: what each viewer has acknowledged and cleared, in the `seen` record set of the bridge's state store. */
export interface SeenStore {
  read(viewer: string): SeenSnapshot
  /** Sets the keys in `entries` to their value and deletes the keys set to null. Keys not named are untouched. */
  write(viewer: string, kind: SeenKind, entries: Record<string, string | null>): void
  /** True when `viewer` has any row; the first read of a viewer with none imports the old preference keys. */
  has(viewer: string): boolean
}

/** Each stored entry with its parsed id; a record with an unreadable id or value is skipped. */
function* seenEntries(records: FollowedRecords): Generator<{ id: string; viewer: string; kind: string; key: string; value: string; at: string }> {
  for (const [id, raw] of records.entries()) {
    let parts: unknown
    try {
      parts = JSON.parse(id)
    } catch {
      continue
    }
    const ids = IdSchema.safeParse(parts)
    const record = SeenRecordSchema.safeParse(raw)
    if (!ids.success || !record.success) continue
    const [viewer, kind, key] = ids.data
    yield { id, viewer, kind, key, ...record.data }
  }
}

export function createSeenStore(records: FollowedRecords, now: () => string = () => new Date(ports().clock.now()).toISOString()): SeenStore {
  return {
    read(viewer) {
      const seen = emptySeen()
      for (const entry of seenEntries(records)) {
        if (entry.viewer !== viewer) continue
        const kind = SEEN_KINDS.find((k) => k === entry.kind)
        if (kind !== undefined) seen[kind][entry.key] = entry.value
      }
      return seen
    },
    write(viewer, kind, entries) {
      const at = now()
      const put: Record<string, unknown> = {}
      const del: string[] = []
      for (const [key, value] of Object.entries(entries)) {
        if (value === null) del.push(idOf(viewer, kind, key))
        else put[idOf(viewer, kind, key)] = { value, at }
      }
      const cutoff = new Date(new Date(at).getTime() - SEEN_MAX_AGE_MS).toISOString()
      for (const entry of seenEntries(records)) if (entry.kind !== 'ack' && entry.at < cutoff && !(entry.id in put)) del.push(entry.id)
      records.put(put)
      records.delete(del)
    },
    has(viewer) {
      for (const entry of seenEntries(records)) if (entry.viewer === viewer) return true
      return false
    },
  }
}

