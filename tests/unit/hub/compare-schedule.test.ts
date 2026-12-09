// docketship#3111: the store comparisons pass their `runOnce` to this schedule. A run that rejected left `run().finally(...)` with no handler, and the hub exited on it while Redis did not answer.
import { afterEach, describe, expect, it } from 'vitest'
import { createComparisonSchedule } from '../../../packages/hub/src/compare-schedule.ts'

const unhandled: string[] = []
const onUnhandled = (reason: unknown): void => void unhandled.push(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason))
afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
  unhandled.length = 0
})

describe('the comparison schedule (#3111)', () => {
  it('arms the next cycle after a run that rejects, and the rejection reaches a handler', async () => {
    process.on('unhandledRejection', onUnhandled)
    const armed: Array<{ run: () => void; delayMs: number }> = []
    const schedule = createComparisonSchedule({ random: () => 0.5, periodMs: 1_000, schedule: (run, delayMs) => {
      armed.push({ run, delayMs })
      return () => undefined
    } })
    let runs = 0
    schedule.start(async () => {
      runs += 1
      throw new Error("Stream isn't writeable and enableOfflineQueue options is false")
    })
    armed.shift()?.run()
    // A rejection is reported a tick after it goes unhandled.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runs).toBe(1)
    expect(unhandled).toEqual([])
    expect(armed.map((timer) => timer.delayMs)).toEqual([1_000])
  })
})
