// docketship#2336 (reqts/thread-replay.md, story 2): one event journal on the hub. Events are typed by a zod schema, appended to a per-thread and a global stream
// with caps, archived each day to JSONL, and linked by a cause id. Nothing here starts T3, GitHub or a bridge; the archive files go to a temp directory.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { LOG_FROM_START } from '../../../src/state/state-store.js'
import { createNodeJournalFiles, createJournal, GLOBAL_STREAM, JournalEventSchema, JournalRejectedError, threadStream, type JournalEventInput } from '../../../packages/hub/src/journal.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-test-'))
  dirs.push(dir)
  return dir
}

const event = (over: Partial<JournalEventInput> = {}): JournalEventInput => ({
  threadId: 'thread-1',
  subject: 'o/r#1',
  kind: 'rule.nudge',
  source: 'automation',
  at: '2026-11-07T10:00:00.000Z',
  durationMs: 12,
  inputs: { waitingOn: 'checks' },
  output: { send: 'nudge' },
  outcome: 'sent',
  ...over,
})

const make = (over: { threadCap?: number; globalCap?: number; now?: () => Date } = {}) => {
  const store = createMemoryStateStore()
  const archiveDir = tempDir()
  let n = 0
  const journal = createJournal({
    store,
    files: createNodeJournalFiles(archiveDir),
    now: over.now ?? (() => new Date('2026-11-07T12:00:00.000Z')),
    newId: () => `id-${++n}`,
    threadCap: over.threadCap,
    globalCap: over.globalCap,
  })
  return { store, journal, archiveDir }
}

const entries = async (store: ReturnType<typeof createMemoryStateStore>, log: string): Promise<unknown[]> => (await store.readAfter(log, LOG_FROM_START)).map((e) => e.entry)

describe('journal event schema (docketship#2336)', () => {
  const full = { ...event(), eventId: 'e1', causeId: 'c1' }

  it('accepts an event with every field', () => {
    expect(JournalEventSchema.safeParse(full).success).toBe(true)
  })

  it.each(['eventId', 'causeId', 'threadId', 'subject', 'kind', 'source', 'at', 'durationMs', 'inputs', 'output', 'outcome'])('rejects an event without %s', (field) => {
    const { [field]: _gone, ...rest } = full as Record<string, unknown>
    expect(JournalEventSchema.safeParse(rest).success).toBe(false)
  })

  it('rejects a negative duration and a timestamp that is not ISO', () => {
    expect(JournalEventSchema.safeParse({ ...full, durationMs: -1 }).success).toBe(false)
    expect(JournalEventSchema.safeParse({ ...full, at: 'yesterday' }).success).toBe(false)
  })
})

describe('journal writer (docketship#2336)', () => {
  it('appends one event to the thread stream and the global stream, minting the event id', async () => {
    const { store, journal } = make()
    const written = await journal.append(event())
    expect(written.eventId).toBe('id-1')
    expect(await entries(store, threadStream('thread-1'))).toEqual([written])
    expect(await entries(store, GLOBAL_STREAM)).toEqual([written])
  })

  it('keeps each thread in its own stream', async () => {
    const { store, journal } = make()
    await journal.append(event({ threadId: 'thread-1' }))
    await journal.append(event({ threadId: 'thread-2' }))
    expect(await entries(store, threadStream('thread-1'))).toHaveLength(1)
    expect(await entries(store, threadStream('thread-2'))).toHaveLength(1)
    expect(await entries(store, GLOBAL_STREAM)).toHaveLength(2)
  })

  it('rejects an event that fails the schema and writes to neither stream', async () => {
    const { store, journal } = make()
    await expect(journal.append({ ...event(), durationMs: -5 })).rejects.toBeInstanceOf(JournalRejectedError)
    await expect(journal.append({ ...event(), threadId: '' })).rejects.toBeInstanceOf(JournalRejectedError)
    expect(await entries(store, threadStream('thread-1'))).toEqual([])
    expect(await entries(store, GLOBAL_STREAM)).toEqual([])
  })

  it('caps the thread stream and the global stream at their own limits', async () => {
    const { store, journal } = make({ threadCap: 2, globalCap: 3 })
    for (let i = 0; i < 6; i++) await journal.append(event({ at: `2026-11-07T10:00:0${i}.000Z` }))
    // The memory store trims eagerly, so the caps show exactly.
    expect(await entries(store, threadStream('thread-1'))).toHaveLength(2)
    expect(await entries(store, GLOBAL_STREAM)).toHaveLength(3)
  })

  it('reads one thread newest-last from its stream', async () => {
    const { journal } = make()
    await journal.append(event({ kind: 'a' }))
    await journal.append(event({ kind: 'b' }))
    expect((await journal.readThread('thread-1')).map((e) => e.kind)).toEqual(['a', 'b'])
  })
})

