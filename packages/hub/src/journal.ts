// docketship#2336 (reqts/thread-replay.md, story 2): the hub's event journal. Each event records what a decision saw (`inputs`), what it produced (`output`), what happened (`outcome`),
// how long it took and which cause it belongs to. Every event goes to a per-thread stream and a global stream in the hub's store, both capped, and each finished UTC day of the
// global stream is written to `<day>.jsonl` on the hub's disk so history outlives the caps. Events carry message ids and digests, never message bodies.
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JournalEventSchema } from './journal-event.ts'
import type { JournalEvent } from './journal-event.ts'
import { LOG_FROM_START, type StateStore } from '../../../src/state/state-store.ts'

export const GLOBAL_STREAM = 'journal:global'
export const threadStream = (threadId: string): string => `journal:thread:${threadId}`

/** Newest events kept in one thread's stream. */
const DEFAULT_THREAD_CAP = 2_000
/** Newest events kept in the global stream. The archive holds every day that finished while its events were still in the stream. */
const DEFAULT_GLOBAL_CAP = 50_000

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
const READ_PAGE = 1_000

export { JournalEventSchema }

export type { JournalEvent }

/** An event as a writer gives it: the journal mints `eventId`, and `causeId` defaults to the event's own id. */
export type JournalEventInput = Omit<JournalEvent, 'eventId' | 'causeId'> & { eventId?: string; causeId?: string }

export class JournalRejectedError extends Error {
  constructor(readonly issues: string) {
    super(`journal event rejected: ${issues}`)
    this.name = 'JournalRejectedError'
  }
}

/** The archive's files on disk, one per day. */
export interface JournalFiles {
  /** The text of `<day>.jsonl`; null when the day has no file. */
  read(day: string): Promise<string | null>
  /** Replaces `<day>.jsonl` with `text` as one step, so a reader never sees half a file. */
  write(day: string, text: string): Promise<void>
  /** Every day that has a file, oldest first. */
  days(): Promise<string[]>
}

