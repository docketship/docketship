// #1875: the activity sampler's read of T3's open threads, run on a worker thread. The bridge's main thread used to run `readT3Threads`
// once a minute against the 3.5 GB statev2.sqlite, and that read held up every HTTP request. The worker runs the same `OPEN_THREADS_SQL`;
// the main thread only maps each row to a thread id and a running flag.
import { existsSync } from 'node:fs'
import type { T3WorkerChannel } from '../../../../src/adapters/t3-worker-channel.js'
import { sessionStatusOf, type Row } from '../../../../src/producer/common/t3db.js'
import { OPEN_THREADS_SQL } from '../../../../src/t3/db.js'
import { errorMessage } from '../../../../src/util/errors.js'
import { createWorkerCalls } from './t3-worker-calls.js'

interface OpenThread {
  threadId: string
  running: boolean
}

type OpenThreadsResult = { ok: true; threads: OpenThread[] } | { ok: false; reason: string }

export interface OpenThreadsReader {
  /** Every open thread of T3's database. Never throws: a missing or unreadable database is `{ ok: false }`. Reads run one at a time, in call order. */
  read(): Promise<OpenThreadsResult>
  /** Ends the worker; a pending read resolves `{ ok: false }`. */
  close(): void
}

export interface OpenThreadsReaderOptions {
  dbPath: string
  /** Starts the worker; default: the eval worker running `sqliteWorkerMain`. A test injects an in-process fake. */
  connect?: () => T3WorkerChannel
}

export function createOpenThreadsReader(options: OpenThreadsReaderOptions): OpenThreadsReader {
  const worker = createWorkerCalls(options.connect)
  let tail: Promise<unknown> = Promise.resolve()

  async function readOnce(): Promise<OpenThreadsResult> {
    if (options.connect === undefined && !existsSync(options.dbPath)) return { ok: false, reason: `no T3 state at ${options.dbPath}` }
    let opened = false
    try {
      await worker.call({ op: 'open', path: options.dbPath })
      opened = true
      await worker.call({ op: 'begin' })
      const rows = (await worker.call({ op: 'all', sql: OPEN_THREADS_SQL, params: [null, null] })) as Row[]
      return { ok: true, threads: rows.map((row) => ({ threadId: row.thread_id, running: sessionStatusOf(row) === 'running' })) }
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    } finally {
      if (opened && worker.alive()) {
        await worker.call({ op: 'end' }).catch(() => {})
        await worker.call({ op: 'close' }).catch(() => {})
      }
      // #4009: the sampler reads once a minute, and an idle worker kept about 40 MB of a replica agent's 312 MB resident (its V8 heap and the malloc pages behind it). Ending it after each read returns them; the next read starts a new one.
      worker.close(new Error('t3 open-threads worker ended after its read'))    }
  }

  return {
    read() {
      const next = tail.then(readOnce, readOnce)
      tail = next
      return next
    },
    close: () => worker.close(new Error('t3 open-threads worker closed')),
  }
}
