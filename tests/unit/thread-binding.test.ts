// docketship#2908: the hub keeps each thread's bound subjects between passes. After any edit the maintained answers equal a full `bind` over the same sources.
import { describe, expect, it } from 'vitest'
import type { LaunchRecord, LedgerSnapshot, SubjectKey, ThreadFacts } from '../../src/core/model.ts'
import { bind, threadIdFor } from '../../src/core/work.ts'
import { createThreadBinding } from '../../packages/hub/src/thread-binding.ts'

const REPO = 'acme/app'
const story = (n: number): SubjectKey => `story:${REPO}#${n}`
const at = (minutes: number): string => new Date(Date.UTC(2026, 10, 10, 12, 0) + minutes * 60_000).toISOString()

const thread = (threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId, createdAt: at(0), updatedAt: at(1), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
  pullRequests: [], runs: [], messages: [], openUserInput: null, subagents: [], ...over,
})

const launch = (subjectKey: string, threadId: string, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId, subjectKey, kind: 'cleanup', commandId: 'c1', attempts: 1, branch: null, createdAt: at(0), attemptedAt: at(0), sentAt: null, step: 'worktree', errorCode: null, errorText: null, dismissedAt: null, ...over,
})

const ledgerOf = (over: Partial<LedgerSnapshot> = {}): LedgerSnapshot => ({ launches: [], adopted: {}, snoozes: [], automation: [], ...over })

/** What the driver's index answered before #2908: every thread bound, then each bound thread's subjects, and its subagents' child ids under the same subjects. */
function reference(threads: readonly ThreadFacts[], ledger: LedgerSnapshot): { bound: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>; subjectsOf: (id: string) => SubjectKey[] } {
  const bound = bind(threads, ledger)
  const byThread = new Map<string, Set<SubjectKey>>()
  const add = (id: string, subject: SubjectKey): void => void byThread.set(id, (byThread.get(id) ?? new Set()).add(subject))
  for (const [subject, list] of bound) {
    for (const t of list) {
      add(t.threadId, subject)
      for (const agent of t.subagents) if (agent.childThreadId !== null) add(agent.childThreadId, subject)
    }
  }
  return { bound, subjectsOf: (id) => [...(byThread.get(id) ?? [])].sort() }
}

/** The maintained answers for every thread id and subject must equal the reference's. */
function expectEqualToBind(binding: ReturnType<typeof createThreadBinding>, threads: readonly ThreadFacts[], ledger: LedgerSnapshot): void {
  const want = reference(threads, ledger)
  const ids = new Set<string>(threads.map((t) => t.threadId))
  for (const t of threads) for (const a of t.subagents) if (a.childThreadId !== null) ids.add(a.childThreadId)
  for (const id of ids) expect([...new Set(binding.subjectsOfThread(id))].sort(), `subjectsOfThread(${id})`).toEqual(want.subjectsOf(id))
  const subjects = new Set<SubjectKey>([...want.bound.keys(), story(99)])
  for (const subject of subjects) expect(binding.boundOf(subject).map((t) => t.threadId), `boundOf(${subject})`).toEqual((want.bound.get(subject) ?? []).map((t) => t.threadId))
}

