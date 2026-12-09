// docketship#1040 (#960): the Start queue lives in the shared store's `start-queue` record set. The hub's launch verbs write and read it through the helpers below.
import { z } from 'zod'
import { ActionBodySchema } from '../core/action-request.js'
import type { SubjectKey } from '../core/model.js'
import type { StateStore } from '../state/state-store.js'
const QUEUE_LOG = 'start-queue:changes'
const QUEUE_LOG_MAX_LEN = 1000

const RecordSchema = z.object({ key: z.string().min(1), body: ActionBodySchema, enqueuedAt: z.number(), owner: z.string().min(1) })

/** One waiting press as the store holds it: `owner` is the holder id of the bridge that launches it. */
type Entry = z.infer<typeof RecordSchema>

/** The shared queue's record set; the hub reads it through a read-only view. */
export const START_QUEUE_SET = 'start-queue'

/** The subject keys of the presses in a `start-queue` record set, in launch order (oldest first; one stamp orders by key), as `ordered()` lists them. A record that fails its schema is skipped. */
export function queueKeysOf(records: Record<string, unknown>): SubjectKey[] {
  const entries: Entry[] = []
  for (const value of Object.values(records)) {
    const parsed = RecordSchema.safeParse(value)
    if (parsed.success) entries.push(parsed.data)
  }
  return entries.sort((a, b) => a.enqueuedAt - b.enqueuedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((entry) => entry.key)
}

/** Names one press in the queue's change log. */
export async function announceQueueChange(store: StateStore, key: string): Promise<void> {
  await store.append(QUEUE_LOG, { key }, QUEUE_LOG_MAX_LEN)
}

/** Writes a press record, owner and body as given. The bridge's `enqueue` and the hub's launch verbs (docketship#2231) both write this record. */
export const putQueuedPress = (store: StateStore, key: string, body: z.infer<typeof ActionBodySchema>, owner: string, enqueuedAt: number): Promise<void> =>
  store.putRecords(START_QUEUE_SET, { [key]: { key, body, enqueuedAt, owner } satisfies Entry }).then(() => undefined)

/** The body of the press queued for `key`, or undefined when none is queued or its record fails its schema. */
export async function queuedBodyOf(store: StateStore, key: string): Promise<z.infer<typeof ActionBodySchema> | undefined> {
  const parsed = RecordSchema.safeParse((await store.getRecords(START_QUEUE_SET, [key]))[key])
  return parsed.success ? parsed.data.body : undefined
}

/** Deletes a press's record. The bridge's `remove` and the hub's `:cancel` verb both run this. */
export const deleteQueuedPress = (store: StateStore, key: string): Promise<void> => store.deleteRecords(START_QUEUE_SET, [key]).then(() => undefined)

/** Sets a queued press's stamp, keeping its owner and body. Throws when the store holds no press for `key`. The bridge's `moveToTop` and the hub's `:move-to-top` verb both run this. */
export async function restampQueuedPress(store: StateStore, key: string, stamp: number): Promise<void> {
  const stored = RecordSchema.safeParse((await store.getRecords(START_QUEUE_SET, [key]))[key])
  if (!stored.success) throw new Error(`${key} is no longer queued in the shared store`)
  await store.putRecords(START_QUEUE_SET, { [key]: { ...stored.data, enqueuedAt: stamp } })
}

/** The stamp that sorts before every press in the store's records other than `key`'s, or null when `key` is not queued or already first. */
export function topStampOf(records: Record<string, unknown>, key: string): number | null {
  const entries: Entry[] = []
  for (const value of Object.values(records)) {
    const parsed = RecordSchema.safeParse(value)
    if (parsed.success) entries.push(parsed.data)
  }
  const first = entries.sort((a, b) => a.enqueuedAt - b.enqueuedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))[0]
  return first === undefined || first.key === key ? null : first.enqueuedAt - 1
}