export function createNodeJournalFiles(dir: string): JournalFiles {
  const pathOf = (day: string): string => join(dir, `${day}.jsonl`)
  return {
    async read(day) {
      try {
        return await readFile(pathOf(day), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    async write(day, text) {
      await mkdir(dir, { recursive: true })
      const temp = `${pathOf(day)}.tmp`
      await writeFile(temp, text)
      await rename(temp, pathOf(day))
    },
    async days() {
      try {
        return (await readdir(dir)).flatMap((name) => (name.endsWith('.jsonl') && DAY.test(name.slice(0, -6)) ? [name.slice(0, -6)] : [])).sort()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
    },
  }
}

interface ArchivedDay {
  day: string
  events: number
}

export interface JournalDeps {
  store: StateStore
  files: JournalFiles
  now: () => Date
  newId: () => string
  threadCap?: number | undefined
  globalCap?: number | undefined
}

export interface Journal {
  /** Validates `input`, then appends the event to its thread's stream and to the global stream. A rejected event writes to neither. */
  append(input: JournalEventInput): Promise<JournalEvent>
  /** An input for the event `parent` caused: same thread, subject and cause id, a new event. `over` sets what differs. */
  effectOf(parent: JournalEvent, over: Pick<JournalEventInput, 'kind' | 'source' | 'outcome'> & Partial<JournalEventInput>): JournalEventInput
  /** One thread's events still in its stream, oldest first. */
  readThread(threadId: string): Promise<JournalEvent[]>
  /** The events of one cause still in the global stream, oldest first. */
  readCause(causeId: string): Promise<JournalEvent[]>
  /** One UTC day's events: the archive file and the global stream, merged by event id, oldest first. */
  readDay(day: string): Promise<JournalEvent[]>
  /** Every event at or after `since` (an ISO instant; null or absent for all): the archive files from that day on and the global stream, merged by event id, oldest first. */
  readSince(since?: string | null): Promise<JournalEvent[]>
  /** Writes one day of the global stream into `<day>.jsonl`, keeping the events a previous write already held. */
  archiveDay(day: string): Promise<ArchivedDay>
  /** Archives every UTC day before today that is in the global stream and has no file yet. */
  archiveFinishedDays(): Promise<ArchivedDay[]>
}

const dayOf = (at: string): string => at.slice(0, 10)

const assertDay = (day: string): void => {
  if (!DAY.test(day)) throw new Error(`journal day must be YYYY-MM-DD, got ${JSON.stringify(day)}`)
}

const parseLines = (text: string | null): JournalEvent[] =>
  (text ?? '').split('\n').flatMap((line) => {
    if (line.trim() === '') return []
    try {
      const parsed = JournalEventSchema.safeParse(JSON.parse(line))
      return parsed.success ? [parsed.data] : []
    } catch {
      return []
    }
  })

export function createJournal(deps: JournalDeps): Journal {
  const { store, files } = deps
  const threadCap = deps.threadCap ?? DEFAULT_THREAD_CAP
  const globalCap = deps.globalCap ?? DEFAULT_GLOBAL_CAP

  const readStream = async (log: string): Promise<JournalEvent[]> => {
    const events: JournalEvent[] = []
    let cursor = LOG_FROM_START
    for (;;) {
      const page = await store.readAfter(log, cursor, { count: READ_PAGE })
      if (page.length === 0) return events
      for (const { entry } of page) {
        const parsed = JournalEventSchema.safeParse(entry)
        if (parsed.success) events.push(parsed.data)
      }
      cursor = page[page.length - 1]!.cursor
    }
  }

  /** Events by id, first sight wins; the result is ordered by `at`, and events with equal `at` keep their given order. */
  const merged = (...lists: JournalEvent[][]): JournalEvent[] => {
    const byId = new Map<string, JournalEvent>()
    for (const event of lists.flat()) if (!byId.has(event.eventId)) byId.set(event.eventId, event)
    return [...byId.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  }

  const archiveDay = async (day: string): Promise<ArchivedDay> => {
    assertDay(day)
    const kept = parseLines(await files.read(day))
    const fresh = (await readStream(GLOBAL_STREAM)).filter((event) => dayOf(event.at) === day)
    const all = merged(kept, fresh)
    await files.write(day, all.map((event) => JSON.stringify(event)).join('\n') + (all.length === 0 ? '' : '\n'))
    return { day, events: all.length }
  }

  return {
    async append(input) {
      const eventId = input.eventId ?? deps.newId()
      const candidate = { ...input, eventId, causeId: input.causeId ?? eventId }
      const parsed = JournalEventSchema.safeParse(candidate)
      if (!parsed.success) throw new JournalRejectedError(parsed.error.issues.map((issue) => `${issue.path.join('.') || '(event)'}: ${issue.message}`).join('; '))
      await store.append(threadStream(parsed.data.threadId), parsed.data, threadCap)
      await store.append(GLOBAL_STREAM, parsed.data, globalCap)
      return parsed.data
    },
    effectOf(parent, over) {
      return { threadId: parent.threadId, subject: parent.subject, at: deps.now().toISOString(), durationMs: 0, inputs: {}, output: {}, ...over, causeId: parent.causeId }
    },
    readThread: (threadId) => readStream(threadStream(threadId)),
    async readCause(causeId) {
      return (await readStream(GLOBAL_STREAM)).filter((event) => event.causeId === causeId)
    },
    async readDay(day) {
      assertDay(day)
      const stream = (await readStream(GLOBAL_STREAM)).filter((event) => dayOf(event.at) === day)
      return merged(parseLines(await files.read(day)), stream)
    },
    async readSince(since) {
      const firstDay = since == null ? null : dayOf(since)
      const days = (await files.days()).filter((day) => firstDay === null || day >= firstDay)
      const archived = await Promise.all(days.map(async (day) => parseLines(await files.read(day))))
      const all = merged(...archived, await readStream(GLOBAL_STREAM))
      return since == null ? all : all.filter((event) => event.at >= since)
    },
    archiveDay,
    async archiveFinishedDays() {
      const today = dayOf(deps.now().toISOString())
      const archived = new Set(await files.days())
      const pending = [...new Set((await readStream(GLOBAL_STREAM)).map((event) => dayOf(event.at)))].filter((day) => day < today && !archived.has(day)).sort()
      const done: ArchivedDay[] = []
      for (const day of pending) done.push(await archiveDay(day))
      return done
    },
  }
}