describe('the thread binding index (docketship#2908)', () => {
  it('answers like a full bind after each of a series of edits that name only the thread they touch', () => {
    const binding = createThreadBinding()
    let threads: ThreadFacts[] = [
      thread(threadIdFor(story(1), 'u1'), { createdAt: at(1) }),
      thread(threadIdFor(story(1), 'u2'), { createdAt: at(2) }),
      thread(threadIdFor(story(2), 'u1')),
      thread('hand-1', { createdAt: at(3) }),
      thread('sub-1', { relationshipToParent: 'subagent', createdAt: at(4) }),
    ]
    let ledger = ledgerOf()
    binding.sync(threads, ledger, undefined)
    expectEqualToBind(binding, threads, ledger)

    const step = (next: ThreadFacts[], touched: string[], nextLedger: LedgerSnapshot = ledger): void => {
      const left = new Map(threads.map((t) => [t.threadId, reference(threads, ledger).subjectsOf(t.threadId)]))
      threads = next
      ledger = nextLedger
      binding.sync(threads, ledger, touched)
      // The sync that moved a thread still names the subjects it left; the next sync, over the same sources, answers exactly what a full bind does.
      for (const [id, subjects] of left) for (const subject of subjects) expect(binding.subjectsOfThread(id), `${id} still names ${subject}`).toContain(subject)
      binding.sync(threads, ledger, [])
      expectEqualToBind(binding, threads, ledger)
    }
    const swap = (id: string, over: Partial<ThreadFacts>): ThreadFacts[] => threads.map((t) => (t.threadId === id ? { ...t, ...over } : { ...t }))

    // A hand thread links a PR (a manual link binds; a branch link does not).
    step(swap('hand-1', { pullRequests: [{ repo: REPO, number: 7, source: 'manual' } as ThreadFacts['pullRequests'][number]] }), ['hand-1'])
    step(swap('hand-1', { pullRequests: [{ repo: REPO, number: 7, source: 'branch' } as ThreadFacts['pullRequests'][number]] }), ['hand-1'])
    // A subagent child id follows its parent's subjects.
    step(swap(threadIdFor(story(2), 'u1'), { subagents: [{ childThreadId: 'sub-1', status: 'running' } as ThreadFacts['subagents'][number]] }), [threadIdFor(story(2), 'u1')])
    step(swap(threadIdFor(story(2), 'u1'), { subagents: [] }), [threadIdFor(story(2), 'u1')])
    // An adoption binds a hand thread through the ledger, with no thread change.
    step(threads.map((t) => ({ ...t })), [], ledgerOf({ adopted: { 'hand-1': story(5) } }))
    step(threads.map((t) => ({ ...t })), [], ledgerOf())
    // A cleanup launch's covers bind a thread to the stories it covers.
    step(threads.map((t) => ({ ...t })), [], ledgerOf({ launches: [launch(story(3), 'hand-1', { covers: [story(4), story(5)] })] }))
    // A thread becomes a subagent, then goes away, then a new one arrives.
    step(swap('hand-1', { relationshipToParent: 'subagent' }), ['hand-1'])
    step(threads.filter((t) => t.threadId !== 'hand-1').map((t) => ({ ...t })), ['hand-1'])
    step([...threads.map((t) => ({ ...t })), thread('hand-2', { createdAt: at(9) })], ['hand-2'])
  })

  it('orders a subject\'s threads newest first, ties in input order, as bind does', () => {
    const id1 = threadIdFor(story(1), 'u1')
    const id2 = threadIdFor(story(1), 'u2')
    const id3 = threadIdFor(story(1), 'u3')
    const threads = [thread(id2, { createdAt: at(5) }), thread(id1, { createdAt: at(5) }), thread(id3, { createdAt: at(9) })]
    const binding = createThreadBinding()
    binding.sync(threads, ledgerOf(), undefined)
    expect(binding.boundOf(story(1)).map((t) => t.threadId)).toEqual([id3, id2, id1])
    expectEqualToBind(binding, threads, ledgerOf())
  })

  it('serves the current thread objects, not the ones it indexed', () => {
    const id = threadIdFor(story(1), 'u1')
    const binding = createThreadBinding()
    binding.sync([thread(id)], ledgerOf(), undefined)
    const next = [thread(id, { openUserInput: 'which one?' })]
    binding.sync(next, ledgerOf(), [id])
    expect(binding.boundOf(story(1))[0]).toBe(next[0])
  })

  it('answers like bind when a thread id appears twice', () => {
    const id = threadIdFor(story(1), 'u1')
    const threads = [thread(id, { createdAt: at(1) }), thread(id, { createdAt: at(2) })]
    const binding = createThreadBinding()
    binding.sync(threads, ledgerOf(), undefined)
    expectEqualToBind(binding, threads, ledgerOf())
  })

  // docketship#4267: two machines report the same thread id, and the live hub held 8 such ids. Each incremental sync over such a list answers like `bind`.
  it('answers like bind after each incremental sync over a list that holds one thread id twice', () => {
    const dup = threadIdFor(story(1), 'u1')
    const other = threadIdFor(story(2), 'u1')
    const hand = 'hand-1'
    const child = 'child-1'
    const binding = createThreadBinding()
    let ledger = ledgerOf()
    // The two copies bind different PRs, and only the newer one has a subagent.
    let threads: ThreadFacts[] = [
      thread(dup, { createdAt: at(1), pullRequests: [{ repo: REPO, number: 5, source: 'manual' } as ThreadFacts['pullRequests'][number]] }),
      thread(other, { createdAt: at(2) }),
      thread(hand, { createdAt: at(3) }),
      thread(dup, { createdAt: at(4), subagents: [{ childThreadId: child } as ThreadFacts['subagents'][number]] }),
    ]
    binding.sync(threads, ledger, undefined)
    expectEqualToBind(binding, threads, ledger)

    const step = (next: ThreadFacts[], touched: string[], nextLedger: LedgerSnapshot = ledger): void => {
      const left = new Map(threads.map((t) => [t.threadId, reference(threads, ledger).subjectsOf(t.threadId)]))
      threads = next
      ledger = nextLedger
      binding.sync(threads, ledger, touched)
      for (const [id, subjects] of left) for (const subject of subjects) expect(binding.subjectsOfThread(id), `${id} still names ${subject}`).toContain(subject)
      for (const subject of new Set([...reference(threads, ledger).bound.keys()])) expect(binding.boundOf(subject).map((t) => t.threadId), `boundOf(${subject})`).toEqual((reference(threads, ledger).bound.get(subject) ?? []).map((t) => t.threadId))
      binding.sync(threads, ledger, [])
      expectEqualToBind(binding, threads, ledger)
    }
    // One copy of the duplicated id gains a PR link.
    step(threads.map((t, i) => (i === 3 ? { ...t, pullRequests: [{ repo: REPO, number: 6, source: 'manual' } as ThreadFacts['pullRequests'][number]] } : t)), [dup])
    // Another thread is adopted to the duplicated id's story.
    step(threads, [], ledgerOf({ adopted: { [hand]: story(1) } }))
    step(threads.map((t) => (t.threadId === other ? { ...t, openUserInput: 'which one?' } : t)), [other])
    // One machine drops its copy.
    step(threads.filter((_, i) => i !== 0), [dup])
    // A third machine reports the id: the list holds it twice again, with a copy newer than both.
    step([...threads, thread(dup, { createdAt: at(9) })], [dup])
    // A new id arrives on two machines at once.
    const fresh = threadIdFor(story(3), 'u1')
    step([...threads, thread(fresh, { createdAt: at(10) }), thread(fresh, { createdAt: at(11), pullRequests: [{ repo: REPO, number: 7, source: 'manual' } as ThreadFacts['pullRequests'][number]] })], [fresh])
    // Both copies of the first id leave.
    step(threads.filter((t) => t.threadId !== dup), [dup])
    expect(binding.verify(threads, ledger)).toEqual([])
  })

  it('recomputes when the thread list changed with no thread named, and reports the drift in `verify`', () => {
    const a = threadIdFor(story(1), 'u1')
    const b = threadIdFor(story(2), 'u1')
    const binding = createThreadBinding()
    binding.sync([thread(a)], ledgerOf(), undefined)
    const threads = [thread(a), thread(b)]
    binding.sync(threads, ledgerOf(), [])
    expectEqualToBind(binding, threads, ledgerOf())
    expect(binding.verify(threads, ledgerOf())).toEqual([])
  })

  it('verify names the thread whose held subjects differ from a full recompute, and heals it', () => {
    const a = threadIdFor(story(1), 'u1')
    const hand = thread('hand-1', { pullRequests: [] })
    const binding = createThreadBinding()
    binding.sync([thread(a), hand], ledgerOf(), undefined)
    // The thread gained a PR link, and nothing told the index.
    const threads = [thread(a), { ...hand, pullRequests: [{ repo: REPO, number: 7, source: 'manual' } as ThreadFacts['pullRequests'][number]] }]
    expect(binding.verify(threads, ledgerOf())).toEqual(['hand-1'])
    expectEqualToBind(binding, threads, ledgerOf())
  })
})
