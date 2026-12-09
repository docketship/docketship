// #1102: the snapshot reader's worker program as real code under src/adapters/, not a string, so the
// I/O lint from #1069 sees the `node:sqlite` use and a test can start the reader on a fake port.
// #510: the reads still run on a worker thread, so a slow query cannot stall the bridge. The bridge
// ships as one tsup bundle, so the eval worker's source is this very function serialized with
// `toString()` below: the program and the shipped copy cannot drift. The function must stay
// self-contained — only its parameters and globals, no module-scope references — because it is
// evaluated in the worker from its own serialized source. The one default-parameter reference (`messageOf = errorMessage`) is never evaluated there, because the shipped call passes ERROR_MESSAGE_SOURCE.
import { Worker } from 'node:worker_threads'
import { ERROR_MESSAGE_SOURCE, errorMessage } from '../util/errors.js'
import type { T3WorkerChannel } from './t3-worker-channel.js'

/** The slice of `node:sqlite` the worker uses; a test injects a stand-in. */
export interface SqliteWorkerIo {
  open(path: string): SqliteWorkerDb
}

interface SqliteWorkerDb {
  exec(sql: string): void
  prepare(sql: string): { all(...params: unknown[]): unknown[] }
  close(): void
}

type SqliteWorkerRequest = { id: number; op: 'open' | 'begin' | 'end' | 'all' | 'close'; path?: string; sql?: string; params?: unknown[] }

/**
 * #510: the worker's program. It answers `{ id, op }` messages: `open` a read-only handle (250 ms busy
 * timeout, as the synchronous source), `begin` and `end` open and commit the read transaction one pass
 * runs in (#896), `all` runs one query on it, `close` ends the handle. A failure goes back with its
 * message and `errcode`, which `problemOf` reads. With `io` left out the program opens `node:sqlite`
 * itself; that is the production port, and the only file I/O the shipped worker makes. `messageOf` defaults to the module's errorMessage; the shipped
 * copy cannot import it, so SQLITE_WORKER_SOURCE passes ERROR_MESSAGE_SOURCE in as this argument.
 */
export function sqliteWorkerMain(port: T3WorkerChannel, io?: SqliteWorkerIo, messageOf: (e: unknown) => string = errorMessage): void {
  if (io === undefined) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    io = { open: (path: string) => new DatabaseSync(path, { readOnly: true, timeout: 250 }) }
  }
  let db: SqliteWorkerDb | null = null
  port.on('message', (raw: unknown) => {
    const { id, op, path, sql, params } = raw as SqliteWorkerRequest
    try {
      if (op === 'open') db = io!.open(path!)
      else if (op === 'begin') db!.exec('BEGIN')
      else if (op === 'end') db!.exec('COMMIT')
      else if (op === 'all') port.postMessage({ id, rows: db!.prepare(sql!).all(...(params as unknown[])) })
      else if (op === 'close') {
        const open = db
        db = null
        if (open) open.close()
      }
      if (op !== 'all') port.postMessage({ id, rows: [] })
    } catch (error) {
      port.postMessage({
        id,
        error: {
          message: messageOf(error),
          errcode: error && typeof (error as { errcode?: unknown }).errcode === 'number' ? (error as { errcode: number }).errcode : undefined,
        },
      })
    }
  })
}

/** The program serialized for the eval worker: still one bundle, and the same code the tests drive. */
const SQLITE_WORKER_SOURCE = `(${sqliteWorkerMain.toString()})(process.getBuiltinModule('node:worker_threads').parentPort, undefined, ${ERROR_MESSAGE_SOURCE})`

/** Starts the snapshot reader's worker; the reader drives it over the protocol in `sqliteWorkerMain`. */
export function spawnSqliteWorker(): Worker {
  return new Worker(SQLITE_WORKER_SOURCE, { eval: true })
}
