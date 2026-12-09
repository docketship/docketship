// STL-12: the hub observes its rows for the row log after each change, not only when a page reads them. A read-driven observation stamps a transition with the read's time and folds
// several changes between two reads into one transition. This observer runs the derive (which calls `observeCore`) when the hub's change signal fires, at most once per `intervalMs`.

/** The most often the observer derives: a burst of changes within this many milliseconds becomes one derive at the window's end. */
const ROW_LOG_OBSERVE_EVERY_MS = 1000

export interface RowLogObserverDeps {
  /** The hub's change signal (`HubOptions.liveWake`): calls `wake` after a commit, a delivery applied, a ledger or agent change. Returns the function that stops listening. */
  subscribe: (wake: () => void) => () => void
  /** Derives the rows now when anything they read has changed, which logs their transitions. Resolves when the derive and its observation finish. */
  derive: () => Promise<unknown>
  /** Milliseconds on a monotonic clock. Default `performance.now`. */
  now?: () => number
  intervalMs?: number
  warn: (message: string) => void
}

/** Starts listening; the returned function stops it and clears the pending timer. A derive in flight finishes. */
export function startRowLogObserver(deps: RowLogObserverDeps): () => void {
  const now = deps.now ?? ((): number => performance.now())
  const interval = deps.intervalMs ?? ROW_LOG_OBSERVE_EVERY_MS
  let stopped = false
  let running = false
  let dirty = false
  let lastStart = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | undefined

  const schedule = (): void => {
    if (stopped || running || timer !== undefined || !dirty) return
    const wait = Math.max(0, interval - (now() - lastStart))
    timer = setTimeout(() => {
      timer = undefined
      void run()
    }, wait)
    timer.unref()
  }

  const run = async (): Promise<void> => {
    if (stopped || running || !dirty) return
    running = true
    dirty = false
    lastStart = now()
    try {
      await deps.derive()
    } catch (error) {
      deps.warn(`row log: the derive after a change failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      running = false
      schedule()
    }
  }

  const off = deps.subscribe(() => {
    dirty = true
    schedule()
  })
  return () => {
    stopped = true
    off()
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
}
