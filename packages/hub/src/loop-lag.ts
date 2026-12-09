// A log line when the hub's event loop stalls. Agent replies time out at 10 s (agent-link.ts), and a blocked loop times them out with the agents healthy; this line tells the two apart.

/** The event loop delay histogram, in milliseconds (`monitorEventLoopDelay` reports nanoseconds; serve-live converts). */
export interface LoopDelay {
  maxMs(): number
  p99Ms(): number
  reset(): void
}

interface LoopLagTimers {
  setInterval(run: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export interface LoopLagOptions {
  delay: LoopDelay
  log: (line: string) => void
  timers: LoopLagTimers
  /** Default 60000. */
  everyMs?: number
  /** A window whose max delay is above this logs a line. Default 1000. */
  thresholdMs?: number
  /** Called with the window's max delay when it is above `freezeMs` (freeze-profile.ts starts a profile). */
  onFreeze?: (maxMs: number) => void
  /** Default 5000. */
  freezeMs?: number
}

/** Every `everyMs`, logs `hub: event loop lag max 4213 ms, p99 3901 ms over the last 60 s` when the window's max delay is above `thresholdMs`, calls `onFreeze` when it is above `freezeMs`, then resets the histogram. Returns a stop function. */
export function watchLoopLag(options: LoopLagOptions): () => void {
  const everyMs = options.everyMs ?? 60_000
  const thresholdMs = options.thresholdMs ?? 1000
  const freezeMs = options.freezeMs ?? 5000
  const handle = options.timers.setInterval(() => {
    const max = options.delay.maxMs()
    if (max > thresholdMs) options.log(`hub: event loop lag max ${Math.round(max)} ms, p99 ${Math.round(options.delay.p99Ms())} ms over the last ${Math.round(everyMs / 1000)} s`)
    if (max > freezeMs) options.onFreeze?.(max)
    options.delay.reset()
  }, everyMs)
  return () => options.timers.clearInterval(handle)
}
