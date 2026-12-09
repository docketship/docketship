// docketship#4618: reports a blocked event loop. While the loop is blocked the agent answers no hub command, and nothing else in its log shows that.
const TICK_MS = 50
const BLOCKED_MS = 1000

/** Calls `report` with the milliseconds between two ticks of a 50 ms timer when they reach 1000, so every block of 1 s or more is reported once it ends. */
export function watchLoopDelay(report: (gapMs: number) => void): { stop(): void } {
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    if (now - last >= BLOCKED_MS) report(Math.round(now - last))
    last = now
  }, TICK_MS)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
