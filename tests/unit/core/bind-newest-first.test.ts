// docketship#2873: the hub's incremental pass binds every thread on each read (`buildIndex` -> `bind` -> `bindAll`), and `newestFirst` parsed both `createdAt`s inside the sort comparator,
// about 20,000 `Date.parse` calls for 1,000 threads. The 2026-11-10 hub profile spent 353 ms of 15 s there. The sort now parses each timestamp once and keeps the comparator sort's order.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LedgerSnapshot, SubjectKey, ThreadFacts } from '../../../src/core/model.js'
import { bind, currentThread, subjectOf, threadIdFor } from '../../../src/core/work.js'

const BASE = Date.parse('2026-11-10T12:00:00.000Z')
const ledger: LedgerSnapshot = { launches: [], adopted: {}, automation: [] } as unknown as LedgerSnapshot

/** A small LCG, so the order is the same on every run. */
const random = (() => {
  let s = 2873
  return (): number => {
    s = (s * 1103515245 + 12345) % 2147483648
    return s / 2147483648
  }
})()

const thread = (threadId: string, createdAt: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId, createdAt, updatedAt: createdAt, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: createdAt, branch: null, relationshipToParent: null,
  parentThreadId: null, pullRequests: [], runs: [], messages: [], openUserInput: null, subagents: [], ...over,
}) as ThreadFacts

/** 1,000 threads over 50 subjects; many share a timestamp (ties keep input order), and a few hold a timestamp that does not parse (read as 0). */
const world = (): { threads: ThreadFacts[]; subjects: SubjectKey[] } => {
  const subjects = Array.from({ length: 50 }, (_, i): SubjectKey => `story:o/r#${i + 1}`)
  const threads = Array.from({ length: 1000 }, (_, i) => {
    const subject = subjects[Math.floor(random() * subjects.length)] as SubjectKey
    const minute = Math.floor(random() * 200)
    const createdAt = i % 97 === 0 ? 'not a date' : new Date(BASE - minute * 60_000).toISOString()
    const links = i % 13 === 0 ? [{ repo: 'o/r', number: 900 + (i % 5), source: 'manual' as const }] : []
    return thread(threadIdFor(subject, `u-${i}`), createdAt, { pullRequests: links })
  })
  return { threads, subjects }
}

/** The order the comparator sort gave: newest `createdAt` first, a timestamp that does not parse as 0, ties in input order. */
const parsed = (iso: string): number => {
  const v = Date.parse(iso)
  return Number.isNaN(v) ? 0 : v
}
const comparatorOrder = (threads: readonly ThreadFacts[]): ThreadFacts[] => [...threads].sort((a, b) => parsed(b.createdAt) - parsed(a.createdAt))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('bind sorts threads newest first with one parse per thread (#2873)', () => {
  it('parses each createdAt once for 1,000 threads', () => {
    const { threads } = world()
    const parse = vi.spyOn(Date, 'parse')
    bind(threads, ledger)
    expect(parse.mock.calls.length).toBeLessThanOrEqual(threads.length)
  })

  it('returns the same lists, in the same order, as the comparator sort', () => {
    const { threads, subjects } = world()
    const out = bind(threads, ledger)
    const expected = comparatorOrder(threads)
    for (const subject of subjects) {
      const want = expected.filter((t) => subjectOf(t.threadId) === subject)
      expect((out.get(subject) ?? []).map((t) => t.threadId), subject).toEqual(want.map((t) => t.threadId))
    }
    for (let n = 900; n < 905; n++) {
      const want = expected.filter((t) => t.pullRequests.some((link) => link.number === n))
      expect((out.get(`pr:o/r#${n}`) ?? []).map((t) => t.threadId)).toEqual(want.map((t) => t.threadId))
    }
  })

  it('picks the same current thread as the comparator sort', () => {
    const { threads } = world()
    const settled = threads.map((t, i) => (i % 3 === 0 ? { ...t, settledAt: t.createdAt } : t))
    const want = comparatorOrder(settled).find((t) => t.settledAt === null && t.archivedAt === null && t.deletedAt === null) ?? null
    expect(currentThread(settled)?.threadId).toBe(want?.threadId)
  })
})
