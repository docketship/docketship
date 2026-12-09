// docketship#2762: a page read answers from the value the hub already holds. The first read waits for the source once. After that a read returns the held value at once, and a read that finds it
// older than `ttlMs` also starts one background load; the next read after it settles returns the new value. A read starts the refresh, so no timer ticks (#2584 rule 7). A failed background
// load keeps the held value and waits `ttlMs` before another load starts, so a down source is not retried on every read.

export interface HeldRead<T> {
  /** The held value; waits for the source only when nothing is held yet. A cold load that fails rejects, and the next read loads again. */
  read(): Promise<T>
  /** Loads after any load now running, and replaces the held value; a caller that just wrote the source waits on it so its next read shows the write. */
  refresh(): Promise<T>
}

/** How long a page read counts as fresh before a read starts one background load. A pref, a policy model or a mirror change shows within this window plus one load. */
export const PAGE_READ_TTL_MS = 5_000

export interface HeldReadOptions {
  /** How long a loaded value counts as fresh. */
  ttlMs: number
  now: () => number
}

export function createHeldRead<T>(load: () => Promise<T>, options: HeldReadOptions): HeldRead<T> {
  let held: { value: T; at: number } | undefined
  let loading: Promise<T> | undefined
  /** Concurrent loads share one source call. */
  const start = (): Promise<T> => {
    const at = options.now()
    const run = load().then(
      (value) => {
        held = { value, at: options.now() }
        return value
      },
      (error: unknown) => {
        // A failed refresh keeps the old value, and counts as an attempt so the next one waits a full ttl.
        if (held !== undefined) held = { value: held.value, at }
        throw error
      },
    )
    loading = run
    const clear = (): void => {
      if (loading === run) loading = undefined
    }
    run.then(clear, clear)
    return run
  }
  return {
    async read() {
      if (held === undefined) return loading ?? start()
      if (options.now() - held.at >= options.ttlMs && loading === undefined) start().catch(() => undefined)
      return held.value
    },
    refresh() {
      // A load already running may have read the source before the caller's write, so the refresh starts one more after it.
      return loading === undefined ? start() : loading.then(start, start)
    },
  }
}
