// #2066: the agent reads T3 when the database changes (an injected watcher), not on a 2 s poll. The reads are createT3Source's delta reads.
import { pbkdf2 } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createT3ThreadReader } from '../../../packages/agent/src/index.js'
import { openT3Db } from '../../../src/t3/db.js'
import { watchT3Db } from '../../../src/t3/db-watch.js'
import { tmpDir } from '../../helpers/tmp.js'
import { heapAfterGc, mb } from '../../helpers/link-threads.js'
import { createFixture, fakeClient, startAgent, T1, T2 } from './agent-fixture.js'

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

const START = new Date('2026-10-09T12:00:00.000Z')

/** A reader over the fixture db that counts the statements that touch the messages table, and a clock the test moves. */
function countingReader(dbPath: string) {
  let at = START.getTime()
  const counts = { messageRows: 0 }
  const reader = createT3ThreadReader({
    dbPath,
    now: () => new Date(at),
    warn: () => {},
    open: (path) => {
      const db = openT3Db(path)
      return {
        prepare: (sql: string) => {
          const statement = db.prepare(sql)
          return {
            all: (...params: Array<string | number>) => {
              const rows = statement.all(...params)
              if (sql.includes('projection_messages')) counts.messageRows += rows.length
              return rows
            },
          }
        },
        close: () => db.close(),
      }
    },
  })
  return { reader, counts, advance: (ms: number) => void (at += ms) }
}

/** An injected watch factory: every arm is recorded, `fire` signals the newest live one, `fail` raises its error, and `failArms` makes the next arms return undefined. */
function watcher() {
  const arms: Array<{ onChange: () => void; onError: () => void; live: boolean }> = []
  let refuse = 0
  const live = (): typeof arms => arms.filter((a) => a.live)
  return {
    watch: (onChange: () => void, onError: () => void) => {
      if (refuse > 0) {
        refuse -= 1
        return undefined
      }
      const arm = { onChange, onError, live: true }
      arms.push(arm)
      return () => void (arm.live = false)
    },
    fire: () => live().at(-1)?.onChange(),
    fail: () => live().at(-1)?.onError(),
    failArms: (n: number) => void (refuse = n),
    armed: () => live().length > 0,
    handles: () => live().length,
    arms: () => arms.length,
  }
}

async function rig(extra: { pollIntervalMs?: number; useWatch?: boolean; agent?: Record<string, unknown> } = {}) {
  const fx = createFixture()
  fx.thread('thr-a', T1)
  fx.message('thr-a', 'user', T1, 'first')
  fx.thread('thr-b', T2)
  fx.message('thr-b', 'user', T2, 'second')
  for (let i = 0; i < 5; i += 1) {
    fx.thread(`thr-old-${i}`, `2026-10-09T10:0${i}:00.000Z`)
    fx.message(`thr-old-${i}`, 'user', T1, `old ${i}`)
  }
  const counting = countingReader(fx.dbPath)
  const w = watcher()
  const { client } = fakeClient()
  const run = await startAgent({ dbPath: fx.dbPath, client, reader: counting.reader, extra: { ...(extra.useWatch === false ? {} : { watch: w.watch }), ...(extra.pollIntervalMs === undefined ? {} : { pollIntervalMs: extra.pollIntervalMs }), ...extra.agent } })
  stops.push(run.stop, async () => fx.close())
  await run.hub.waitFor((m) => m.kind === 'snapshot')
  return { fx, w, ...counting, ...run }
}

