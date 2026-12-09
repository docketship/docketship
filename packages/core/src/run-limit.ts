// docketship#2496: a done-check run is not awaited by the tick, but the tick runs one at a time, so a run that never settles holds every later green head back until a restart.
/** The most a done-check run may take before the bridge and the hub's launch runner stop waiting on it. It sits under the agent link's 30-minute check timeout, so the limit fires first and writes the `failed` record. */
export const DONE_CHECK_LIMIT_MS = 25 * 60_000

/** Settles with `work`, or rejects with this error once `ms` pass. The late result of `work` is dropped; `onLimit` runs when the limit fires, to stop `work` itself (docketship#2559). */
export class RunLimitError extends Error {
  constructor(readonly limitMs: number) {
    super(`the run did not finish within ${Math.round(limitMs / 1000)} s`)
    this.name = 'RunLimitError'
  }
}

export function withRunLimit<T>(work: Promise<T>, ms: number, onLimit?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new RunLimitError(ms))
      onLimit?.()
    }, ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
