// #2584 phase P5 (reqts/hub-event-derive.md rule 7): a loop that survives gets a random phase at start and jitter on each period, so two loops with the same period never wake in the same
// millisecond and a hub restart does not line them up. A fake scheduler records each delay; no real timer runs.
import { describe, expect, it } from 'vitest'
import { createLoopStarter, type LoopTimers } from '../../../packages/hub/src/jittered-loop.ts'

/** A seeded generator in [0, 1), so a test fixes the phases. */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}

/** A scheduler that holds each armed run with its absolute due time; `advanceTo` fires the due ones in time order. */
function fakeClock() {
  let now = 0
  const armed: Array<{ at: number; run: () => void; live: boolean }> = []
  const timers = (random: () => number): LoopTimers => ({
    random,
    schedule: (run, delayMs) => {
      const entry = { at: now + delayMs, run, live: true }
      armed.push(entry)
      return () => { entry.live = false }
    },
  })
  const advanceTo = async (to: number, onFire: (at: number) => void): Promise<void> => {
    for (;;) {
      const due = armed.filter((entry) => entry.live && entry.at <= to).sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      due.live = false
      now = due.at
      onFire(now)
      due.run()
      await Promise.resolve()
      await Promise.resolve()
    }
    now = to
  }
  return { timers, advanceTo, armed }
}

describe('jittered loops (#2584 P5)', () => {
  it('five loops with the same 60 s period, started together, never wake in the same millisecond over an hour', async () => {
    const clock = fakeClock()
    const start = createLoopStarter(clock.timers(seeded(7)))
    for (let loop = 0; loop < 5; loop += 1) start(() => undefined, 60_000)
    const fired: number[] = []
    await clock.advanceTo(3_600_000, (at) => fired.push(at))
    expect(fired.length).toBeGreaterThan(200)
    expect(new Set(fired).size).toBe(fired.length)
  })

  it('arms the first wake inside one period and each later wake inside 0.8 to 1.2 periods', async () => {
    const clock = fakeClock()
    const start = createLoopStarter(clock.timers(seeded(11)))
    const at: number[] = []
    start(() => undefined, 60_000)
    await clock.advanceTo(1_000_000, (time) => at.push(time))
    expect(at[0]).toBeGreaterThanOrEqual(0)
    expect(at[0]).toBeLessThan(60_000)
    const gaps = at.slice(1).map((time, i) => time - (at[i] ?? 0))
    expect(gaps.length).toBeGreaterThan(10)
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(48_000)
      expect(gap).toBeLessThan(72_000)
    }
    expect(new Set(gaps).size).toBeGreaterThan(1)
  })

  it('starts the same loop from two different restarts at different phases', () => {
    const delayOf = (seed: number): number => {
      const clock = fakeClock()
      createLoopStarter(clock.timers(seeded(seed)))(() => undefined, 60_000)
      return clock.armed[0]?.at ?? -1
    }
    expect(delayOf(1)).not.toBe(delayOf(2))
  })

  it('runs the next period after an async run settles, and a throwing run does not stop the loop', async () => {
    const clock = fakeClock()
    const start = createLoopStarter(clock.timers(() => 0.5))
    let runs = 0
    start(async () => {
      runs += 1
      throw new Error('boom')
    }, 1000)
    await clock.advanceTo(5000, () => undefined)
    expect(runs).toBeGreaterThan(2)
  })

  it('cancels at the returned stop', async () => {
    const clock = fakeClock()
    const stop = createLoopStarter(clock.timers(() => 0.5))(() => undefined, 1000)
    stop()
    const fired: number[] = []
    await clock.advanceTo(10_000, (at) => fired.push(at))
    expect(fired).toEqual([])
  })
})

describe('the hub arms its repeating loops through the injected scheduler (#2584 P5)', () => {
  it('arms the ledger safety read, the backfill, the journal archive and the agent-link sweep at four different delays, none of them its base period', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { createMemoryStateStore } = await import('../../../src/state/memory-state-store.ts')
    const { startHubServer } = await import('../../../packages/hub/src/serve.ts')
    const dir = mkdtempSync(join(tmpdir(), 'jittered-loops-'))
    const delays: number[] = []
    const random = seeded(5)
    const hub = await startHubServer({
      port: 0,
      token: 'test-token',
      version: 'test',
      store: createMemoryStateStore(),
      repos: () => [],
      log: () => undefined,
      journalDir: dir,
      timers: { random, schedule: (_run, delayMs) => { delays.push(delayMs); return () => undefined } },
    })
    try {
      const bases = [300_000, 15 * 60_000, 3_600_000, 10 * 60_000]
      const firsts = delays.filter((delay) => delay < 3_600_000 * 1.2)
      expect(firsts.length).toBeGreaterThanOrEqual(4)
      expect(new Set(firsts).size).toBe(firsts.length)
      for (const base of bases) expect(delays).not.toContain(base)
      expect(delays).not.toContain(10_000)
    } finally {
      await hub.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
