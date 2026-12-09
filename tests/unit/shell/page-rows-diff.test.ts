import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyPageRowsDiff, diffPageRows, healthChanged } from '../../../src/core/page-rows-diff.js'
import type { PageHealth, PageRow } from '../../../src/core/page-rows-types.js'

const pageRow = (key: string, title = key): PageRow => ({
  key, kind: 'story', repo: 'acme/widgets', title, url: 'https://github.com/acme/widgets/issues/1',
  state: { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' },
  presentation: { section: 'ready', label: 'Ready', actions: [{ op: 'start' }] },
  annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
  hidden: false, project: '/work/widgets', number: 1, epic: null, blockedBy: [], filedAt: null, updatedAt: null, labels: [], labelColors: {}, ladderId: null, epicCode: null, about: null, goal: null, why: null, reviewScreenshotUrl: null, closes: [], waitingOn: null, fixNote: null, threadUrl: null, threadMachine: null, launchEnvironmentId: null, threadNote: null, threadStartedAt: null, lagging: false, questions: [], children: [], headSha: null,
})

const health = (over: Partial<PageHealth> = {}): PageHealth => ({ github: null, t3: [], asOf: '2026-10-09T12:00:00.000Z', environments: [], down: [], tier: {}, buildError: null, relay: null, store: null, unreachable: [], environmentLabels: {}, autoMergeNoPrRows: [], ...over })

describe('diffPageRows and applyPageRowsDiff', () => {
  it('upserts the new and changed rows, removes the vanished keys, and applying the diff rebuilds the next list', () => {
    const prev = [pageRow('story:a/b#1'), pageRow('story:a/b#2'), pageRow('story:a/b#3')]
    const next = [pageRow('story:a/b#1'), pageRow('story:a/b#2', 'renamed'), pageRow('story:a/b#4')]
    const diff = diffPageRows(prev, next)
    expect(diff.upsert.map((r) => r.key)).toEqual(['story:a/b#2', 'story:a/b#4'])
    expect(diff.remove).toEqual(['story:a/b#3'])
    expect(applyPageRowsDiff(prev, diff)).toEqual(next)
  })

  it('finds no change between equal lists', () => {
    const rows = [pageRow('story:a/b#1')]
    expect(diffPageRows(rows, [pageRow('story:a/b#1')])).toEqual({ upsert: [], remove: [] })
  })
})

// docketship#2873: the hub's live feed diffs the held rows about once a second, and the diff stringified every row on both sides (213 ms of a 15 s hub profile). The rows compute now
// hands an unchanged row out as the same object, so a row whose object is the same on both sides is unchanged and is not serialized.
describe('diffPageRows over reused row objects', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('serializes only the rows whose object changed, and returns the same diff', () => {
    const prev = Array.from({ length: 1000 }, (_, i) => pageRow(`story:a/b#${i + 1}`))
    const next = [...prev]
    next[4] = pageRow('story:a/b#5', 'renamed')
    next[9] = pageRow('story:a/b#10')
    next.splice(500, 1)
    next.push(pageRow('story:a/b#2000'))
    const stringify = vi.spyOn(JSON, 'stringify')
    const diff = diffPageRows(prev, next)
    expect(stringify.mock.calls.length).toBeLessThanOrEqual(4)
    expect(diff.upsert.map((r) => r.key)).toEqual(['story:a/b#5', 'story:a/b#2000'])
    expect(diff.remove).toEqual(['story:a/b#501'])
  })
})

describe('healthChanged', () => {
  it('ignores asOf and sees any other field', () => {
    expect(healthChanged(health(), health({ asOf: '2026-10-09T12:05:00.000Z' }))).toBe(false)
    expect(healthChanged(health(), health({ buildError: 'x' }))).toBe(true)
    expect(healthChanged(health(), health({ t3: [{ kind: 't3-db-missing' }] }))).toBe(true)
  })

  // docketship#5122: a store probe moves its timings every 10 s; only a change of state is news.
  it('ignores the timings of a store probe and sees its status', () => {
    const store = { backend: 'sqlite' as const, status: 'up' as const, latencyMs: 1, lastOkAt: '2026-10-09T12:00:00.000Z', lastWriteAt: '2026-10-09T12:00:00.000Z', freeBytes: 100, path: '/data/state.sqlite', reason: null }
    expect(healthChanged(health({ store }), health({ store: { ...store, latencyMs: 7, lastOkAt: '2026-10-09T12:00:10.000Z', lastWriteAt: '2026-10-09T12:00:10.000Z', freeBytes: 90 } }))).toBe(false)
    expect(healthChanged(health({ store }), health({ store: { ...store, status: 'down' as const, reason: 'database is locked' } }))).toBe(true)
    expect(healthChanged(health({ store }), health({ store: null }))).toBe(true)
    const slow = { ...store, status: 'degraded' as const, reason: 'latency 600 ms is over 500 ms' }
    expect(healthChanged(health({ store: slow }), health({ store: { ...slow, reason: 'latency 612 ms is over 500 ms' } }))).toBe(false)
  })
})
