// docketship#4082: a merge_freeze window arms an open and a close deadline; the close runs one lane pass at once.
import { describe, expect, it } from 'vitest'
import { DEFAULT_REPO_POLICY, type PolicySnapshot } from '../../../src/core/model.js'
import { createMergeFreeze } from '../../../packages/hub/src/merge-freeze.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'

/** A manual clock and scheduler: `advance` runs every timer that has come due. */
function clock(start: number) {
  let now = start
  const timers = new Map<number, { at: number; fire: () => void }>()
  let next = 0
  return {
    now: () => now,
    schedule: (fire: () => void, delayMs: number) => {
      const id = (next += 1)
      timers.set(id, { at: now + delayMs, fire })
      return () => void timers.delete(id)
    },
    advance(ms: number) {
      now += ms
      for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fire() }
    },
    pending: () => timers.size,
  }
}

const T0 = Date.parse('2026-12-24T00:00:00Z')
const policyOf = (windows: Array<{ from: string; to: string; reason: string }>): PolicySnapshot => ({ repos: { 'o/r': { ...DEFAULT_REPO_POLICY, mergeFreeze: windows } } })

describe('merge freeze deadlines (docketship#4082)', () => {
  const window = { from: new Date(T0 + 60_000).toISOString(), to: new Date(T0 + 120_000).toISOString(), reason: 'holiday' }

  it('arms one deadline at the open and one at the close, and the close runs one lane pass', () => {
    const c = clock(T0)
    const edges: string[] = []
    const deadlines = createRowDeadlines({ now: c.now, schedule: c.schedule })
    const freeze = createMergeFreeze({ deadlines, now: c.now, onEdge: (repo, edge) => edges.push(`${repo}:${edge}`) })
    freeze.sync(policyOf([window]))
    expect(c.pending()).toBe(2)
    c.advance(60_000)
    expect(edges).toEqual(['o/r:open'])
    c.advance(60_000)
    expect(edges).toEqual(['o/r:open', 'o/r:close'])
    expect(c.pending()).toBe(0)
  })

  it('a second sync with the same windows arms nothing more, and a window removed from the file cancels its deadlines', () => {
    const c = clock(T0)
    const deadlines = createRowDeadlines({ now: c.now, schedule: c.schedule })
    const freeze = createMergeFreeze({ deadlines, now: c.now, onEdge: () => undefined })
    freeze.sync(policyOf([window]))
    freeze.sync(policyOf([window]))
    expect(c.pending()).toBe(2)
    freeze.sync(policyOf([]))
    expect(c.pending()).toBe(0)
  })

  it('a window already open arms only its close', () => {
    const c = clock(T0 + 90_000)
    const deadlines = createRowDeadlines({ now: c.now, schedule: c.schedule })
    createMergeFreeze({ deadlines, now: c.now, onEdge: () => undefined }).sync(policyOf([window]))
    expect(c.pending()).toBe(1)
  })
})
