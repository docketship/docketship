/** docketship#363: how many done-check runs one agent machine runs at once. A consumer repo's check spawns a multi-worker test suite and docker containers, so unlimited runs across PRs pushed the load average past 75. */
export const DEFAULT_MAX_CONCURRENT_CHECKS = 2

export interface CheckSlots {
  /**
   * Resolves with a release function once a slot is free; calling it twice frees one slot. A run over the cap waits in arrival order.
   * A `signal` that aborts while the run waits (or before it asks) removes it from the queue and rejects with the signal's reason, so the run never starts.
   */
  acquire(signal: AbortSignal): Promise<() => void>
}

interface Waiter {
  grant: () => void
  reject: (reason: unknown) => void
  signal: AbortSignal
  onAbort: () => void
}

export function createCheckSlots(max: number): CheckSlots {
  let active = 0
  const queue: Waiter[] = []
  const release = (): void => {
    const next = queue.shift()
    if (next === undefined) {
      active -= 1
      return
    }
    next.signal.removeEventListener('abort', next.onAbort)
    next.grant()
  }
  const releaseOnce = (): (() => void) => {
    let freed = false
    return () => {
      if (freed) return
      freed = true
      release()
    }
  }
  return {
    acquire(signal) {
      if (signal.aborted) return Promise.reject(signal.reason)
      if (active < max) {
        active += 1
        return Promise.resolve(releaseOnce())
      }
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          signal,
          grant: () => resolve(releaseOnce()),
          reject,
          onAbort: () => {
            const at = queue.indexOf(waiter)
            if (at !== -1) queue.splice(at, 1)
            reject(signal.reason)
          },
        }
        queue.push(waiter)
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      })
    },
  }
}