describe('journal daily archive (docketship#2336)', () => {
  it('writes one UTC day of the global stream to <day>.jsonl, one event per line', async () => {
    const { journal, archiveDir } = make()
    await journal.append(event({ at: '2026-11-05T23:59:59.000Z', kind: 'a' }))
    await journal.append(event({ at: '2026-11-06T00:00:00.000Z', kind: 'b', threadId: 'thread-2' }))
    await journal.append(event({ at: '2026-11-06T08:00:00.000Z', kind: 'c' }))
    const result = await journal.archiveDay('2026-11-06')
    expect(result).toEqual({ day: '2026-11-06', events: 2 })
    expect(readdirSync(archiveDir)).toEqual(['2026-11-06.jsonl'])
    const lines = readFileSync(join(archiveDir, '2026-11-06.jsonl'), 'utf8').trimEnd().split('\n')
    expect(lines.map((l) => (JSON.parse(l) as { kind: string }).kind)).toEqual(['b', 'c'])
  })

  it('archiving a day twice leaves the same file', async () => {
    const { journal, archiveDir } = make()
    await journal.append(event({ at: '2026-11-06T08:00:00.000Z' }))
    await journal.archiveDay('2026-11-06')
    const first = readFileSync(join(archiveDir, '2026-11-06.jsonl'), 'utf8')
    await journal.archiveDay('2026-11-06')
    expect(readFileSync(join(archiveDir, '2026-11-06.jsonl'), 'utf8')).toBe(first)
  })

  it('archives every finished day not yet on disk and leaves today to the stream', async () => {
    const { journal, archiveDir } = make({ now: () => new Date('2026-11-07T12:00:00.000Z') })
    await journal.append(event({ at: '2026-11-05T10:00:00.000Z' }))
    await journal.append(event({ at: '2026-11-06T10:00:00.000Z' }))
    await journal.append(event({ at: '2026-11-07T10:00:00.000Z' }))
    expect(await journal.archiveFinishedDays()).toEqual([
      { day: '2026-11-05', events: 1 },
      { day: '2026-11-06', events: 1 },
    ])
    expect(readdirSync(archiveDir).sort()).toEqual(['2026-11-05.jsonl', '2026-11-06.jsonl'])
    expect(await journal.archiveFinishedDays()).toEqual([])
  })

  it('reads an older day from the archive after the stream cap dropped its events', async () => {
    const { journal } = make({ globalCap: 2 })
    await journal.append(event({ at: '2026-11-05T10:00:00.000Z', kind: 'old' }))
    await journal.archiveDay('2026-11-05')
    await journal.append(event({ at: '2026-11-07T10:00:00.000Z', kind: 'n1' }))
    await journal.append(event({ at: '2026-11-07T10:00:01.000Z', kind: 'n2' }))
    await journal.append(event({ at: '2026-11-07T10:00:02.000Z', kind: 'n3' }))
    expect((await journal.readDay('2026-11-05')).map((e) => e.kind)).toEqual(['old'])
    expect((await journal.readDay('2026-11-07')).map((e) => e.kind)).toEqual(['n2', 'n3'])
  })

  it('reads a day with no events and no archive as empty', async () => {
    const { journal } = make()
    expect(await journal.readDay('2026-10-01')).toEqual([])
  })

  it('refuses a day that is not YYYY-MM-DD, so a day cannot name a path outside the archive', async () => {
    const { journal } = make()
    await expect(journal.readDay('../etc/passwd')).rejects.toThrow(/day/)
    await expect(journal.archiveDay('2026-13-45')).rejects.toThrow(/day/)
  })
})

