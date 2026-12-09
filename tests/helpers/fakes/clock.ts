// #1070: the one fake Clock. Up, a manual clock: timers fire only when a test calls `fireNext`. Faults: `down` (timers never fire), `slow`
// (timers fire after twice their delay), `flapping` (every second timer is dropped, the first first), `rate-limited` (a timer fires no sooner
// than one second after it is set), `partial` (`now()` loses half of each tick).
import type { Clock } from '../../../src/ports/types.js'
import { faultInjector, type Fault, type FaultInjector } from './fault.js'

export interface FakeClock extends Clock {
  readonly fault: FaultInjector
  /** Moves time forward without firing anything. */
  tick(ms: number): void
  /** Moves time forward by `ms`, firing each timer that comes due on the way, earliest first. */
  advance(ms: number): void
  /** Moves time to the earliest scheduled timer and fires it; resolves to that time, or `null` when nothing is scheduled. */
  fireNext(): number | null
  scheduled(): number
}

export function fakeClock(start: number, fault: Fault = 'up'): FakeClock {
  const injector = faultInjector({ fault })
  let current = start
  let lag = 0
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const clock: FakeClock = {
    fault: injector,
    now: () => current - lag,
    setTimeout(fn, ms) {
      seq += 1
      const id = seq
      const v = injector.next()
      if (v !== 'down') {
        const delay = v === 'slow' ? ms * 2 : v === 'rate-limited' ? Math.max(ms, 1000) : ms
        timers.set(id, { at: current + delay, fn })
      }
      return () => {
        timers.delete(id)
      }
    },
    tick(ms) {
      current += ms
      if (injector.mode() === 'partial') lag += ms / 2
    },
    fireNext() {
      const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0]
      if (next === undefined) return null
      timers.delete(next[0])
      current = Math.max(current, next[1].at)
      next[1].fn()
      return current
    },
    advance(ms) {
      const end = current + ms
      while ([...timers.values()].some((timer) => timer.at <= end)) clock.fireNext()
      current = end
    },
    scheduled: () => timers.size,
  }
  return clock
}
