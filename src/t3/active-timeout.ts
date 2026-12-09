import { ports } from '../ports/index.js'

export interface ActiveTimeout {
  cancel(): void
}

/**
 * #472: a `setTimeout` or `AbortSignal.timeout` counts the time the bridge's event loop spends on other work (row derives, GitHub
 * reads), so a port that answers in 50 ms still times out when the loop was busy for 2 s. This timer ticks every `tickMs` and credits
 * at most `tickMs` per tick, so a stall adds one tick to the count instead of its whole length. `onTimeout` gets the wall-clock ms
 * elapsed, which is longer than `limitMs` after a stall.
 *
 * #2063: the default tick is a tenth of the limit, at most 100 ms, so a stall costs at most 10% of any limit. A 100 ms tick on a
 * 200 ms limit left one tick of budget after a stall, and a loaded machine spent it descheduled.
 */
export function activeTimeout(
  limitMs: number,
  onTimeout: (elapsedMs: number) => void,
  tickMs = Math.min(100, limitMs / 10),
): ActiveTimeout {
  const start = ports().clock.now()
  let last = start
  let active = 0
  const timer = setInterval(() => {
    const now = ports().clock.now()
    active += Math.min(now - last, tickMs)
    last = now
    if (active < limitMs) return
    clearInterval(timer)
    onTimeout(now - start)
  }, tickMs)
  return { cancel: () => clearInterval(timer) }
}