describe('agent reads on a db-watch signal (#2066)', () => {
  it('sends a changed thread after one signal, and a signal with no change reads no messages', async () => {
    const r = await rig()
    expect(r.w.armed()).toBe(true)
    const afterStart = r.counts.messageRows
    expect(afterStart).toBeGreaterThanOrEqual(7)
    r.w.fire()
    await r.agent.poll()
    // The newest thread is inside the 2 s overlap, so each read takes its message again (2 reads here: the signal's and poll()'s); the 6 older threads are not read.
    expect(r.counts.messageRows - afterStart).toBeLessThanOrEqual(4)
    expect(r.hub.received.filter((m) => m.kind === 'changes')).toHaveLength(0)

    r.fx.thread('thr-a', '2026-10-09T11:45:00.000Z')
    r.w.fire()
    const changes = await r.hub.waitFor((m) => m.kind === 'changes')
    expect(changes).toMatchObject({ kind: 'changes', threads: [{ threadId: 'thr-a' }] })
  })

  it('reads the whole window on start and again once FULL_READ_EVERY_MS has passed on the clock', async () => {
    const r = await rig()
    const afterStart = r.counts.messageRows
    expect(afterStart).toBeGreaterThanOrEqual(7)
    r.w.fire()
    await r.agent.poll()
    const delta = r.counts.messageRows - afterStart
    expect(delta).toBeLessThanOrEqual(4)
    r.advance(60_000)
    r.w.fire()
    await r.agent.poll()
    expect(r.counts.messageRows - afterStart - delta).toBeGreaterThanOrEqual(7)
  })

  it('polls slowly when no watcher is available, and still delivers a change', async () => {
    const r = await rig({ useWatch: false, pollIntervalMs: 30 })
    r.fx.thread('thr-a', '2026-10-09T11:45:00.000Z')
    const changes = await r.hub.waitFor((m) => m.kind === 'changes')
    expect(changes).toMatchObject({ kind: 'changes', threads: [{ threadId: 'thr-a' }] })
  })

  it('holds under 5 MB of retained heap growth across 50 signals with no change', async () => {
    const r = await rig()
    for (let i = 0; i < 5; i += 1) {
      r.w.fire()
      await r.agent.poll()
    }
    const base = heapAfterGc()
    for (let i = 0; i < 50; i += 1) {
      r.w.fire()
      await r.agent.poll()
    }
    const growth = heapAfterGc() - base
    if (process.env.MEM_REPORT !== undefined) appendFileSync(process.env.MEM_REPORT, `#2066 watch: retained heap growth over 50 no-change signals ${mb(growth)}\n`)
    expect(growth).toBeLessThan(5 * 1024 * 1024)
  })

  it('after a watcher error, polls every degradedPollMs and re-arms with backoff; the re-armed watcher signals a read', async () => {
    const r = await rig({ pollIntervalMs: 60_000, agent: { degradedPollMs: 20, watchRearm: { baseMs: 10, maxMs: 40 } } })
    r.w.failArms(2)
    r.w.fail()
    expect(r.w.armed()).toBe(false)
    // The short poll delivers a change while no watcher is armed.
    r.fx.thread('thr-a', '2026-10-09T11:45:00.000Z')
    await r.hub.waitFor((m) => m.kind === 'changes')
    // The third arm succeeds; a change then needs only a signal (the poll is back at 60 s).
    await vi.waitFor(() => expect(r.w.armed()).toBe(true), { timeout: 2000 })
    const seen = r.hub.received.length
    r.fx.thread('thr-a', '2026-10-09T11:50:00.000Z')
    r.w.fire()
    await r.hub.waitFor((m) => m.kind === 'changes', seen)
    expect(r.w.handles()).toBe(1)
  })

  it('leaves no watch handle after stop() when start() ran twice', async () => {
    const r = await rig()
    r.agent.start()
    expect(r.w.arms()).toBe(2)
    expect(r.w.handles()).toBe(1)
    r.agent.stop()
    expect(r.w.handles()).toBe(0)
  })
})

describe('watchT3Db on a WAL-only append (#2066)', () => {
  it('signals when the -wal file appears after the watch starts and again on an append that touches only the -wal file', async () => {
    const dir = tmpDir('wal-')
    const dbPath = join(dir, 'statev2.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (n INTEGER)')
    db.close()
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    let signals = 0
    const stop = watchT3Db(dbPath, () => void (signals += 1), () => {}, { debounceMs: 10, cooldownMs: 50, walPollMs: 50 })
    try {
      const writer = new DatabaseSync(dbPath)
      writer.exec('PRAGMA journal_mode=WAL')
      writer.exec('INSERT INTO t VALUES (1)')
      await vi.waitFor(() => expect(signals).toBeGreaterThan(0), { timeout: 3000 })
      await new Promise((resolve) => setTimeout(resolve, 200))
      const before = signals
      writer.exec('INSERT INTO t VALUES (2)')
      await vi.waitFor(() => expect(signals).toBeGreaterThan(before), { timeout: 3000 })
      writer.close()
    } finally {
      stop()
    }
  })

  // #2119: the watcher is ready when watchT3Db returns. Under full-suite load the libuv threadpool ran fs.watchFile's
  // first stat after the test's write, so that write became the baseline and never signalled. Busy threads force that order here.
  it('signals a -wal append made right after it returns while the libuv threadpool is busy', async () => {
    const dir = tmpDir('wal-')
    const dbPath = join(dir, 'statev2.sqlite')
    const writer = new DatabaseSync(dbPath)
    writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (0)')
    expect(existsSync(`${dbPath}-wal`)).toBe(true)
    const poolSize = Number(process.env.UV_THREADPOOL_SIZE ?? 4)
    const busy = Promise.all(Array.from({ length: poolSize }, () => new Promise((resolve) => pbkdf2('x', 'y', 200_000, 64, 'sha512', resolve))))
    let signals = 0
    const stop = watchT3Db(dbPath, () => void (signals += 1), () => {}, { debounceMs: 10, cooldownMs: 50, walPollMs: 50 })
    try {
      writer.exec('INSERT INTO t VALUES (1)')
      await busy
      await vi.waitFor(() => expect(signals).toBeGreaterThan(0), { timeout: 3000 })
    } finally {
      stop()
      writer.close()
    }
  })
})
