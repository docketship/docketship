// docketship#2908: a pass that one thread's change started binds that thread's subjects from the maintained index and does not visit the other threads.
// Each read hands the driver new thread objects (as the hub's `link.list()` does), wrapped so a read of a field `bind` uses is counted per thread.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createRowCache, deriveRows } from '../../../src/core/derive.ts'
import { DEFAULT_REPO_POLICY, type IssueFacts, type Sources, type ThreadFacts } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { createIncrementalDerive } from '../../../packages/hub/src/incremental-derive.ts'

const NOW = new Date('2026-11-10T12:00:00.000Z')
const REPO = 'acme/app'
const MIN = 60_000
const DAY = 24 * 60 * MIN
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()
const storyKey = (n: number): string => `story:${REPO}#${n}`

const issue = (number: number): IssueFacts => ({
  key: storyKey(number), repo: REPO, number, kind: 'story', title: `Story ${number}`, url: `https://github.com/${REPO}/issues/${number}`, state: 'open', stateReason: null,
  createdAt: iso(-10 * DAY), updatedAt: iso(-DAY), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [],
})

const thread = (threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId, createdAt: iso(-20 * MIN), updatedAt: iso(-MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
  pullRequests: [], runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
  messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text: 'working\nGOAL: the tests pass', streaming: false, createdBy: null }], openUserInput: null, subagents: [], ...over,
})

/** The fields `bind` and the subject index read off a thread. */
const BIND_FIELDS = new Set<string | symbol>(['pullRequests', 'relationshipToParent', 'createdAt', 'subagents'])

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

function rig(threadCount: number) {
  const store = openHubStore({ path: ':memory:' })
  cleanups.push(() => store.close())
  const issues = Array.from({ length: threadCount }, (_, index) => issue(index + 1))
  let threads = Array.from({ length: threadCount }, (_, index) => thread(threadIdFor(storyKey(index + 1), 'u1')))
  const visits = new Map<string, number>()
  const counted = (t: ThreadFacts): ThreadFacts => new Proxy({ ...t }, {
    get: (target, key, receiver) => {
      if (BIND_FIELDS.has(key)) visits.set(t.threadId, (visits.get(t.threadId) ?? 0) + 1)
      return Reflect.get(target, key, receiver) as unknown
    },
  })
  const sourcesOf = (list: readonly ThreadFacts[]): Sources => ({
    github: { issues, prs: [], envs: [], problem: null },
    t3: { threads: [...list], problem: null },
    ledger: { launches: [], adopted: {}, snoozes: [], automation: [] },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  })
  const timers: Array<{ run: () => void; live: boolean }> = []
  const driver = createIncrementalDerive({
    store,
    read: () => sourcesOf(threads.map(counted)),
    now: () => NOW,
    random: () => 0.5,
    schedule: (run) => {
      const entry = { run, live: true }
      timers.push(entry)
      return () => {
        entry.live = false
      }
    },
    log: () => {},
  })
  cleanups.push(() => driver.stop())
  const mirror = (ids?: string[]): void => {
    store.transaction((tx) => {
      tx.upsert('issues', issues.map((i) => ({ repo: REPO, number: i.number, data: i, edges: [] })))
      tx.upsert('threads', threads.filter((t) => ids === undefined || ids.includes(t.threadId)).map((t) => ({ machine: 'm1', threadId: t.threadId, data: t })))
    })
  }
  return { store, driver, visits, mirror, sourcesOf, get threads() { return threads }, set threads(next: ThreadFacts[]) { threads = next } }
}

describe('a pass after one thread changed (docketship#2908)', () => {
  it('reads the changed thread\'s binding fields and no other thread\'s, and leaves the rows equal to a full derive', async () => {
    const r = rig(300)
    r.mirror()
    await r.driver.start()
    expect(r.driver.rows()).toHaveLength(300)

    const changedId = threadIdFor(storyKey(2), 'u1')
    r.threads = r.threads.map((t) => (t.threadId === changedId ? { ...t, openUserInput: 'which one?', version: 'v2' } : t))
    r.visits.clear()
    r.mirror([changedId])
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().recomputed).toContain(storyKey(2))
    expect([...r.visits.keys()].filter((id) => id !== changedId)).toEqual([])
    expect(plain(r.driver.rows())).toEqual(plain(deriveRows(r.sourcesOf(r.threads), NOW, createRowCache()).rows))
  })

  it('moves a thread to the subject its new PR link names, and dirties the row it left', async () => {
    const r = rig(20)
    r.mirror()
    await r.driver.start()
    const id = threadIdFor(storyKey(2), 'u1')
    // The thread links to PR 7 by hand; story 2 keeps it through its dk. id, and the PR subject binds it too.
    r.threads = r.threads.map((t) => (t.threadId === id ? { ...t, pullRequests: [{ repo: REPO, number: 7, source: 'manual' } as ThreadFacts['pullRequests'][number]], version: 'v2' } : t))
    r.mirror([id])
    await r.driver.settle()
    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(plain(r.driver.rows())).toEqual(plain(deriveRows(r.sourcesOf(r.threads), NOW, createRowCache()).rows))
  })

  it('still derives every row right when a thread is added with the pass naming it', async () => {
    const r = rig(10)
    r.mirror()
    await r.driver.start()
    const added = thread(threadIdFor(storyKey(4), 'u2'), { createdAt: iso(-MIN) })
    r.threads = [...r.threads, added]
    r.mirror([added.threadId])
    await r.driver.settle()
    expect(plain(r.driver.rows())).toEqual(plain(deriveRows(r.sourcesOf(r.threads), NOW, createRowCache()).rows))
  })
})
