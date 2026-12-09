// The hub's log diagnostics: a time on every line, and a line when the event loop stalls. A stall on 2026-11-25 (every agent reply timing out from 09:11 to 10:57) left a log with no
// times and no sign of whether the hub's own loop was blocked.
import { describe, expect, it } from 'vitest'
import { stampConsole, stampLine } from '../../packages/hub/src/log-stamp.ts'
import { watchLoopLag, type LoopDelay } from '../../packages/hub/src/loop-lag.ts'
import { createFreezeProfiler } from '../../packages/hub/src/freeze-profile.ts'

const AT = new Date('2026-11-25T15:52:23.000Z')

describe('stampLine', () => {
  it('puts the ISO time before the line', () => {
    expect(stampLine(AT, 'hub launch: autostart story:acme/app#7 failed')).toBe('2026-11-25T15:52:23.000Z hub launch: autostart story:acme/app#7 failed')
  })
})

describe('stampConsole', () => {
  it('stamps the first argument of log, warn and error, and passes the rest through', () => {
    const written: unknown[][] = []
    const target = { log: (...args: unknown[]) => written.push(['log', ...args]), warn: (...args: unknown[]) => written.push(['warn', ...args]), error: (...args: unknown[]) => written.push(['error', ...args]) }
    stampConsole(target, () => AT)
    target.log('one', 2)
    target.warn('two')
    target.error(new Error('three'))
    expect(written.map((args) => args.slice(0, 2))).toEqual([
      ['log', '2026-11-25T15:52:23.000Z one'],
      ['warn', '2026-11-25T15:52:23.000Z two'],
      ['error', '2026-11-25T15:52:23.000Z'],
    ])
    expect(written[0]).toEqual(['log', '2026-11-25T15:52:23.000Z one', 2])
    expect(written[2]?.[2]).toBeInstanceOf(Error)
  })
})

function fakeDelay(maxMs: number, p99Ms: number): LoopDelay & { resets: number } {
  const delay = { resets: 0, maxMs: () => maxMs, p99Ms: () => p99Ms, reset: () => void delay.resets++ }
  return delay
}

function fakeInterval(): { tick(): void; cleared: boolean; ms: number | undefined; setInterval: (fn: () => void, ms: number) => unknown; clearInterval: (handle: unknown) => void } {
  let run: (() => void) | undefined
  const timers = {
    cleared: false,
    ms: undefined as number | undefined,
    tick: () => run?.(),
    setInterval: (fn: () => void, ms: number) => {
      run = fn
      timers.ms = ms
      return 'handle'
    },
    clearInterval: (handle: unknown) => {
      if (handle === 'handle') timers.cleared = true
    },
  }
  return timers
}

describe('watchLoopLag', () => {
  it('logs the max and p99 delay of a minute whose max passed 1000 ms, and resets the histogram', () => {
    const lines: string[] = []
    const delay = fakeDelay(4213.4, 3901.2)
    const timers = fakeInterval()
    watchLoopLag({ delay, log: (line) => lines.push(line), timers })
    timers.tick()
    expect(timers.ms).toBe(60_000)
    expect(lines).toEqual(['hub: event loop lag max 4213 ms, p99 3901 ms over the last 60 s'])
    expect(delay.resets).toBe(1)
  })

  it('logs nothing for a minute whose max stayed at or under 1000 ms, and still resets', () => {
    const lines: string[] = []
    const delay = fakeDelay(1000, 40)
    const timers = fakeInterval()
    watchLoopLag({ delay, log: (line) => lines.push(line), timers })
    timers.tick()
    expect(lines).toEqual([])
    expect(delay.resets).toBe(1)
  })

  it('hands a minute whose max passed 5000 ms to onFreeze, and not one at or under it', () => {
    const freezes: number[] = []
    const timers = fakeInterval()
    let max = 6350
    const delay = { maxMs: () => max, p99Ms: () => 260, reset: () => undefined }
    watchLoopLag({ delay, log: () => undefined, timers, onFreeze: (ms) => freezes.push(ms) })
    timers.tick()
    max = 5000
    timers.tick()
    expect(freezes).toEqual([6350])
  })

  it('stops its interval when the returned function runs', () => {
    const timers = fakeInterval()
    const stop = watchLoopLag({ delay: fakeDelay(0, 0), log: () => undefined, timers })
    stop()
    expect(timers.cleared).toBe(true)
  })
})

// A freeze over 5 s starts a 10-minute profile: freezes come in runs (57 minutes over 5 s and 443 over 3 s from 2026-11-29 09:41 to 2026-11-30 20:00), so the profile catches the next one.
describe('createFreezeProfiler', () => {
  const HOUR = 3_600_000
  const capture = (): { profiler: ReturnType<typeof createFreezeProfiler>; lines: string[]; calls: number[]; clock: { at: number }; finish: () => Promise<void> } => {
    const lines: string[] = []
    const calls: number[] = []
    const clock = { at: Date.parse('2026-11-30T08:02:55Z') }
    let resolve: (() => void) | undefined
    const profiler = createFreezeProfiler({
      log: (line) => lines.push(line),
      now: () => clock.at,
      profile: (ms) => {
        calls.push(ms)
        return new Promise((done) => {
          resolve = () => done({ file: '/state/heal/cpu-2026-11-30T08-02-55.000Z.cpuprofile', longest: { ms: 6212.4, top: [{ name: 'all', selfMs: 3010.2 }, { name: '(garbage collector)', selfMs: 1504.9 }, { name: 'compareMachine (serve-live.js:16)', selfMs: 620 }, { name: 'extra', selfMs: 1 }] } })
        })
      },
    })
    const finish = async (): Promise<void> => {
      resolve?.()
      await new Promise((r) => setImmediate(r))
    }
    return { profiler, lines, calls, clock, finish }
  }

  it('profiles the next 10 minutes after a freeze and logs the longest busy run with its three hottest functions', async () => {
    const { profiler, lines, calls, finish } = capture()
    profiler.onFreeze(6350.2)
    expect(calls).toEqual([600_000])
    expect(lines).toEqual(['hub: freeze of 6350 ms; profiling the next 10 min'])
    await finish()
    expect(lines[1]).toBe('hub: freeze profile /state/heal/cpu-2026-11-30T08-02-55.000Z.cpuprofile: longest busy run 6212 ms; all 3010 ms, (garbage collector) 1505 ms, compareMachine (serve-live.js:16) 620 ms')
  })

  it('starts no second profile while one runs, nor within 2 h of the last start', async () => {
    const { profiler, calls, clock, finish } = capture()
    profiler.onFreeze(6000)
    profiler.onFreeze(9000)
    expect(calls).toHaveLength(1)
    await finish()
    clock.at += 2 * HOUR - 1
    profiler.onFreeze(7000)
    expect(calls).toHaveLength(1)
    clock.at += 1
    profiler.onFreeze(7000)
    expect(calls).toHaveLength(2)
  })

  it('logs a failed profile and allows the next one after the 2 h wait', async () => {
    const lines: string[] = []
    const clock = { at: 0 }
    const calls: number[] = []
    const profiler = createFreezeProfiler({ log: (line) => lines.push(line), now: () => clock.at, profile: async (ms) => { calls.push(ms); throw new Error('Profiler is already enabled') } })
    profiler.onFreeze(5200)
    await new Promise((r) => setImmediate(r))
    expect(lines).toEqual(['hub: freeze of 5200 ms; profiling the next 10 min', 'hub: freeze profile failed: Profiler is already enabled'])
    clock.at = 2 * HOUR
    profiler.onFreeze(5200)
    expect(calls).toHaveLength(2)
  })
})
