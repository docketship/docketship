// #2584 phase P5 (reqts/hub-event-derive.md rule 7): the one way a hub loop that survives arms its timer. The first wake lands at a random offset inside one period and each later period is the base
// times a factor in [0.8, 1.2), so two loops with the same period do not wake together and a restart does not line them up. A loop never overlaps itself: the next wake is armed after `run` settles.
import { createComparisonSchedule } from './compare-schedule.ts'

export interface LoopTimers {
  /** A number in [0, 1). Production passes `Math.random`; a test fixes the phases. */
  random: () => number
  /** Runs `run` once after `delayMs`; returns the function that cancels it. */
  schedule: (run: () => void, delayMs: number) => () => void
}

/** Arms `run` every `periodMs` (jittered) and returns the function that stops the loop. A throw or rejection from `run` is dropped: the caller's own `run` reports its failures. */
export type StartLoop = (run: () => unknown, periodMs: number) => () => void

/** Production timers: `setTimeout`, unref'd so a loop alone never keeps the process alive. */
export const realLoopTimers: LoopTimers = {
  random: Math.random,
  schedule: (run, delayMs) => {
    const timer = setTimeout(run, delayMs)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

export function createLoopStarter(timers: LoopTimers = realLoopTimers): StartLoop {
  return (run, periodMs) => {
    const schedule = createComparisonSchedule({ ...timers, periodMs, spacingMs: 0 })
    schedule.start(async () => {
      try {
        await run()
      } catch {
        // The loop goes on; `run` owns its error report.
      }
    })
    return () => schedule.stop()
  }
}
