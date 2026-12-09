// docketship#3005: the agent reports the share of CPU time not idle over the last 60 s, from `os.cpus()` tick readings, because the macOS load average counts threads waiting on I/O.
import { describe, expect, it } from 'vitest'
import { cpuTicksOf, createCpuBusySampler, type CpuTicks } from '../../../packages/agent/src/cpu-busy.ts'

describe('cpuTicksOf', () => {
  it('sums idle and every state of every core', () => {
    const cpus = [
      { times: { user: 10, nice: 1, sys: 5, idle: 80, irq: 4 } },
      { times: { user: 20, nice: 0, sys: 10, idle: 60, irq: 10 } },
    ]
    expect(cpuTicksOf(cpus)).toEqual({ idle: 140, total: 200 })
  })
})

/** A sampler over scripted tick readings and a clock the test moves. */
function sampler(readings: CpuTicks[], windowMs?: number) {
  let at = 0
  const queue = [...readings]
  const sample = createCpuBusySampler(() => queue.shift() ?? { idle: 0, total: 0 }, () => at, windowMs)
  return { sample, advance: (ms: number) => void (at += ms) }
}

describe('createCpuBusySampler', () => {
  it('reads 82% idle over 60 s as 0.18 busy', () => {
    const s = sampler([{ idle: 0, total: 0 }, { idle: 820, total: 1000 }])
    s.advance(60_000)
    expect(s.sample()).toBeCloseTo(0.18, 10)
  })

  it('reads from the construction reading, so the first sample has a baseline', () => {
    const s = sampler([{ idle: 100, total: 200 }, { idle: 100, total: 300 }])
    s.advance(10_000)
    expect(s.sample()).toBe(1)
  })

  it('measures only the last 60 s once older readings are past the window', () => {
    // 0-60 s fully idle, 60-120 s fully busy: at 120 s the window holds only the busy minute.
    const s = sampler([{ idle: 0, total: 0 }, { idle: 600, total: 600 }, { idle: 600, total: 1200 }], 60_000)
    s.advance(60_000)
    expect(s.sample()).toBe(0)
    s.advance(60_000)
    expect(s.sample()).toBe(1)
  })

  it('answers undefined when no ticks passed since the baseline', () => {
    const s = sampler([{ idle: 5, total: 10 }, { idle: 5, total: 10 }])
    expect(s.sample()).toBeUndefined()
  })
})
