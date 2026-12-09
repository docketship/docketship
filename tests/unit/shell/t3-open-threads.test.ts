// #1875: the open-threads reader runs `OPEN_THREADS_SQL` through `sqliteWorkerMain` and maps each row to a thread id and a running flag.
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sqliteWorkerMain } from '../../../src/adapters/t3-sqlite-worker.js'
import { createSamplers } from '../../../packages/agent/src/samplers.js'
import { createOpenThreadsReader } from '../../../packages/agent/src/source/t3-open-threads.js'
import { inlineWorkerChannel } from '../../helpers/inline-worker.js'
import { tmpDir } from '../../helpers/tmp.js'
import { buildT3Fixture } from '../producer/threads/t3-fixture.js'

const readerOver = (dbPath: string) =>
  createOpenThreadsReader({ dbPath, connect: () => inlineWorkerChannel((port) => sqliteWorkerMain(port, { open: (file) => new DatabaseSync(file, { readOnly: true }) })) })

/** A reader whose workers are counted: `started` per `connect`, `ended` per `terminate`. */
const countingReaderOver = (dbPath: string) => {
  const counts = { started: 0, ended: 0 }
  const reader = createOpenThreadsReader({
    dbPath,
    connect: () => {
      counts.started += 1
      const channel = inlineWorkerChannel((port) => sqliteWorkerMain(port, { open: (file) => new DatabaseSync(file, { readOnly: true }) }))
      return { ...channel, terminate: () => ((counts.ended += 1), channel.terminate()) }
    },
  })
  return { reader, counts }
}

describe('createOpenThreadsReader', () => {
  it('lists each open thread with a running flag from its newest run, and skips an archived thread', async () => {
    const db = path.join(tmpDir('open-threads-'), 'statev2.sqlite')
    buildT3Fixture(db, '/repo', [
      { id: 'live', title: 'live', runs: ['completed', 'running'] },
      { id: 'done', title: 'done', runs: ['running', 'completed'] },
      { id: 'old', title: 'old', archived: true },
    ])
    const reader = readerOver(db)

    const result = await reader.read()

    if (!result.ok) throw new Error(result.reason)
    expect(Object.fromEntries(result.threads.map((t) => [t.threadId, t.running]))).toEqual({ live: true, done: false })
    reader.close()
  })

  it('answers two reads in a row', async () => {
    const db = path.join(tmpDir('open-threads-'), 'statev2.sqlite')
    buildT3Fixture(db, '/repo', [{ id: 'live', title: 'live', runs: ['running'] }])
    const reader = readerOver(db)

    const [first, second] = await Promise.all([reader.read(), reader.read()])

    expect(first).toEqual({ ok: true, threads: [{ threadId: 'live', running: true }] })
    expect(second).toEqual(first)
    reader.close()
  })

  // #4009: the worker's V8 heap and the malloc pages behind it held about 40 MB of a replica agent's 312 MB between the once-a-minute reads.
  it('ends the worker after each read and starts a new one for the next', async () => {
    const db = path.join(tmpDir('open-threads-'), 'statev2.sqlite')
    buildT3Fixture(db, '/repo', [{ id: 'live', title: 'live', runs: ['running'] }])
    const { reader, counts } = countingReaderOver(db)

    const first = await reader.read()
    expect(counts).toEqual({ started: 1, ended: 1 })
    const second = await reader.read()

    expect(counts).toEqual({ started: 2, ended: 2 })
    expect(second).toEqual(first)
    expect(first).toEqual({ ok: true, threads: [{ threadId: 'live', running: true }] })
  })

  // The activity sampler is the one reader of this reader (`createSamplers`, `activity`): it counts running, opened, closed and paused threads from two reads a minute apart.
  it('keeps the activity sampler counting the same threads across two reads, each on its own worker', async () => {
    const db = path.join(tmpDir('open-threads-'), 'statev2.sqlite')
    buildT3Fixture(db, '/repo', [
      { id: 'live', title: 'live', runs: ['completed', 'running'] },
      { id: 'done', title: 'done', runs: ['running', 'completed'] },
    ])
    const { reader, counts } = countingReaderOver(db)
    let now = Date.parse('2026-11-22T12:00:00.000Z')
    const samplers = createSamplers({ host: 'machine-1', now: () => new Date(now), warn: () => {}, openThreads: reader })

    const first = await samplers.activity?.()
    now += 60_000
    const second = await samplers.activity?.()

    expect(first).toEqual({ host: 'machine-1', t: Date.parse('2026-11-22T12:00:00.000Z'), running: 1, opened: 0, closed: 0, paused: 0 })
    expect(second).toEqual({ host: 'machine-1', t: Date.parse('2026-11-22T12:01:00.000Z'), running: 1, opened: 0, closed: 0, paused: 0 })
    expect(counts).toEqual({ started: 2, ended: 2 })
  })

  it('ends the worker after a read that fails', async () => {
    const { reader, counts } = countingReaderOver(path.join(tmpDir('open-threads-'), 'missing.sqlite'))

    const result = await reader.read()

    expect(result.ok).toBe(false)
    expect(counts).toEqual({ started: 1, ended: 1 })
  })

  it('returns ok false naming the path when the database does not exist', async () => {
    const reader = createOpenThreadsReader({ dbPath: '/nonexistent/statev2.sqlite' })

    expect(await reader.read()).toEqual({ ok: false, reason: 'no T3 state at /nonexistent/statev2.sqlite' })
  })
})
