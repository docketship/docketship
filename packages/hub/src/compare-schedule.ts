// #2584 phases P2 and P3: the schedule the state-store-to-SQLite comparisons share. A cycle runs at a jittered interval of about ten minutes: a random phase at start and jitter on each period,
// so no other loop shares its wake and a restart does not align it (reqts/hub-event-derive.md, rule 7). `pause` spaces the units of one cycle (repos, machines, record batches).

const DEFAULT_PERIOD_MS = 600_000
const DEFAULT_SPACING_MS = 2_000
/** Each period is the base times a factor in [0.8, 1.2). */
const JITTER = 0.2

export interface ComparisonScheduleOptions {
  /** A number in [0, 1). Injected so a test fixes the phase; production passes `Math.random`. */
  random: () => number
  /** Runs `run` once after `delayMs` and returns the function that cancels it. Production wraps `setTimeout`. */
  schedule: (run: () => void, delayMs: number) => () => void
  /** The base period between cycles. Default 10 minutes. */
  periodMs?: number
  /** The base pause between two units of one cycle (jittered by 0.5 to 1.5 times). 0 runs them back to back. Default 2 s. */
  spacingMs?: number
}

export interface ComparisonSchedule {
  /** Arms the first cycle at a random offset inside one period; each cycle arms the next one after `run` settles. A rejection from `run` is dropped: `run` reports its own failures. A second call, or a call after `stop`, does nothing. */
  start(run: () => Promise<unknown>): void
  stop(): void
  stopped(): boolean
  /** Resolves after the jittered spacing. */
  pause(): Promise<void>
}

export function createComparisonSchedule(options: ComparisonScheduleOptions): ComparisonSchedule {
  const { random, schedule } = options
  const periodMs = options.periodMs ?? DEFAULT_PERIOD_MS
  const spacingMs = options.spacingMs ?? DEFAULT_SPACING_MS
  let stopped = false
  let cancel: (() => void) | undefined
  const arm = (run: () => Promise<unknown>, delayMs: number): void => {
    const next = (): void => {
      if (!stopped) arm(run, periodMs * (1 - JITTER + 2 * JITTER * random()))
    }
    // docketship#3111: `run().finally(next)` handed a rejected run on to a promise nobody held, and the hub exited on it while the state store did not answer. The run logs its own failures.
    cancel = schedule(() => void run().then(next, next), delayMs)
  }
  return {
    start(run) {
      if (stopped || cancel !== undefined) return
      arm(run, random() * periodMs)
    },
    stop() {
      stopped = true
      cancel?.()
    },
    stopped: () => stopped,
    pause: () => (spacingMs <= 0 ? Promise.resolve() : new Promise((resolve) => void schedule(resolve, spacingMs * (0.5 + random())))),
  }
}