describe('journal readSince (docketship#2339)', () => {
  it('merges the archived days with the stream, drops events before `since`, and lists each event once', async () => {
    const { journal } = make({ now: () => new Date('2026-11-07T12:00:00.000Z') })
    await journal.append(event({ at: '2026-11-05T09:00:00.000Z', kind: 'rule.a' }))
    await journal.append(event({ at: '2026-11-06T09:00:00.000Z', kind: 'rule.b' }))
    await journal.append(event({ at: '2026-11-07T09:00:00.000Z', kind: 'rule.c' }))
    await journal.archiveFinishedDays()
    expect((await journal.readSince()).map((e) => e.kind)).toEqual(['rule.a', 'rule.b', 'rule.c'])
    expect((await journal.readSince('2026-11-06T00:00:00.000Z')).map((e) => e.kind)).toEqual(['rule.b', 'rule.c'])
    expect((await journal.readSince('2026-11-06T10:00:00.000Z')).map((e) => e.kind)).toEqual(['rule.c'])
  })

  it('reads an event the stream cap dropped from the archive', async () => {
    const { journal } = make({ globalCap: 1, now: () => new Date('2026-11-07T12:00:00.000Z') })
    await journal.append(event({ at: '2026-11-06T09:00:00.000Z', kind: 'rule.old' }))
    await journal.archiveDay('2026-11-06')
    await journal.append(event({ at: '2026-11-07T09:00:00.000Z', kind: 'rule.new' }))
    expect((await journal.readSince()).map((e) => e.kind)).toEqual(['rule.old', 'rule.new'])
  })
})

describe('journal cause id (docketship#2336)', () => {
  it('a decision with a cause id passes it to the delivery it produced', async () => {
    const { journal } = make()
    const decision = await journal.append(event({ kind: 'rule.nudge', causeId: 'cause-7', outcome: 'send' }))
    expect(decision.causeId).toBe('cause-7')
    const delivery = await journal.append(journal.effectOf(decision, { kind: 'delivery.message', source: 'delivery', outcome: 'delivered', output: { messageId: 'm-9' } }))
    expect(delivery.causeId).toBe('cause-7')
    expect(delivery.threadId).toBe(decision.threadId)
    expect(delivery.eventId).not.toBe(decision.eventId)
    const chain = await journal.readCause('cause-7')
    expect(chain.map((e) => e.kind)).toEqual(['rule.nudge', 'delivery.message'])
  })

  it('a decision with no cause id becomes the root of its own cause', async () => {
    const { journal } = make()
    const decision = await journal.append(event())
    expect(decision.causeId).toBe(decision.eventId)
  })

  it('events of another cause stay out of a cause chain', async () => {
    const { journal } = make()
    await journal.append(event({ causeId: 'cause-1' }))
    await journal.append(event({ causeId: 'cause-2' }))
    expect(await journal.readCause('cause-1')).toHaveLength(1)
  })
})

describe('hub journal archive wiring (docketship#2336)', () => {
  it('a started hub writes the finished days of the journal to its journal directory, under the hub: key prefix', async () => {
    const { startHubServer } = await import('../../../packages/hub/src/serve.ts')
    const store = createMemoryStateStore()
    const archiveDir = tempDir()
    const finished = { ...event({ at: '2026-11-06T09:00:00.000Z' }), eventId: 'e-old', causeId: 'e-old' }
    await store.append(`hub:${GLOBAL_STREAM}`, finished)
    const hub = await startHubServer({ port: 0, token: 't', version: 'test', store, repos: () => [], log: () => undefined, ledgerPollMs: 20, now: () => Date.parse('2026-11-07T12:00:00.000Z'), journalDir: archiveDir })
    try {
      await vi.waitFor(() => expect(readdirSync(archiveDir)).toEqual(['2026-11-06.jsonl']), { timeout: 2_000 })
      expect(JSON.parse(readFileSync(join(archiveDir, '2026-11-06.jsonl'), 'utf8').trimEnd())).toEqual(finished)
    } finally {
      await hub.stop()
    }
  })
})
