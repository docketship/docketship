// docketship#2610 (reqts/design-principles.md principle 0): one deadline per item, not a timer that walks all items. A caller sets a deadline for one key; the hub arms one timer for it and
// cancels that timer when the caller cancels or sets the key again. The timer itself comes through `schedule`, so a test drives a manual one and `serve.ts` passes `setTimeout`.
// A timer that fires early (a delay past the platform's maximum is clamped) arms itself again until the deadline has passed.

export interface RowDeadlines {
  /** Runs `fire` once at `atMs` (epoch ms), replacing any deadline already set for `key`. */
  set(key: string, atMs: number, fire: () => void): void
  /** Drops the deadline of `key`; nothing runs. */
  cancel(key: string): void
  has(key: string): boolean
}

export interface RowDeadlinesOptions {
  now: () => number
  /** Runs `fire` after `delayMs` and returns the function that cancels it. */
  schedule: (fire: () => void, delayMs: number) => () => void
}

export function createRowDeadlines(options: RowDeadlinesOptions): RowDeadlines {
  const cancels = new Map<string, () => void>()
  const arm = (key: string, atMs: number, fire: () => void): void => {
    const cancel = options.schedule(() => {
      cancels.delete(key)
      if (options.now() < atMs) return arm(key, atMs, fire)
      fire()
    }, Math.max(0, atMs - options.now()))
    cancels.set(key, cancel)
  }
  return {
    set(key, atMs, fire) {
      cancels.get(key)?.()
      arm(key, atMs, fire)
    },
    cancel(key) {
      cancels.get(key)?.()
      cancels.delete(key)
    },
    has: (key) => cancels.has(key),
  }
}
