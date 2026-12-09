import { toError } from '../../src/util/errors.js'

/**
 * Rejects when `work` has not settled after `ms`, so a call to a hung store or peer reaches its caller's catch.
 * `what` names the call (`<what> timed out after <ms> ms`), or builds the whole message from `ms`. `fail` builds the rejection from that message (an `Error` by default).
 */
export function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  what: string | ((ms: number) => string),
  fail: (message: string) => Error = (message) => new Error(message),
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(fail(typeof what === 'string' ? `${what} timed out after ${ms} ms` : what(ms))), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(toError(error))
      },
    )
  })
}
