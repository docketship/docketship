import { activeTimeout } from './active-timeout.js'

/** #860: the longest any one T3 request (HTTP, or the RPC socket) may run before the bridge aborts it. A sleeping host accepts or half-holds TCP and never answers. */
export const T3_REQUEST_TIMEOUT_MS = 30_000

export interface Deadline {
  /** Aborts when `ms` of active time pass. Pass it to `fetch`: it covers the response and the body read. */
  signal: AbortSignal
  /** Stops the timer once the request is done. */
  cancel(): void
}

/** #860: an AbortSignal that fires after `ms` of active time (#472: a busy event loop does not count against the request). */
export function requestDeadline(ms: number): Deadline {
  const controller = new AbortController()
  const timer = activeTimeout(ms, () => controller.abort(new Error(`no answer within ${ms} ms`)))
  return { signal: controller.signal, cancel: () => timer.cancel() }
}
