import { spawnHttpWorker } from '../adapters/t3-http-worker.js'
import type { T3WorkerChannel } from '../adapters/t3-worker-channel.js'
import { T3Error } from './errors.js'
import { cutBodyError } from './read-body.js'
import { T3_REQUEST_TIMEOUT_MS } from './request-deadline.js'

/** What the worker posts back: the response, or the error that ended it. */
type WorkerMessage =
  | { kind: 'response'; ok: boolean; status: number; text: string }
  | { kind: 'unreachable'; detail: string }
  | { kind: 'cut'; status: number; error: { message: string; code?: string; cause?: { message: string; code?: string } } }

/**
 * #494: GETs `url` on a worker thread and returns the status and body text. T3 closes a socket whose reader leaves a
 * large body unread for about 6 s (measured: a 3 s stall completes, 6 s and longer are cut), and the bridge's
 * synchronous row derive blocks its main loop for 4 to 6 s at a stretch. A worker has its own loop, so the body drains
 * whatever the main thread is doing. The worker's program is `httpWorkerMain` in
 * `src/adapters/t3-http-worker.ts` (#1102): real code the I/O lint sees, and a port a test can fake.
 *
 * `keep` maps each top-level array of the JSON body to the item fields to keep; the rest are dropped before the text
 * crosses back. #863: a dotted key (`projection.turnItems`) names an array inside an object; that object then keeps only
 * the arrays `keep` names under it, so a thread detail's other lists never cross back. Errors match what `fetch` + `readBody` raise on the main thread: `unreachable` for a failed connect or a cut body.
 *
 * #504: a cut body is read again, up to `CUT_RETRIES` more times (a GET is idempotent); each cut still logs its stderr line.
 */
const CUT_RETRIES = 2

export async function getOffThread(url: URL, headers: Record<string, string>, keep: Record<string, string[]>, method: string, timeoutMs = T3_REQUEST_TIMEOUT_MS, connect?: () => T3WorkerChannel): Promise<{ ok: boolean; status: number; text: string }> {
  for (let attempt = 0; ; attempt++) {
    const result = await attemptOnWorker(url, headers, keep, method, timeoutMs, connect)
    if (!(result instanceof CutBody)) return result
    if (attempt >= CUT_RETRIES) throw result.error
  }
}

/** A cut body, carried back as a value so `getOffThread` can retry it; any other failure rejects. */
class CutBody {
  constructor(readonly error: T3Error) {}
}

function attemptOnWorker(url: URL, headers: Record<string, string>, keep: Record<string, string[]>, method: string, timeoutMs: number, connect?: () => T3WorkerChannel): Promise<{ ok: boolean; status: number; text: string } | CutBody> {
  return new Promise((resolve, reject) => {
    const worker = connect !== undefined ? connect() : spawnHttpWorker({ url: url.href, headers, keep, timeoutMs })
    worker.once('message', (raw: unknown) => {
      const message = raw as WorkerMessage
      // #860: a failed request is left to end on its own. `terminate()` kills the worker before undici closes the aborted socket, which then stays ESTABLISHED to a host that never answers.
      if (message.kind === 'response') void worker.terminate()
      if (message.kind === 'response') resolve({ ok: message.ok, status: message.status, text: message.text })
      else if (message.kind === 'unreachable') reject(new T3Error(`T3 unreachable at ${url.origin}: ${message.detail}`, { outcome: 'unreachable' }))
      else {
        const { error } = message
        const cause = error.cause === undefined ? undefined : Object.assign(new Error(error.cause.message), error.cause.code === undefined ? {} : { code: error.cause.code })
        resolve(new CutBody(cutBodyError(Object.assign(new TypeError(error.message), cause === undefined ? {} : { cause }), message.status, url, method)))
      }
    })
    worker.once('error', (error: unknown) => reject(new T3Error(`T3 unreachable at ${url.origin}: ${String(error)}`, { outcome: 'unreachable' })))
    worker.once('exit', (code: unknown) => reject(new T3Error(`T3 ${method} ${url.pathname} worker exited ${code} without an answer`, { outcome: 'unreachable' })))
  })
}
