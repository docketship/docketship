// #3586: `scripts/profile-hub.ts` records a CPU profile of the running hub and summarizes it; the HUBLOAD stories measure a burst with it. The summary is the tested part: busy time leaves out
// `(idle)`, a frame's inclusive time counts each sample once however deep the frame repeats, and a `--frame` pattern reports how many separate runs it had and their total.
import { describe, expect, it } from 'vitest'
import { summarizeProfile, type CpuProfile } from '../../scripts/profile-hub.ts'

const frame = (functionName: string, url = '', lineNumber = 0) => ({ functionName, url, lineNumber })

/** root > (idle); root > tick > readSet > listLedger; root > spawn (native). Samples 1 ms apart. */
const PROFILE: CpuProfile = {
  startTime: 0,
  endTime: 10_000,
  nodes: [
    { id: 1, callFrame: frame('(root)'), children: [2, 3, 6] },
    { id: 2, callFrame: frame('(idle)') },
    { id: 3, callFrame: frame('tick', 'file:///dist/serve-live.js', 9), children: [4] },
    { id: 4, callFrame: frame('readSet', 'file:///dist/chunk-A.js', 41), children: [5] },
    { id: 5, callFrame: frame('listLedger', 'file:///dist/serve-live.js', 674) },
    { id: 6, callFrame: frame('spawn') },
  ],
  // idle, readSet, listLedger, listLedger, idle, idle, spawn, spawn, idle, readSet
  samples: [2, 4, 5, 5, 2, 2, 6, 6, 2, 4],
  timeDeltas: [0, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
}

describe('summarizeProfile', () => {
  it('counts busy time without (idle), and inclusive and self time per frame', () => {
    const summary = summarizeProfile(PROFILE, [])
    expect(summary.seconds).toBe(0.01)
    // Each sample lasts until the next one: the last sample has no next, so it counts 0.
    expect(summary.busyMs).toBe(5)
    expect(summary.inclusive).toContainEqual({ frame: 'readSet chunk-A.js:42', ms: 3 })
    expect(summary.inclusive).toContainEqual({ frame: 'tick serve-live.js:10', ms: 3 })
    expect(summary.self).toContainEqual({ frame: 'listLedger serve-live.js:675', ms: 2 })
    expect(summary.self[0]).toEqual({ frame: 'listLedger serve-live.js:675', ms: 2 })
    expect(summary.self).toContainEqual({ frame: 'spawn', ms: 2 })
  })

  it('reports each --frame pattern as separate runs and their total', () => {
    const summary = summarizeProfile(PROFILE, ['^readSet ', '^spawn$', '^nothing'])
    expect(summary.frames).toEqual([
      { pattern: '^readSet ', runs: 2, ms: 3 },
      { pattern: '^spawn$', runs: 1, ms: 2 },
      { pattern: '^nothing', runs: 0, ms: 0 },
    ])
  })
})
