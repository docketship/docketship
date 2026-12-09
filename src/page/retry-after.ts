import { browserFetch, browserNow } from '../adapters/browser.js'

/** The milliseconds a 503 answer's `Retry-After` (whole seconds) asks the client to wait, or null for any other answer. */
function retryAfterMs(res: Response): number | null {
  if (res.status !== 503) return null
  const seconds = Number(res.headers.get('retry-after'))
  return res.headers.get('retry-after') !== null && Number.isInteger(seconds) && seconds >= 0 ? seconds * 1000 : null
}

/**
 * The longest the page keeps resending one request through a bridge restart. The old bridge answers 503 for up to 50 s while its
 * running requests finish (`REQUEST_DRAIN_MS`, `src/server.ts`), then the updater starts the new one.
 */
const RESTART_WAIT_MS = 90_000

/** The shortest pause between two sends, so a `Retry-After: 0` does not resend in a tight loop. */
const MIN_PAUSE_MS = 1_000

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * `fetch` that waits out a bridge restart: a 503 with `Retry-After` is the bridge draining for an updater restart (#433), so wait
 * that long and send the same request again, until another answer arrives or `RESTART_WAIT_MS` has passed since the first 503.
 * After a 503, a rejected send is the port closed between the old bridge and the new one, and is sent again too. One retry
 * (docketship#522, #547) still met the drain: Save on the Thread limits card showed `PUT /api/limits failed: 503`.
 * The last answer is returned (or the last rejection thrown) when the time runs out.
 */
export async function fetchThroughRestart(path: string, init: RequestInit): Promise<Response> {
  const first = await browserFetch(path, init)
  const wait = retryAfterMs(first)
  if (wait === null) return first
  const deadline = browserNow() + RESTART_WAIT_MS
  let pause = Math.max(wait, MIN_PAUSE_MS)
  let last: { res: Response } | { error: unknown } = { res: first }
  while (browserNow() + pause <= deadline) {
    await sleep(pause)
    try {
      const res = await browserFetch(path, init)
      const next = retryAfterMs(res)
      if (next === null) return res
      last = { res }
      pause = Math.max(next, MIN_PAUSE_MS)
    } catch (error) {
      last = { error }
    }
  }
  if ('error' in last) throw last.error
  return last.res
}

/** A 502 or 504 is the proxy in front of the bridge giving up on a slow bridge, which may still have accepted the request. */
export const isProxyTimeout = (res: Response): boolean => res.status === 502 || res.status === 504

/**
 * The failure line for an answer with no error text of its own. A 502 or 504 comes from the proxy in front of the bridge when the
 * bridge is too slow to reply; a 503 with `Retry-After` is a bridge restart that outlasted `RESTART_WAIT_MS`.
 */
export function failedText(request: string, res: Response): string {
  const note =
    isProxyTimeout(res)
      ? ' (the hub did not answer in time; it may be overloaded, retry in a minute)'
      : retryAfterMs(res) !== null
        ? ' (the hub is restarting; retry in a minute)'
        : ''
  return `${request} failed: ${res.status}${note}`
}

/** A non-2xx answer, keeping its status so a caller can tell a refusal (4xx) from a blip (5xx). */
export class HttpFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
