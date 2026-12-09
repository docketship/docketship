// docketship#2610: `createRowDeadlines` arms one timer per key and owns no scan. A manual `schedule` stands in for `setTimeout`.
import { describe, expect, it } from 'vitest'
import { createRowDeadlines } from '../../packages/hub/src/row-deadlines.ts'

function rig() {
  const clock = { at: 1_000 }
  const timers: Array<{ fire: () => void; delay: number; cancelled: boolean }> = []
  const deadlines = createRowDeadlines({
    now: () => clock.at,
    schedule: (fire, delay) => {
      // A timer that has fired is spent, as `setTimeout`'s is.
      const timer = { fire: () => { timer.cancelled = true; fire() }, delay, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
  })
  return { clock, timers, deadlines, live: () => timers.filter((t) => !t.cancelled) }
}

describe('row deadlines', () => {
  it('arms one timer for the delay to the deadline and runs the callback once when it fires', () => {
    const r = rig()
    const fired: string[] = []
    r.deadlines.set('a', 6_000, () => fired.push('a'))
    expect(r.live().map((t) => t.delay)).toEqual([5_000])
    r.clock.at = 6_000
    r.live()[0]?.fire()
    expect(fired).toEqual(['a'])
    expect(r.deadlines.has('a')).toBe(false)
  })

  it('replaces the timer of a key that is set again, and cancel drops it', () => {
    const r = rig()
    r.deadlines.set('a', 6_000, () => undefined)
    r.deadlines.set('a', 9_000, () => undefined)
    expect(r.live().map((t) => t.delay)).toEqual([8_000])
    r.deadlines.cancel('a')
    expect(r.live()).toEqual([])
  })

  it('arms again when its timer fires before the deadline, as a clamped delay does', () => {
    const r = rig()
    const fired: number[] = []
    r.deadlines.set('a', 6_000, () => fired.push(r.clock.at))
    r.clock.at = 3_000
    r.live()[0]?.fire()
    expect(fired).toEqual([])
    expect(r.live().map((t) => t.delay)).toEqual([3_000])
    r.clock.at = 6_000
    r.live()[0]?.fire()
    expect(fired).toEqual([6_000])
  })

  it('runs a deadline already past with no delay', () => {
    const r = rig()
    r.deadlines.set('a', 500, () => undefined)
    expect(r.live().map((t) => t.delay)).toEqual([0])
  })
})
