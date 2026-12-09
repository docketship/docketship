// #1875: the request/reply plumbing to one `sqliteWorkerMain` worker (src/adapters/t3-sqlite-worker.ts), shared by the snapshot reader and the open-threads reader.
import { spawnSqliteWorker } from '../../../../src/adapters/t3-sqlite-worker.js'
import type { T3WorkerChannel } from '../../../../src/adapters/t3-worker-channel.js'
import { toError } from '../../../../src/util/errors.js'

type WorkerReply = { id: number; rows: unknown[] } | { id: number; error: { message: string; errcode?: number } }

export interface WorkerCalls {
  /** Sends one `{ op, ... }` message, starting the worker on the first call, and resolves with the rows of its reply. A failure carries the worker's `errcode`. */
  call(message: Record<string, unknown>): Promise<unknown[]>
  /** Whether a worker is running now. */
  alive(): boolean
  /** Rejects every pending call with `error` and forgets the worker; the next call starts a new one. */
  drop(error: Error): void
  /** Ends the worker, rejecting its pending calls with `error`. */
  close(error: Error): void
}

/** `connect` starts the worker; default: the eval worker from `spawnSqliteWorker`. */
export function createWorkerCalls(connect?: () => T3WorkerChannel): WorkerCalls {
  let worker: T3WorkerChannel | null = null
  let nextId = 0
  const pending = new Map<number, { resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>()

  const drop = (error: Error): void => {
    worker = null
    for (const waiter of [...pending.values()]) waiter.reject(error)
    pending.clear()
  }

  const workerOf = (): T3WorkerChannel => {
    if (worker !== null) return worker
    const fresh = connect !== undefined ? connect() : spawnSqliteWorker()
    fresh.on('message', (raw: unknown) => {
      const reply = raw as WorkerReply
      const waiter = pending.get(reply.id)
      if (waiter === undefined) return
      pending.delete(reply.id)
      if ('error' in reply) waiter.reject(Object.assign(new Error(reply.error.message), reply.error.errcode === undefined ? {} : { errcode: reply.error.errcode }))
      else waiter.resolve(reply.rows)
    })
    fresh.on('error', (error: unknown) => drop(toError(error)))
    fresh.on('exit', (raw: unknown) => drop(new Error(`t3 read worker exited ${raw as number}`)))
    // #2825: after the listeners. Adding a `message` listener refs the worker's MessagePort again, so an unref before it leaves the port holding the loop open and the process never exits on SIGTERM.
    fresh.unref()
    worker = fresh
    return fresh
  }

  return {
    call: (message) =>
      new Promise((resolve, reject) => {
        const id = nextId++
        pending.set(id, { resolve, reject })
        workerOf().postMessage({ id, ...message })
      }),
    alive: () => worker !== null,
    drop,
    close: (error) => {
      const ending = worker
      drop(error)
      void ending?.terminate()
    },
  }
}
