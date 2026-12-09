// docketship#2633 (reqts/hub-event-derive.md rule 6): the settle and message resend loops read the pending automation records from an index the writers keep,
// so a pass visits the few records still waiting and not every record the set ever held.
//
// The index is the record set `automation-pending`: one entry per command id whose `automation` record is `pending`. A writer saves the index entry before it
// saves a pending record, and removes the entry after it saves a sent or dropped one, so a crash between the two steps leaves a stale entry (the reader skips and
// clears it) and never a pending record with no entry. A store whose `automation` set an older writer filled has no `automation-pending:built` marker; the first
// read scans the set once, fills the index and sets the marker.
import { AutomationRecordSchema, type AutomationRecord } from '../core/model.js'
import type { StateStore } from './state-store.js'

const AUTOMATION_SET = 'automation'
const PENDING_SET = 'automation-pending'
const BUILT_KEY = 'automation-pending:built'

type Writable = Pick<StateStore, 'putRecords' | 'deleteRecords'>
type Readable = Pick<StateStore, 'getRecords' | 'getAllRecords' | 'get'>

const isPending = (value: unknown): boolean => typeof value === 'object' && value !== null && 'status' in value && value.status === 'pending'

/** Saves `records` into the `automation` set and keeps the pending index in step with their statuses. */
export async function putAutomationRecords(store: Writable, records: Record<string, unknown>): Promise<void> {
  const ids = Object.keys(records)
  const pending = ids.filter((id) => isPending(records[id]))
  const settled = ids.filter((id) => !isPending(records[id]))
  if (pending.length > 0) await store.putRecords(PENDING_SET, Object.fromEntries(pending.map((id) => [id, 1])))
  await store.putRecords(AUTOMATION_SET, records)
  if (settled.length > 0) await store.deleteRecords(PENDING_SET, settled)
}

/** Fills the index from the whole `automation` set and sets the marker. One scan; every later read uses the index. */
async function build(store: Readable & Writable & Pick<StateStore, 'set'>): Promise<void> {
  const all = await store.getAllRecords(AUTOMATION_SET)
  const pending = Object.keys(all).filter((id) => isPending(all[id]))
  if (pending.length > 0) await store.putRecords(PENDING_SET, Object.fromEntries(pending.map((id) => [id, 1])))
  await store.set(BUILT_KEY, true)
}

/** The `pending` automation records, each carrying its command id. A record whose index entry is stale (gone, or no longer pending) is left out and its entry removed. */
export async function readPendingAutomation(store: Readable & Writable & Pick<StateStore, 'set'>, options: { rescan?: boolean } = {}): Promise<AutomationRecord[]> {
  // `rescan` is a reader's first read after it starts: an older writer that kept no index may have saved a pending record since the marker was set.
  if (options.rescan === true || (await store.get(BUILT_KEY)) !== true) await build(store)
  const ids = Object.keys(await store.getAllRecords(PENDING_SET))
  if (ids.length === 0) return []
  const found = await store.getRecords(AUTOMATION_SET, ids)
  const pending: AutomationRecord[] = []
  const stale: string[] = []
  for (const id of ids) {
    const parsed = AutomationRecordSchema.safeParse(found[id])
    if (parsed.success && parsed.data.status === 'pending') pending.push({ ...parsed.data, commandId: id })
    else stale.push(id)
  }
  if (stale.length > 0) await store.deleteRecords(PENDING_SET, stale)
  return pending
}
