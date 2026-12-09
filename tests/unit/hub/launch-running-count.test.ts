// docketship#2776: the launch verb's admission reads the running-thread count from a maintained count and looks up each in-flight launch's row by key. The view it reads has no method that lists rows.
import { describe, expect, it } from 'vitest'
import type { BusyWork, Row } from '../../../src/core/model.js'
import { runningThreadCount } from '../../../src/launch/start-queue.js'
import { runningNow, type LaunchingEntry, type RunningView } from '../../../packages/hub/src/launch-running.ts'

const row = (story: number, work?: BusyWork): Row => ({
  key: `story:acme/app#${story}`, kind: 'story', repo: 'acme/app', title: `Story ${story}`, url: `https://github.com/acme/app/issues/${story}`,
  state: work === undefined ? { kind: 'idle', facts: { kind: 'ready' } } : { kind: 'busy', work, facts: { kind: 'ready' } },
  presentation: { section: work === undefined ? 'ready' : 'running', label: 'x', actions: [] },
  annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
  hidden: false,
}) as unknown as Row
const working = (threadId: string): BusyWork => ({ kind: 'working', thread: { threadId }, lastActivityAt: '2026-11-10T12:00:00.000Z' })

/** 2,000 rows, three of them running; the view answers a count and a lookup by key, and records every call. */
const viewOver = (rows: readonly Row[]) => {
  const byKey = new Map(rows.map((r) => [r.key, r]))
  const calls: string[] = []
  const view: RunningView = {
    runningThreads: async () => (calls.push('runningThreads'), runningThreadCount(rows)),
    rowOf: async (key) => (calls.push(`rowOf ${key}`), byKey.get(key) as never),
  }
  return { view, calls }
}
const rows2000 = (): Row[] => Array.from({ length: 2000 }, (_, i) => row(i + 1, i < 3 ? working(`t-${i}`) : undefined))
const NOW = Date.parse('2026-11-10T12:00:00.000Z')

describe('runningNow', () => {
  it('reads the held count and one row by key for the launch in flight, and lists no rows', async () => {
    const { view, calls } = viewOver(rows2000())
    const launching = new Map<string, LaunchingEntry>([['story:acme/app#900', { claims: 1, doneAt: null }]])
    const count = await runningNow({ view, launching, key: 'story:acme/app#901', waiting: true, now: NOW })
    // Three threads in the rows, plus the press on #900 that no row shows yet.
    expect(count).toBe(4)
    expect(calls).toEqual(['runningThreads', 'rowOf story:acme/app#900'])
    expect(Object.keys(view).sort()).toEqual(['rowOf', 'runningThreads'])
  })

  it('counts nothing ahead for the press being admitted, and none for a press behind the slot when the count is the slot holder\'s', async () => {
    const { view, calls } = viewOver(rows2000())
    const launching = new Map<string, LaunchingEntry>([['story:acme/app#901', { claims: 1, doneAt: null }], ['story:acme/app#902', { claims: 1, doneAt: null }]])
    expect(await runningNow({ view, launching, key: 'story:acme/app#901', waiting: false, now: NOW })).toBe(3)
    expect(calls.filter((c) => c.startsWith('rowOf'))).toEqual(['rowOf story:acme/app#901', 'rowOf story:acme/app#902'])
  })

  it('stops counting a launch whose row now shows busy, and forgets it', async () => {
    const rows = rows2000()
    rows[1999] = row(2000, working('t-new'))
    const { view } = viewOver(rows)
    const launching = new Map<string, LaunchingEntry>([['story:acme/app#2000', { claims: 0, doneAt: NOW - 1000 }]])
    expect(await runningNow({ view, launching, key: 'story:acme/app#1', waiting: true, now: NOW })).toBe(4)
    expect(launching.size).toBe(0)
  })

  it('forgets a launch the rows never showed once its visibility window passes', async () => {
    const { view } = viewOver(rows2000())
    const launching = new Map<string, LaunchingEntry>([['story:acme/app#2000', { claims: 0, doneAt: NOW - 121_000 }]])
    expect(await runningNow({ view, launching, key: 'story:acme/app#1', waiting: true, now: NOW })).toBe(3)
    expect(launching.size).toBe(0)
  })
})
