// #1102: the off-thread GET's worker program as real code under src/adapters/, not a string, so the
// I/O lint from #1069 sees the `fetch` use and a test can start the reader on a fake port.
// #494: the GET still runs on a worker thread, so a slow body drain cannot stall the bridge. The
// bridge ships as one tsup bundle, so the eval worker's source is this very function serialized with
// `toString()` below: the program and the shipped copy cannot drift. The function must stay
// self-contained — only its parameters and globals, no module-scope references — because it is
// evaluated in the worker from its own serialized source. The one default-parameter reference (`messageOf = errorMessage`) is never evaluated there, because the shipped call passes ERROR_MESSAGE_SOURCE.
import { Worker } from 'node:worker_threads'
import { ERROR_MESSAGE_SOURCE, errorMessage } from '../util/errors.js'
import type { T3WorkerChannel } from './t3-worker-channel.js'

/** The slice of the global `fetch` the worker uses; a test injects a stand-in. */
export interface HttpWorkerIo {
  fetch(url: string, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<Response>
}

export interface HttpWorkerRequest {
  url: string
  headers: Record<string, string>
  /** Maps each top-level array of the JSON body to the item fields to keep; the rest are dropped before the text crosses back. */
  keep: Record<string, string[]>
  timeoutMs: number
}

/**
 * #494: the worker's program. It GETs `request.url`, reads the whole body, and (on a 200) keeps only
 * the fields `request.keep` names, so the 3.7 MB shell is parsed here and the main thread parses a few
 * hundred KB. #863: a dotted key (`projection.turnItems`) names an array inside an object; that object
 * then keeps only the arrays `keep` names under it, so a thread detail's other lists never cross back.
 * #860: the worker has its own loop, so a plain timeout is the active time; one signal covers the
 * response and the body read. With `io` left out the program calls the global `fetch` itself; that is
 * the production port, and the only socket the shipped worker opens. `messageOf` defaults to the module's errorMessage; the shipped copy cannot
 * import it, so HTTP_WORKER_SOURCE passes ERROR_MESSAGE_SOURCE in as this argument.
 */
export function httpWorkerMain(port: T3WorkerChannel, request?: HttpWorkerRequest, io?: HttpWorkerIo, messageOf: (e: unknown) => string = errorMessage): void {
  if (request === undefined) request = (process.getBuiltinModule('node:worker_threads') as { workerData: HttpWorkerRequest }).workerData
  const doFetch = io === undefined ? (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => fetch(url, init) : io.fetch
  const KEEP = request.keep
  const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]))
  const slim = (text: string) => {
    try {
      const json = JSON.parse(text) as Record<string, unknown>
      const nested: Record<string, Record<string, unknown[]>> = {}
      for (const [path, keys] of Object.entries(KEEP)) {
        const parts = path.split('.')
        const list = parts.pop() as string
        const owner = parts.join('.')
        const kept = (parts.reduce((o: any, k) => o[k], json) as any)[list].map((item: Record<string, unknown>) => pick(item, keys))
        if (owner === '') json[list] = kept
        else (nested[owner] ??= {})[list] = kept
      }
      for (const [owner, lists] of Object.entries(nested)) {
        const parts = owner.split('.')
        const last = parts.pop() as string
        ;(parts.reduce((o: any, k) => o[k], json) as any)[last] = lists
      }
      return JSON.stringify(json)
    } catch {
      return text
    }
  }
  const describe = (e: unknown) => ({
    message: messageOf(e),
    code: e !== null && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : undefined,
  })
  void (async () => {
    // #860: the worker has its own loop, so a plain timeout is the active time. One signal covers the response and the body read.
    const signal = AbortSignal.timeout(request.timeoutMs)
    let res: Response
    try {
      res = await doFetch(request.url, { headers: request.headers, signal })
    } catch (cause) {
      port.postMessage({ kind: 'unreachable', detail: String(cause) })
      return
    }
    let text: string
    try {
      text = await res.text()
    } catch (error) {
      if (signal.aborted) {
        port.postMessage({ kind: 'unreachable', detail: 'no answer within ' + request.timeoutMs + ' ms' })
        return
      }
      const cause = error instanceof Error && error.cause !== undefined ? describe(error.cause) : undefined
      port.postMessage({ kind: 'cut', status: res.status, error: { ...describe(error), cause } })
      return
    }
    port.postMessage({ kind: 'response', ok: res.ok, status: res.status, text: res.ok ? slim(text) : text })
  })()
}

/** The program serialized for the eval worker: still one bundle, and the same code the tests drive. */
const HTTP_WORKER_SOURCE = `(${httpWorkerMain.toString()})(process.getBuiltinModule('node:worker_threads').parentPort, process.getBuiltinModule('node:worker_threads').workerData, undefined, ${ERROR_MESSAGE_SOURCE})`

/** Starts the off-thread GET's worker; the reader drives it over the protocol in `httpWorkerMain`. */
export function spawnHttpWorker(workerData: HttpWorkerRequest): Worker {
  return new Worker(HTTP_WORKER_SOURCE, { eval: true, workerData })
}
