// #2112 (reqts/hub-rows-read.md story 4): the row log's entries live in the shared state store, so both bridges and the hub read one log.
// Storage: one change-log stream per subject and layer, `rowlog:<layer>:<subject>`, trimmed to `ROW_LOG_CAP` entries (the cap picker.db applies per
// subject, kind and layer; a layer has one kind). `append` is atomic, so two bridges writing one subject never overwrite each other.
// Writers: an `action` entry is written by the bridge that served the press, an `automation` entry by the bridge that ran the step, and a `core`
// transition by whichever bridge derives it first (a 60-second claim on the transition's content makes the second bridge skip it).
// #2132: the store holds the whole log; picker.db keeps no copy. Beside the streams, four record sets carry what a bridge needs without scanning a stream:
// the last core snapshot per subject (so a restart logs no phantom change), the newest entry per subject and automation rule (the skipped-step dedupe),
// each subject's last core transition time, and an index of every subject with entries (so an audit can enumerate them). Each host keeps a stream of
// its accepted autostarts, which the thread limit counts.
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { LOG_FROM_START, type StateStore } from '../../../../src/state/state-store.js'
import { errorMessage } from '../../../../src/util/errors.js'

/** Each subject keeps its newest transitions, its newest action attempts and its newest automation attempts up to this many each (a guess: several days of a busy row). */
export const ROW_LOG_CAP = 500

type RowLogLayer = 'core' | 'action' | 'automation'

export interface RowLogEntry {
  id: number
  at: string
  kind: 'transition' | 'attempt'
  layer: RowLogLayer
  entry: Record<string, unknown>
}

const LAYERS = ['core', 'action', 'automation'] as const
/** How long a claimed transition stays claimed: a second bridge deriving the same change within this window does not write it again. */
const TRANSITION_CLAIM_MS = 60_000

const StoredEntrySchema = z.object({
  at: z.string(),
  kind: z.enum(['transition', 'attempt']),
  layer: z.enum(LAYERS),
  entry: z.record(z.string(), z.unknown()),
})
type SharedEntry = z.infer<typeof StoredEntrySchema>

const streamOf = (layer: string, subject: string): string => `rowlog:${layer}:${subject}`

/** Record set: the last core snapshot seen per subject. */
export const ROW_LOG_SNAPSHOT_SET = 'rowlog-snapshots'
/** Record set: the newest automation entry per subject and rule, id `<subject>\u0000<rule>`. */
export const ROW_LOG_AUTOMATION_SET = 'rowlog-automation-last'
/** Record set: each subject's newest core transition time. */
export const ROW_LOG_TRANSITION_SET = 'rowlog-last-transition'
/** Record set: every subject that has entries, id the subject, value the time of its first entry written by the bridge that indexed it. */
export const ROW_LOG_SUBJECT_SET = 'rowlog-subjects'
/** The stream of one host's accepted autostart `start` presses. */
const autostartStreamOf = (host: string): string => `rowlog-autostarts:${host}`

/** The times of this host's accepted autostarts the stream still holds, oldest first (at most `count`). */
export async function readRowLogAutostarts(store: Pick<StateStore, 'readAfter'>, host: string, count: number): Promise<string[]> {
  const items = await store.readAfter(autostartStreamOf(host), LOG_FROM_START, { count })
  return items.flatMap((item) => {
    const at = typeof item.entry === 'object' && item.entry !== null ? (item.entry as { at?: unknown }).at : undefined
    return typeof at === 'string' ? [at] : []
  })
}

/** Records one accepted autostart of `host` at `at`; the stream keeps about the newest `keep`. */
export async function appendRowLogAutostart(store: Pick<StateStore, 'append'>, host: string, at: string, keep: number): Promise<void> {
  await store.append(autostartStreamOf(host), { at }, keep)
}

