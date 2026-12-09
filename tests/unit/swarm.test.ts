import { describe, expect, it } from 'vitest'
import { formatSwarm, percentile, runSwarm, summarizeSwarm, type SwarmRun } from '../../src/verify/swarm.js'

// docketship#953: the pure half of `docketship swarm`: percentiles, the pass rate with gaps, and the report lines.
const SHA = 'a'.repeat(40)
const run = (index: number, status: SwarmRun['status'], ms: number | null): SwarmRun => ({ index, status, sha: SHA, ms, buildMs: ms === null ? null : 100, detail: status === 'pass' ? 'rows >= 1' : status === 'fail' ? 'rows >= 1: the page lists 0 rows' : 'the feed answered 502' })

describe('percentile', () => {
  it('uses the nearest rank', () => {
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    expect(percentile(values, 50)).toBe(50)
    expect(percentile(values, 95)).toBe(100)
    expect(percentile([7], 95)).toBe(7)
  })

  it('sorts its input and has none for an empty list', () => {
    expect(percentile([30, 10, 20], 50)).toBe(20)
    expect(percentile([], 50)).toBeNull()
  })
})

describe('summarizeSwarm', () => {
  it('keeps a gap in the denominator and out of the pass count', () => {
    const summary = summarizeSwarm([run(1, 'pass', 100), run(2, 'pass', 200), run(3, 'gap', null), run(4, 'fail', 400)])
    expect(summary).toMatchObject({ n: 4, pass: 2, fail: 1, gap: 1, passRate: 0.5 })
  })

  it('times only the runs that completed', () => {
    const summary = summarizeSwarm([run(1, 'pass', 100), run(2, 'gap', null), run(3, 'fail', 300)])
    expect(summary.completed).toBe(2)
    expect(summary.p50).toBe(100)
    expect(summary.p95).toBe(300)
  })

  it('has no p50 or p95 when every run dropped out', () => {
    const summary = summarizeSwarm([run(1, 'gap', null), run(2, 'gap', null)])
    expect(summary).toMatchObject({ pass: 0, gap: 2, passRate: 0, p50: null, p95: null })
  })
})

describe('formatSwarm', () => {
  it('prints one line per run with its sha, then the pass rate, p50 and p95', () => {
    const text = formatSwarm('start-thread/start-offered', 'beta', [run(1, 'pass', 1200), run(2, 'gap', null)])
    expect(text).toContain('swarm start-thread/start-offered n=2 env=beta')
    expect(text).toContain(`run 1: pass 1200 ms (build 100 ms) sha ${SHA}`)
    expect(text).toContain(`run 2: gap sha ${SHA} (requested): the feed answered 502`)
    expect(text).toContain('pass rate: 1/2 (50%), fail 0, gap 1')
    expect(text).toContain('p50: 1200 ms, p95: 1200 ms (1 completed run)')
  })
})

describe('runSwarm', () => {
  it('runs N calls with at most `parallel` in flight and turns a thrown call into a gap', async () => {
    let inFlight = 0
    let peak = 0
    const runs = await runSwarm({
      n: 6,
      parallel: 2,
      sha: SHA,
      call: async (index) => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 5))
        inFlight -= 1
        if (index === 3) throw new Error('socket hang up')
        return { ref: 'a/b', sha: SHA, ok: true, detail: 'ok', ms: 10, buildMs: 5 }
      },
    })
    expect(peak).toBe(2)
    expect(runs.map((r) => r.status)).toEqual(['pass', 'pass', 'gap', 'pass', 'pass', 'pass'])
    expect(runs[2]).toMatchObject({ ms: null, sha: SHA, detail: 'socket hang up' })
  })
})