/** The subject's entries across the three layers, oldest first by `at`, then layer, then stream order; `id` is the 1-based position in that order. */
export async function readSharedRowLog(store: Pick<StateStore, 'readAfter'>, subject: string, warn: (message: string) => void = () => undefined, layersToRead: readonly (typeof LAYERS)[number][] = LAYERS): Promise<RowLogEntry[]> {
  // `append` trims with `MAXLEN ~`, which can keep more than the cap, so each layer reads up to twice the cap and keeps its newest ROW_LOG_CAP entries.
  const layers = await Promise.all(layersToRead.map((layer) => store.readAfter(streamOf(layer, subject), LOG_FROM_START, { count: ROW_LOG_CAP * 2 })))
  const found: Array<SharedEntry & { order: number }> = []
  layers.forEach((all, layerIndex) => {
    const layer = layersToRead[layerIndex]
    all.slice(-ROW_LOG_CAP).forEach((item, index) => {
      const parsed = StoredEntrySchema.safeParse(item.entry)
      if (parsed.success) found.push({ ...parsed.data, order: layerIndex * (ROW_LOG_CAP + 1) + index })
      else warn(`row log: an entry of ${subject} in the ${layer} stream is not a row log entry and was skipped`)
    })
  })
  found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order))
  // `id` is the position in this read only: an entry with an earlier `at` or a trim shifts it.
  return found.map(({ order: _order, ...entry }, index) => ({ id: index + 1, ...entry }))
}

/** Every subject that has row log entries, from the subject index. */
async function readRowLogSubjects(store: Pick<StateStore, 'getAllRecords'>): Promise<string[]> {
  return Object.keys(await store.getAllRecords(ROW_LOG_SUBJECT_SET)).sort()
}

/**
 * Each entry of every subject at or after `since` and before `until` (ISO times, both optional), with the subject it belongs to, oldest first.
 * #4191: with `latest`, each subject keeps only its newest entry of each layer.
 */
export async function readAllSharedRowLog(
  store: Pick<StateStore, 'readAfter' | 'getAllRecords'>,
  opts: { since?: string; until?: string; subjectPrefix?: string; layers?: readonly (typeof LAYERS)[number][]; latest?: boolean; warn?: (message: string) => void } = {},
): Promise<Array<{ subject: string; entry: RowLogEntry }>> {
  const subjects = (await readRowLogSubjects(store)).filter((subject) => opts.subjectPrefix === undefined || subject.startsWith(opts.subjectPrefix))
  const found: Array<{ subject: string; entry: RowLogEntry }> = []
  // A few subjects at a time: each read is three stream reads.
  for (let i = 0; i < subjects.length; i += 8) {
    const chunk = subjects.slice(i, i + 8)
    const reads = await Promise.all(chunk.map((subject) => readSharedRowLog(store, subject, opts.warn, opts.layers)))
    reads.forEach((entries, index) => {
      const newest = new Map<string, RowLogEntry>()
      for (const entry of entries) {
        if ((opts.since !== undefined && entry.at < opts.since) || (opts.until !== undefined && entry.at >= opts.until)) continue
        if (opts.latest === true) newest.set(entry.layer, entry)
        else found.push({ subject: chunk[index] as string, entry })
      }
      for (const entry of newest.values()) found.push({ subject: chunk[index] as string, entry })
    })
  }
  return found.sort((a, b) => (a.entry.at < b.entry.at ? -1 : a.entry.at > b.entry.at ? 1 : 0))
}

/**
 * #2204: moves the row log of every subject that names the renamed repo `from` to the same subject under `to`. `renamedSubject` gives the new subject, or
 * null for a subject of another repo. Each stream's entries are appended to the new subject's stream as they are (the subject is in the stream name, not
 * in an entry), then the subject index names the new subject instead of the old one. A stream cannot be deleted through `StateStore`, so the old streams
 * stay but no index names them. An entry already under the new subject stays, and a read orders the two by `at`. Returns how many subjects moved.
 */
export async function renameRowLogSubjects(
  store: Pick<StateStore, 'readAfter' | 'append' | 'getAllRecords' | 'putRecords' | 'deleteRecords'>,
  renamedSubject: (subject: string) => string | null,
  warn: (message: string) => void,
): Promise<number> {
  const indexed = await store.getAllRecords(ROW_LOG_SUBJECT_SET)
  let moved = 0
  for (const [subject, at] of Object.entries(indexed)) {
    const next = renamedSubject(subject)
    if (next === null) continue
    try {
      for (const layer of LAYERS) {
        const entries = await store.readAfter(streamOf(layer, subject), LOG_FROM_START, { count: ROW_LOG_CAP * 2 })
        for (const { entry } of entries.slice(-ROW_LOG_CAP)) await store.append(streamOf(layer, next), entry, ROW_LOG_CAP)
      }
      await store.putRecords(ROW_LOG_SUBJECT_SET, { [next]: indexed[next] ?? at })
      await store.deleteRecords(ROW_LOG_SUBJECT_SET, [subject])
      moved += 1
    } catch (error) {
      warn(`row log: ${subject} not moved to ${next}: ${errorMessage(error)}`)
    }
  }
  return moved
}

export interface SharedRowLog {
  /** Queues the entry for the shared store, in order after every earlier append; a failed write warns and does not throw. */
  append(subject: string, entry: SharedEntry): void
  /** Queues `work` in order after every earlier append; a failed `work` warns and does not throw. */
  enqueue(work: () => Promise<unknown>): void
  /** STL-12: `enqueue` that ignores the queue limit. A derive's closing saves (snapshots, transition times) stay queued when its entries have filled the queue, so a restart never re-logs rows whose entries were written. */
  enqueueReserved(work: () => Promise<unknown>): void
  /** Resolves once every append queued so far has reached the store or failed. */
  flush(): Promise<void>
  read(subject: string): Promise<RowLogEntry[]>
}

interface SharedRowLogDeps {
  store: StateStore
  warn(message: string): void
  /** Names the writer in each transition claim. A claim held by this name does not stop a write, so one bridge's quick flips A -> B -> A -> B all land; only another bridge's claim does. */
  claimant?: string
}

/** Appends waiting for the store at most; past it a new entry is dropped, so a store outage cannot grow the bridge's heap. */
export const SHARED_ROW_LOG_QUEUE_MAX = 1000

export function createSharedRowLog({ store, warn, claimant }: SharedRowLogDeps): SharedRowLog {
  let chain: Promise<void> = Promise.resolve()
  let queued = 0
  // Entries dropped or failed since the last good write; the first one warns, the next good write reports the count.
  let missed = 0
  const miss = (message: string): void => {
    if (missed === 0) warn(message)
    missed += 1
  }
  const write = async (subject: string, item: SharedEntry): Promise<void> => {
    let digest: string | null = null
    if (item.kind === 'transition') {
      // STL-3: `window` and `cause` are per writer (its own clock and the events it noted), so the claim covers the change itself, not them.
      const { window: _window, cause: _cause, ...change } = item.entry
      digest = createHash('sha256').update(JSON.stringify([subject, item.layer, change])).digest('hex')
      const claimKey = `rowlog:claim:${digest}`
      if (!(await store.setIfAbsent(claimKey, claimant ?? item.at, TRANSITION_CLAIM_MS))) {
        if (claimant === undefined || (await store.get(claimKey)) !== claimant) return
      }
    }
    try {
      await store.append(streamOf(item.layer, subject), item, ROW_LOG_CAP)
    } catch (error) {
      // A failed append frees its claim, so another bridge that derived the same transition can still write it.
      if (digest !== null) await store.delete(`rowlog:claim:${digest}`).catch(() => undefined)
      throw error
    }
    if (missed > 0) warn(`row log: the shared store took entries again after ${missed} were not written`)
    missed = 0
  }
  const run = (work: () => Promise<unknown>): void => {
    queued += 1
    chain = chain
      .then(work)
      .then(() => undefined, (error: unknown) => miss(`row log: entries are not reaching the shared store: ${errorMessage(error)}`))
      .finally(() => {
        queued -= 1
      })
  }
  return {
    append(subject, item) {
      if (queued >= SHARED_ROW_LOG_QUEUE_MAX) {
        miss(`row log: ${SHARED_ROW_LOG_QUEUE_MAX} entries wait for the shared store; new entries are dropped until it answers`)
        return
      }
      queued += 1
      chain = chain
        .then(() => write(subject, item))
        .catch((error: unknown) => miss(`row log: entries are not reaching the shared store: ${errorMessage(error)}`))
        .finally(() => {
          queued -= 1
        })
    },
    enqueue(work) {
      if (queued >= SHARED_ROW_LOG_QUEUE_MAX) {
        miss(`row log: ${SHARED_ROW_LOG_QUEUE_MAX} entries wait for the shared store; new entries are dropped until it answers`)
        return
      }
      run(work)
    },
    enqueueReserved: (work) => run(work),
    flush: () => chain,
    read: (subject) => readSharedRowLog(store, subject, warn),
  }
}
