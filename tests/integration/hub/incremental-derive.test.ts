// #2584 phase P4: the hub re-derives only the rows a store change names, plus their dependents; a deadline queue replaces time-driven re-derives; a jittered full check proves the
// incremental rows equal a full derive. The store is a real in-memory SQLite database, the sources are plain objects the test edits, and the clock, the random source and the timers are injected.
// No test spawns `gh` or T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createRowCache, deriveRows } from '../../../src/core/derive.ts'
import { DEFAULT_REPO_POLICY, type RepoPolicy, type IssueFacts, type LaunchRecord, type PrSnapshot, type Sources, type ThreadFacts } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { hubKey, type HubStore } from '../../../src/ports/hub-store.ts'
import type { MirrorPr } from '../../../src/github-mirror/types.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createIncrementalDerive, type IncrementalDerive } from '../../../packages/hub/src/incremental-derive.ts'
import { createRowFeed } from '../../../packages/hub/src/row-feed.ts'
import { withHeldBlockerStates } from '../../../packages/hub/src/github-read/github-source.ts'

const NOW = new Date('2026-11-08T12:00:00.000Z')
const REPO = 'acme/app'
const MIN = 60_000
const DAY = 24 * 60 * MIN
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()
const storyKey = (n: number): string => `story:${REPO}#${n}`
const prKey = (n: number): string => `pr:${REPO}#${n}`
const refKey = (n: number): string => `${REPO}#${n}`

const issue = (number: number, over: Partial<IssueFacts> = {}): IssueFacts => ({
  key: storyKey(number), repo: REPO, number, kind: 'story', title: `Story ${number}`, url: `https://github.com/${REPO}/issues/${number}`, state: 'open', stateReason: null,
  createdAt: iso(-10 * DAY), updatedAt: iso(-DAY), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
})

const pr = (number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: prKey(number), repo: REPO, number, title: `PR ${number}`, url: `https://github.com/${REPO}/pull/${number}`, isDraft: false, checks: 'success', mergeable: 'MERGEABLE', reviewDecision: null,
  headRef: `feature/${number}`, baseRef: 'develop', headSha: 'a'.repeat(40), labels: [], createdAt: iso(-2 * 60 * MIN), body: '', files: [], filesTruncated: false, closes: [], reviewedSha: null, ...over,
})

const thread = (threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId, createdAt: iso(-20 * MIN), updatedAt: iso(-MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
  pullRequests: [], runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
  messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text: 'working\nGOAL: the tests pass', streaming: false, createdBy: null }], openUserInput: null, subagents: [], ...over,
})

const launch = (subjectKey: string, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId: threadIdFor(subjectKey, 'u1'), subjectKey, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-20 * MIN), attemptedAt: iso(-20 * MIN), sentAt: null, step: 'worktree',
  errorCode: null, errorText: null, dismissedAt: null, ...over,
})

interface World {
  issues: IssueFacts[]
  prs: PrSnapshot[]
  threads: ThreadFacts[]
  launches: LaunchRecord[]
  envs?: Sources['github']['envs']
  automation?: Sources['ledger']['automation']
  policy?: Partial<RepoPolicy>
}

const sourcesOf = (world: World): Sources => ({
  // The snapshot the hub reads resolves each blocker's state from the issue the snapshot holds (docketship#2368).
  github: { issues: withHeldBlockerStates(world.issues), prs: world.prs, envs: world.envs ?? [], problem: null },
  t3: { threads: world.threads, problem: null },
  ledger: { launches: world.launches, adopted: {}, snoozes: [], automation: [...(world.automation ?? [])] },
  policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...(world.policy ?? {}) } } },
})

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

interface Rig {
  store: HubStore
  world: World
  clock: { now: Date }
  logs: string[]
  driver: IncrementalDerive
  /** The timers the driver scheduled and has not cancelled, by label order of scheduling. */
  timers: Array<{ run: () => void; delayMs: number; live: boolean }>
  reads: { count: number }
  /** Writes the store items a dual-write would write for `world`. */
  mirror: (what?: { issues?: number[]; prs?: number[]; threads?: string[]; launches?: string[] }) => void
}

const storeLaunch = (record: LaunchRecord) => ({ id: `launch:${record.subjectKey}`, threadId: record.threadId, subject: record.subjectKey, rule: 'launch', status: 'launched', data: record, edges: [{ kind: 'launched', to: record.subjectKey.replace(/^[a-z]+:/, '').toLowerCase() }] })

function rig(world: World, options: { random?: () => number; gate?: () => string; rulesVersion?: string } = {}): Rig {
  const store = openHubStore({ path: ':memory:' })
  cleanups.push(() => store.close())
  const clock = { now: NOW }
  const logs: string[] = []
  const timers: Rig['timers'] = []
  const reads = { count: 0 }
  const driver = createIncrementalDerive({
    store,
    read: () => {
      reads.count++
      return sourcesOf(world)
    },
    now: () => clock.now,
    random: options.random ?? (() => 0.5),
    schedule: (run, delayMs) => {
      const entry = { run, delayMs, live: true }
      timers.push(entry)
      return () => {
        entry.live = false
      }
    },
    log: (message) => logs.push(message),
    ...(options.gate === undefined ? {} : { gate: options.gate }),
    ...(options.rulesVersion === undefined ? {} : { rulesVersion: options.rulesVersion }),
  })
  cleanups.push(() => driver.stop())
  const mirror: Rig['mirror'] = (what) => {
    const all = what === undefined
    store.transaction((tx) => {
      tx.upsert('issues', world.issues.filter((i) => all || what.issues?.includes(i.number)).map((i) => ({ repo: REPO, number: i.number, data: i, edges: [] })))
      tx.upsert('prs', world.prs.filter((p) => all || what.prs?.includes(p.number)).map((p) => ({ repo: REPO, number: p.number, data: p, edges: p.closes.map((k) => ({ kind: 'closes', to: k.replace(/^[a-z]+:/, '').toLowerCase() })) })))
      tx.upsert('threads', world.threads.filter((t) => all || what.threads?.includes(t.threadId)).map((t) => ({ machine: 'm1', threadId: t.threadId, data: t })))
      tx.upsert('ledger', world.launches.filter((l) => all || what.launches?.includes(l.subjectKey)).map(storeLaunch))
    })
  }
  return { store, world, clock, logs, driver, timers, reads, mirror }
}

/** 2,000 stories, 20 of them with a running thread and a launch, and a PR closing story 2. */
function bigWorld(): World {
  const issues = Array.from({ length: 2000 }, (_, index) => issue(index + 1))
  const busy = Array.from({ length: 20 }, (_, index) => storyKey(index + 1))
  return {
    issues,
    prs: [pr(3000, { closes: [storyKey(2)] })],
    threads: busy.map((key) => thread(threadIdFor(key, 'u1'))),
    launches: busy.map((key) => launch(key)),
  }
}

describe('an agent thread change on a 2,000-row fixture', () => {
  it('recomputes fewer than 10 rows and leaves the stored rows equal to a full derive', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    expect(r.driver.rows()).toHaveLength(2001)

    const changed = thread(threadIdFor(storyKey(2), 'u1'), { openUserInput: 'which one?', version: 'v2' })
    r.world.threads = r.world.threads.map((t) => (t.threadId === changed.threadId ? changed : t))
    r.mirror({ threads: [changed.threadId] })
    await r.driver.settle()

    expect(r.driver.lastPass().recomputed.length).toBeGreaterThan(0)
    expect(r.driver.lastPass().recomputed.length).toBeLessThan(10)
    expect(r.driver.lastPass().recomputed).toContain(storyKey(2))
    expect(plain(r.driver.rows())).toEqual(plain(deriveRows(sourcesOf(r.world), NOW, createRowCache()).rows))
  })

  it('does not call the full derive for the change (the pass hashes the named subjects and their dependents only)', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    const changed = thread(threadIdFor(storyKey(2), 'u1'), { openUserInput: 'which one?', version: 'v2' })
    r.world.threads = r.world.threads.map((t) => (t.threadId === changed.threadId ? changed : t))
    r.mirror({ threads: [changed.threadId] })
    await r.driver.settle()
    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().scope.length).toBeLessThan(10)
    // The PR that closes story 2 is a dependent: its row reads the story's work.
    expect(r.driver.lastPass().scope).toContain(prKey(3000))
  })
})

describe('the changed-subject feed (docketship#2648)', () => {
  const changeStory2 = (r: Rig): string => {
    const changed = thread(threadIdFor(storyKey(2), 'u1'), { openUserInput: 'which one?', version: 'v2' })
    r.world.threads = r.world.threads.map((t) => (t.threadId === changed.threadId ? changed : t))
    r.mirror({ threads: [changed.threadId] })
    return changed.threadId
  }

  it('tells an onChanged listener the subjects a pass touched, fewer than 10 of 2,001 rows for one thread change', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    const heard: Array<ReadonlySet<string>> = []
    r.driver.onChanged((subjects) => heard.push(subjects))
    changeStory2(r)
    await r.driver.settle()
    expect(heard).toHaveLength(1)
    expect(heard[0]?.size).toBeGreaterThan(0)
    expect(heard[0]?.size).toBeLessThan(10)
    expect(heard[0]).toContain(storyKey(2))
    expect(heard[0]).toContain(prKey(3000))
    expect(r.driver.rowOf(storyKey(2))?.key).toBe(storyKey(2))
    expect(r.driver.rowOf('story:acme/app#99999')).toBeUndefined()
  })

  it('hands each consumer the subjects of the passes since its last take, and the whole world on its first take', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    const feed = createRowFeed(r.driver)
    cleanups.push(() => feed.close())
    const seed = await feed.take('settle')
    expect(seed.seed).toBe(true)
    expect(seed.subjects.size).toBe(2001)
    expect((await feed.take('settle')).subjects.size).toBe(0)
    changeStory2(r)
    const other = await feed.take('message')
    expect(other.seed).toBe(true)
    const settle = await feed.take('settle')
    expect(settle.seed).toBe(false)
    expect(settle.subjects.size).toBeGreaterThan(0)
    expect(settle.subjects.size).toBeLessThan(10)
    expect(settle.subjects).toContain(storyKey(2))
    expect((await feed.take('settle')).subjects.size).toBe(0)
    expect(feed.rowOf(storyKey(2))).toBeDefined()
  })

  it('keeps a consumer\'s subjects across passes it did not take, once', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    const feed = createRowFeed(r.driver)
    cleanups.push(() => feed.close())
    await feed.take('settle')
    changeStory2(r)
    await r.driver.settle()
    const again = thread(threadIdFor(storyKey(5), 'u1'), { openUserInput: 'which one?', version: 'v2' })
    r.world.threads = r.world.threads.map((t) => (t.threadId === again.threadId ? again : t))
    r.mirror({ threads: [again.threadId] })
    await r.driver.settle()
    const batch = await feed.take('settle')
    expect(batch.subjects).toContain(storyKey(2))
    expect(batch.subjects).toContain(storyKey(5))
    expect(batch.subjects.size).toBeLessThan(12)
  })
})

describe('a blocker that closes', () => {
  it('re-derives the story it blocked, and the story reads ready with the blocker\'s embedded state still open', async () => {
    const blocked = (i: IssueFacts) => i.blockedBy.map((b) => ({ kind: 'blocked-by', to: b.ref }))
    const world: World = {
      issues: [issue(5, { epic: null }), issue(6, { blockedBy: [{ ref: refKey(5) as IssueFacts['blockedBy'][number]['ref'], state: 'open' }] }), issue(7)],
      prs: [], threads: [], launches: [],
    }
    const r = rig(world)
    r.store.transaction((tx) => tx.upsert('issues', world.issues.map((i) => ({ repo: REPO, number: i.number, data: i, edges: blocked(i) }))))
    await r.driver.start()
    const kindOf = (): string | undefined => (r.driver.rows().find((row) => row.key === storyKey(6))?.state as { facts?: { kind?: string } } | undefined)?.facts?.kind
    expect(kindOf()).toBe('blocked')

    // Only the blocker is written: story 6's stored copy still says `open`.
    world.issues[0] = { ...world.issues[0]!, state: 'closed', closedAt: NOW.toISOString(), updatedAt: NOW.toISOString() }
    r.store.transaction((tx) => tx.upsert('issues', [{ repo: REPO, number: 5, data: world.issues[0]!, edges: [] }]))
    await r.driver.settle()

    expect(r.driver.lastPass().scope).toContain(storyKey(6))
    expect(r.driver.lastPass().scope).not.toContain(storyKey(7))
    expect(kindOf()).not.toBe('blocked')
    expect(plain(r.driver.rows())).toEqual(plain(deriveRows(sourcesOf(r.world), NOW, createRowCache()).rows))
  })
})

describe('a stuck red PR (docketship#4856)', () => {
  const red = (over: Partial<PrSnapshot>): PrSnapshot => pr(50, { closes: [storyKey(5) as never], headSha: 'head-a', baseRef: 'develop', ...over })
  const labelOf = (r: Rig): string => r.driver.rows().find((row) => row.key === prKey(50))?.presentation.label ?? ''
  const AUTOSTART = { autostart: { max: 3, labels: [] } }

  it('re-derives the PR row when a record keyed by the PR is written', async () => {
    const world: World = { issues: [issue(5)], prs: [red({ checks: 'pending', pendingStatus: { name: 'ci/external', since: iso(-25 * 60 * MIN) } })], threads: [], launches: [], automation: [], policy: AUTOSTART }
    const r = rig(world)
    r.mirror()
    await r.driver.start()
    expect(labelOf(r)).toContain('the hub is rerunning it')
    const record = { threadId: prKey(50), rule: 'status-rerun' as const, key: 'ci/external', value: 'failed', at: NOW.toISOString() }
    world.automation = [record]
    r.store.transaction((tx) => tx.upsert('ledger', [{ id: 'automation:1', subject: prKey(50), threadId: prKey(50), rule: 'status-rerun', status: 'sent', data: record, edges: [] }]))
    await r.driver.settle()
    expect(labelOf(r)).not.toContain('the hub')
  })

  it('re-derives the red PR rows on a base branch whose head moves', async () => {
    const tip = (sha: string) => [{ key: `env:${REPO}@develop`, repo: REPO, branch: 'develop', sha, checks: 'success' as const }]
    const exhausted = { threadId: prKey(50), rule: 'fix-exhausted' as const, key: 'head-a', value: 'tip-1111111', at: iso(-60 * MIN) }
    const world: World = { issues: [issue(5)], prs: [red({ checks: 'failure' })], threads: [], launches: [], envs: tip('tip-1111111') as never, automation: [exhausted], policy: AUTOSTART }
    const r = rig(world)
    r.mirror()
    await r.driver.start()
    expect(labelOf(r)).toContain('once develop moves past tip-111')
    world.envs = tip('tip-2222222') as never
    // Any other store change starts the pass; nothing in it names the PR.
    world.issues = [issue(5), issue(7)]
    r.store.transaction((tx) => tx.upsert('issues', [{ repo: REPO, number: 7, data: world.issues[1]!, edges: [] }]))
    await r.driver.settle()
    expect(r.driver.lastPass().scope).toContain(prKey(50))
    expect(labelOf(r)).not.toContain('once develop moves past')
  })
})

describe('the deadline queue', () => {
  it('recomputes exactly one row when the clock passes its first-reply deadline with no source change', async () => {
    const world: World = {
      issues: Array.from({ length: 50 }, (_, index) => issue(index + 1)),
      prs: [],
      threads: [thread(threadIdFor(storyKey(1), 'u1'), { createdAt: iso(-2 * MIN), runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-2 * MIN), runId: null }], messages: [] })],
      launches: [launch(storyKey(1), { createdAt: iso(-2 * MIN), attemptedAt: iso(-2 * MIN) })],
    }
    const r = rig(world)
    r.mirror()
    await r.driver.start()
    const before = plain(r.driver.rows().find((row) => row.key === storyKey(1)))
    const live = r.timers.filter((t) => t.live)
    expect(live.length).toBeGreaterThan(0)
    // Row 1 owns a first-reply timer at created + 10 min = 8 min from now; the queue's single timer waits for it.
    expect(r.store.nextDeadline()).toBe(NOW.getTime() + 8 * MIN)
    expect(r.driver.deadlineTimers()).toBe(1)

    r.clock.now = new Date(NOW.getTime() + 8 * MIN + 1000)
    const readsBefore = r.reads.count
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().recomputed).toEqual([storyKey(1)])
    expect(r.reads.count).toBe(readsBefore + 1)
    expect(plain(r.driver.rows().find((row) => row.key === storyKey(1)))).not.toEqual(before)
    expect(plain(r.driver.rows())).toEqual(plain(deriveRows(sourcesOf(world), r.clock.now, createRowCache()).rows))
    // One timer total: the queue is re-armed for the new next deadline, never one timer per row.
    expect(r.driver.deadlineTimers()).toBe(1)
  })

  it('arms one timer for the earliest deadline and fires the pass when it runs', async () => {
    const world: World = {
      issues: [issue(1), issue(2)],
      prs: [],
      threads: [thread(threadIdFor(storyKey(1), 'u1'), { createdAt: iso(-2 * MIN), messages: [] })],
      launches: [launch(storyKey(1), { createdAt: iso(-2 * MIN), attemptedAt: iso(-2 * MIN) })],
    }
    const r = rig(world)
    r.mirror()
    await r.driver.start()
    const armed = r.timers.filter((t) => t.live && t.delayMs === 8 * MIN + 1)
    expect(armed).toHaveLength(1)
    r.clock.now = new Date(NOW.getTime() + 8 * MIN + 1000)
    armed[0]!.run()
    await r.driver.settle()
    expect(r.driver.lastPass().recomputed).toEqual([storyKey(1)])
  })
})

describe('a PR whose closing list comes from its body', () => {
  it('gets a closes edge with no full read, and a change to the PR re-derives the story it closes', async () => {
    const store = openHubStore({ path: ':memory:' })
    cleanups.push(() => store.close())
    const dual = createHubMirrorStore(store, () => undefined)
    await dual.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, markerRefs: [] } as never)
    await dual.saveIssues(REPO, [{ number: 5, title: 'Story 5', state: 'open', stateReason: null, body: '', url: 'u', updatedAt: iso(0), createdAt: iso(0), labels: [], comments: [] } as never], [5], [])
    const mirrorPr: MirrorPr = { number: 12, title: 'PR 12', state: 'open', draft: false, headSha: 'b'.repeat(40), headRef: 'feature/12', baseRef: 'develop', updatedAt: iso(0), labels: [], checks: 'success', body: 'Closes #5' }
    await dual.savePrs(REPO, [mirrorPr], [12], [])
    expect(store.dependents([refKey(5)], ['closes'])).toEqual([refKey(12)])

    // The driver, over a world where the PR closes story 5.
    const world: World = { issues: [issue(5), issue(6)], prs: [pr(12, { closes: [storyKey(5)] })], threads: [], launches: [] }
    const clock = { now: NOW }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => clock.now, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => driver.stop())
    await driver.start()
    // The PR changes (its checks fail), and the story's own facts change with it, as the snapshot builds `closingPrs` from the PR.
    world.prs = [pr(12, { closes: [storyKey(5)], checks: 'failure' })]
    world.issues = [issue(5, { closingPrs: [{ repo: REPO, number: 12, url: 'x' }] }), issue(6)]
    await dual.savePrs(REPO, [{ ...mirrorPr, checks: 'failure' }], [12], [])
    await driver.settle()
    expect(driver.lastPass().scope).toContain(storyKey(5))
    expect(driver.lastPass().scope).not.toContain(storyKey(6))
    expect(driver.lastPass().recomputed).toContain(storyKey(5))
  })
})

describe('a PR whose body names a story with refs #N', () => {
  // docketship#3074: the story reads the PR as its open work, so a change to the PR, or its close, has to re-derive the story.
  const setup = async () => {
    const store = openHubStore({ path: ':memory:' })
    cleanups.push(() => store.close())
    const dual = createHubMirrorStore(store, () => undefined)
    await dual.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, markerRefs: [] } as never)
    await dual.saveIssues(REPO, [{ number: 5, title: 'Story 5', state: 'open', stateReason: null, body: '', url: 'u', updatedAt: iso(0), createdAt: iso(0), labels: [], comments: [] } as never], [5], [])
    const mirrorPr: MirrorPr = { number: 12, title: 'PR 12', state: 'open', draft: false, headSha: 'b'.repeat(40), headRef: 'feature/12', baseRef: 'develop', updatedAt: iso(0), labels: [], checks: 'success', body: 'Does the work.\n\nrefs #5 and Refs o/other#9' }
    return { store, dual, mirrorPr }
  }

  it('gets a refs edge for each issue it names and no closes edge', async () => {
    const { store, dual, mirrorPr } = await setup()
    await dual.savePrs(REPO, [mirrorPr], [12], [])
    expect(store.dependents([refKey(5)], ['refs'])).toEqual([refKey(12)])
    expect(store.dependents([refKey(5)], ['closes'])).toEqual([])
    expect(store.dependents([hubKey({ repo: 'o/other', number: 9 })], ['refs'])).toEqual([refKey(12)])
  })

  it('re-derives the story it names when the PR changes', async () => {
    const { store, dual, mirrorPr } = await setup()
    await dual.savePrs(REPO, [mirrorPr], [12], [])
    const world: World = { issues: [issue(5, { closingPrs: [{ repo: REPO, number: 12, url: 'x' }] }), issue(6)], prs: [pr(12)], threads: [], launches: [] }
    const clock = { now: NOW }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => clock.now, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => driver.stop())
    await driver.start()
    world.prs = [pr(12, { checks: 'failure' })]
    await dual.savePrs(REPO, [{ ...mirrorPr, checks: 'failure' }], [12], [])
    await driver.settle()
    expect(driver.lastPass().scope).toContain(storyKey(5))
    expect(driver.lastPass().scope).not.toContain(storyKey(6))
  })

  it('re-derives a ready story when a PR that names it opens', async () => {
    const { store, dual, mirrorPr } = await setup()
    const world: World = { issues: [issue(5), issue(6)], prs: [], threads: [], launches: [] }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => driver.stop())
    await driver.start()
    world.prs = [pr(12)]
    world.issues = [issue(5, { closingPrs: [{ repo: REPO, number: 12, url: 'x' }] }), issue(6)]
    await dual.savePrs(REPO, [mirrorPr], [12], [])
    await driver.settle()
    expect(driver.lastPass().scope).toContain(storyKey(5))
    expect(driver.lastPass().scope).not.toContain(storyKey(6))
    expect(driver.lastPass().recomputed).toContain(storyKey(5))
  })

  it('re-derives the story it names when the PR leaves the open list', async () => {
    const { store, dual, mirrorPr } = await setup()
    await dual.savePrs(REPO, [mirrorPr], [12], [])
    const world: World = { issues: [issue(5, { closingPrs: [{ repo: REPO, number: 12, url: 'x' }] }), issue(6)], prs: [pr(12)], threads: [], launches: [] }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => driver.stop())
    await driver.start()
    world.prs = []
    world.issues = [issue(5), issue(6)]
    await dual.savePrs(REPO, [], [], [12])
    await driver.settle()
    expect(driver.lastPass().scope).toContain(storyKey(5))
    expect(driver.lastPass().recomputed).toContain(storyKey(5))
  })
})

describe('a PR whose closing link comes from its story branch (docketship#3141)', () => {
  // The work graph links a PR with no closing keyword to the story its `story/<ladder id>-slug` branch names (`addClosesEdges` in src/producer/work-graph/build.ts), and the snapshot copies
  // that PR into the story's `closingPrs`. The dual-write writes no edge for it, so when the PR merges and leaves the open list, nothing the store reports names the story.
  const setup = async () => {
    const store = openHubStore({ path: ':memory:' })
    cleanups.push(() => store.close())
    const dual = createHubMirrorStore(store, () => undefined)
    await dual.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, markerRefs: [] } as never)
    await dual.saveIssues(REPO, [5, 6].map((number) => ({ number, title: `Story ${number}`, state: 'open', stateReason: null, body: '', url: 'u', updatedAt: iso(0), createdAt: iso(0), labels: [], comments: [] }) as never), [5, 6], [])
    const mirrorPr = (number: number, story: number): MirrorPr => ({ number, title: `PR ${number}`, state: 'open', draft: false, headSha: 'b'.repeat(40), headRef: `story/AGENTS-${story}-perf-agent`, baseRef: 'develop', updatedAt: iso(0), labels: [], checks: 'success', body: 'Does the work.' })
    await dual.savePrs(REPO, [mirrorPr(12, 5), mirrorPr(13, 6)], [12, 13], [])
    return { store, dual }
  }
  const closer = (number: number) => ({ repo: REPO, number, url: `https://github.com/${REPO}/pull/${number}` })
  const branchPr = (number: number, story: number): PrSnapshot => pr(number, { headRef: `story/AGENTS-${story}-perf-agent`, closes: [storyKey(story)] })

  it('replays story:docketship/docketship#2745 on 2026-11-10T03:40Z: the PR merges while the story\'s thread has ended unsettled, and the next full check reports 0 mismatches', async () => {
    const { store, dual } = await setup()
    expect(store.dependents([refKey(5)], ['closes', 'refs'])).toEqual([])
    // The thread ended with the settle block; T3 settled it an hour later, so the row reads busy (work `ended`) with the PR as its open work.
    const ended = thread(threadIdFor(storyKey(5), 'u1'), {
      branch: 'story/AGENTS-5-perf-agent',
      pullRequests: [{ number: 12, repo: REPO, source: 'created' }],
      runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
      messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text: 'Opened PR #12.\n\nYOU CAN SETTLE THIS ISSUE NOW.', streaming: false, createdBy: null }],
    })
    // The hub's settle-on-done had marked the story ready ten minutes before the merge.
    const ready: IssueFacts['marker'] = { status: 'ready', rawStatus: 'ready', reason: null, until: null, confirmedAt: iso(-10 * MIN) }
    const world: World = { issues: [issue(5, { marker: ready, closingPrs: [closer(12)] }), issue(6)], prs: [branchPr(12, 5)], threads: [ended], launches: [] }
    const logs: string[] = []
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: (line) => logs.push(line) })
    cleanups.push(() => driver.stop())
    await driver.start()
    const factsOf = (): unknown => driver.rowOf(storyKey(5))?.state
    expect(factsOf()).toMatchObject({ kind: 'busy', work: { kind: 'ended' }, facts: { kind: 'in-review' } })

    // The bridge merges the PR: the mirror removes it, and the snapshot's story 5 has no closing PR left.
    world.prs = []
    world.issues = [issue(5, { marker: ready }), issue(6)]
    await dual.savePrs(REPO, [], [], [12])
    await driver.settle()
    const scope = driver.lastPass().scope
    logs.length = 0

    // The live check logged `incremental derive mismatch: row story:docketship/docketship#2745 field state` here.
    await driver.fullCheck()
    expect(logs.filter((line) => line.includes('mismatch: row'))).toEqual([])
    expect(scope).toContain(storyKey(5))
    expect(scope).not.toContain(storyKey(6))
    expect(factsOf()).toMatchObject({ kind: 'busy', facts: { kind: 'ready' } })
  })

  // docketship#4861: a story whose build thread settled done reads in-review while a PR on its story branch is open, so the PR's opening has to re-derive it.
  it('re-derives the story a story-branch PR names when that PR opens', async () => {
    const store = openHubStore({ path: ':memory:' })
    cleanups.push(() => store.close())
    const dual = createHubMirrorStore(store, () => undefined)
    await dual.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, markerRefs: [] } as never)
    await dual.saveIssues(REPO, [5, 6].map((number) => ({ number, title: `Story ${number}`, state: 'open', stateReason: null, body: '', url: 'u', updatedAt: iso(0), createdAt: iso(0), labels: [], comments: [] }) as never), [5, 6], [])
    const world: World = { issues: [issue(5), issue(6)], prs: [], threads: [], launches: [] }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => driver.stop())
    await driver.start()
    world.prs = [pr(12, { headRef: 'story/AGENTS-5-perf-agent' })]
    await dual.savePrs(REPO, [{ number: 12, title: 'PR 12', state: 'open', draft: false, headSha: 'b'.repeat(40), headRef: 'story/AGENTS-5-perf-agent', baseRef: 'develop', updatedAt: iso(0), labels: [], checks: 'success', body: 'Does the work.' }], [12], [])
    await driver.settle()
    expect(driver.lastPass().scope).toContain(storyKey(5))
    expect(driver.lastPass().scope).not.toContain(storyKey(6))
  })

  it('re-derives an idle story held for an outside wait when the PR its hold names merges', async () => {
    const { store, dual } = await setup()
    const policy: Sources['policy'] = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, holds: [{ labels: ['vendor'], unless: null, waitingOn: 'the vendor' }] } } }
    const world: World = { issues: [issue(5), issue(6, { labels: ['vendor'], closingPrs: [closer(13)] })], prs: [branchPr(13, 6)], threads: [], launches: [] }
    const driver = createIncrementalDerive({ store, read: () => ({ ...sourcesOf(world), policy }), now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => driver.stop())
    await driver.start()
    expect(driver.rowOf(storyKey(6))?.state).toMatchObject({ kind: 'idle', facts: { kind: 'held', why: { code: 'external', prs: [closer(13)] } } })

    world.prs = []
    world.issues = [issue(5), issue(6, { labels: ['vendor'] })]
    await dual.savePrs(REPO, [], [], [13])
    await driver.settle()

    expect(driver.lastPass().scope).toContain(storyKey(6))
    expect(plain(driver.rows())).toEqual(plain(deriveRows({ ...sourcesOf(world), policy }, NOW, createRowCache()).rows))
  })
})

describe('the full check', () => {
  it('logs zero mismatches when the incremental rows equal the full derive', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    r.logs.length = 0
    const mismatches = await r.driver.fullCheck()
    expect(mismatches).toBe(0)
    expect(r.logs.filter((line) => line.includes('mismatch: row'))).toEqual([])
    expect(r.logs.some((line) => /full check: 0 mismatches in 2001 rows/.test(line))).toBe(true)
  })

  it('logs the row key and the differing field when a stored row is altered, and replaces the stored row', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    const key = storyKey(7)
    const stored = r.driver.rows().find((row) => row.key === key)!
    r.store.upsert('rows', [{ key, data: { ...stored, title: 'altered' }, deadlineAt: null }])
    r.logs.length = 0

    const mismatches = await r.driver.fullCheck()

    expect(mismatches).toBe(1)
    expect(r.logs.filter((line) => line.includes('mismatch: row'))).toEqual([`incremental derive mismatch: row ${key} field title`])
    expect(r.logs.some((line) => /full check: 1 mismatch in 2001 rows/.test(line))).toBe(true)
    expect(plain(r.driver.rows())).toEqual(plain(deriveRows(sourcesOf(r.world), NOW, createRowCache()).rows))
    const again = await r.driver.fullCheck()
    expect(again).toBe(0)
  })

  it('names the stored and the derived state, work and facts kinds when a row\'s state differs (docketship#3141)', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    // Story 1 has a running thread (busy, work `working`, facts `ready`); story 30 has none (idle, facts `ready`).
    const busy = r.driver.rowOf(storyKey(1))!
    const idle = r.driver.rowOf(storyKey(30))!
    r.store.upsert('rows', [
      { key: busy.key, data: { ...busy, state: { kind: 'idle', facts: { kind: 'in-review', prs: [] }, t3: 'ok' } }, deadlineAt: null },
      { key: idle.key, data: { ...idle, state: { kind: 'busy', work: { kind: 'ended', thread: { threadId: 't' }, ending: { kind: 'silent' }, draining: false }, facts: { kind: 'blocked', refs: [] } } }, deadlineAt: null },
    ])
    r.logs.length = 0

    expect(await r.driver.fullCheck()).toBe(2)

    expect(r.logs.filter((line) => line.includes('mismatch: row'))).toEqual([
      `incremental derive mismatch: row ${storyKey(1)} field state (stored: state idle, facts in-review; derived: state busy, work working, facts ready)`,
      `incremental derive mismatch: row ${storyKey(30)} field state (stored: state busy, work ended, facts blocked; derived: state idle, facts ready)`,
    ])
  })

  it('runs at a jittered interval with a random phase', async () => {
    const world: World = { issues: [issue(1)], prs: [], threads: [], launches: [] }
    const early = rig(world, { random: () => 0 })
    early.mirror()
    await early.driver.start()
    const late = rig({ ...world }, { random: () => 0.99 })
    late.mirror()
    await late.driver.start()
    const phase = (r: Rig): number => r.timers.filter((t) => t.live).map((t) => t.delayMs).sort((a, b) => a - b).at(-1) ?? -1
    // The check's first run sits at random * period inside ten minutes; two hubs with different draws do not share a wake.
    expect(phase(early)).not.toBe(phase(late))
    expect(Math.max(phase(early), phase(late))).toBeLessThanOrEqual(10 * MIN)
  })
})

describe('a global change', () => {
  it('runs one full derive when the policy changes, and equals the full derive after it', async () => {
    const r = rig(bigWorld())
    r.mirror()
    await r.driver.start()
    const passes: string[] = []
    const policyOf = (stallLimitMs: number): Sources['policy'] => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, stallLimitMs } } })
    let policy = policyOf(DEFAULT_REPO_POLICY.stallLimitMs)
    const driver = createIncrementalDerive({
      store: r.store,
      read: () => ({ ...sourcesOf(r.world), policy }),
      now: () => NOW,
      random: () => 0.5,
      schedule: () => () => undefined,
      log: () => undefined,
      gate: () => JSON.stringify(policy),
    })
    cleanups.push(() => driver.stop())
    await driver.start()
    passes.push(driver.lastPass().kind)
    policy = policyOf(5 * MIN)
    await driver.settle()
    passes.push(driver.lastPass().kind)
    expect(passes).toEqual(['incremental', 'full'])
    expect(driver.lastPass().scope).toHaveLength(2001)
    expect(plain(driver.rows())).toEqual(plain(deriveRows({ ...sourcesOf(r.world), policy }, NOW, createRowCache()).rows))
  })

  it('derives nothing when the gate moves and no source changed', async () => {
    let gate = 'a'
    const r = rig(bigWorld(), { gate: () => gate })
    r.mirror()
    await r.driver.start()
    const before = r.driver.lastPass()
    gate = 'b'
    await r.driver.settle()
    expect(r.driver.lastPass()).toBe(before)
  })
})

describe('a restart', () => {
  it('over a stored file with no source changes re-derives zero rows and reads no sources', async () => {
    const world = bigWorld()
    const first = rig(world)
    first.mirror()
    await first.driver.start()
    expect(first.driver.rows()).toHaveLength(2001)
    first.driver.stop()

    // A second driver over the same store: the stored rows and cursors are all it has.
    const clock = { now: NOW }
    let reads = 0
    const second = createIncrementalDerive({ store: first.store, read: () => { reads++; return sourcesOf(world) }, now: () => clock.now, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => second.stop())
    await second.start()
    await second.settle()

    expect(reads).toBe(0)
    expect(second.lastPass().recomputed).toEqual([])
    expect(second.rows()).toHaveLength(2001)
    expect(plain(second.rows())).toEqual(plain(first.driver.rows()))
  })

  it('derives only what changed since the stored cursors', async () => {
    const world = bigWorld()
    const first = rig(world)
    first.mirror()
    await first.driver.start()
    first.driver.stop()
    // A thread changes while the hub is down.
    const changed = thread(threadIdFor(storyKey(3), 'u1'), { openUserInput: 'which?', version: 'v2' })
    world.threads = world.threads.map((t) => (t.threadId === changed.threadId ? changed : t))
    first.mirror({ threads: [changed.threadId] })

    const second = createIncrementalDerive({ store: first.store, read: () => sourcesOf(world), now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => second.stop())
    await second.start()
    await second.settle()

    expect(second.lastPass().kind).toBe('incremental')
    expect(second.lastPass().recomputed).toEqual([storyKey(3)])
    expect(plain(second.rows())).toEqual(plain(deriveRows(sourcesOf(world), NOW, createRowCache()).rows))
  })
})

describe('a restart under other rules (docketship#3137)', () => {
  /**
   * A store a first driver wrote under rules `a`, with each story row's label altered as an older build's `present()` would have written it (2026-11-12: 80e5a592f added
   * `presentation.decision` to every needs-you row, and the 01:49Z full check after the deploy found 134 rows without it). Story 5 changes while the hub is down.
   */
  function storedUnderOtherRules() {
    const world = bigWorld()
    const first = rig(world, { rulesVersion: 'a' })
    first.mirror()
    return {
      world,
      first,
      async restartWith(read: () => Sources, rulesVersion: string) {
        await first.driver.start()
        first.driver.stop()
        const old = first.driver.rows().filter((row) => row.kind === 'story').map((row) => ({ key: row.key, data: { ...row, presentation: { ...row.presentation, label: `${row.presentation.label} (old build)` } }, deadlineAt: null }))
        first.store.upsert('rows', old)
        world.issues = world.issues.map((i) => (i.number === 5 ? { ...i, title: 'Story 5, retitled', updatedAt: iso(-MIN) } : i))
        first.mirror({ issues: [5] })
        const logs: string[] = []
        const second = createIncrementalDerive({ store: first.store, read, now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: (line) => logs.push(line), rulesVersion })
        cleanups.push(() => second.stop())
        await second.start()
        return { second, logs }
      },
    }
  }

  it('derives every row on the first pass, so the next full check reports 0 mismatches', async () => {
    const stored = storedUnderOtherRules()
    const { second, logs } = await stored.restartWith(() => sourcesOf(stored.world), 'b')

    expect(second.lastPass().kind).toBe('full')
    expect(logs).toContain('incremental derive: the stored rows were derived by a build other than b, so the first pass derives every row')
    expect(plain(second.rows())).toEqual(plain(deriveRows(sourcesOf(stored.world), NOW, createRowCache()).rows))
    expect(await second.fullCheck()).toBe(0)
  })

  it('derives only what changed under the same rules, and keeps the stored rows it was not asked about', async () => {
    const stored = storedUnderOtherRules()
    const { second, logs } = await stored.restartWith(() => sourcesOf(stored.world), 'a')

    expect(second.lastPass().kind).toBe('incremental')
    expect(second.lastPass().recomputed).toEqual([storyKey(5)])
    expect(logs.filter((line) => line.includes('a build other than'))).toEqual([])
    expect(second.rowOf(storyKey(6))?.presentation.label).toMatch(/\(old build\)$/)
  })

  it('keeps the next pass a full derive when the first pass under new rules fails', async () => {
    const stored = storedUnderOtherRules()
    let fail = true
    const { second, logs } = await stored.restartWith(() => {
      if (fail) throw new Error('the mirror read timed out')
      return sourcesOf(stored.world)
    }, 'b')
    expect(logs.some((line) => line.startsWith('incremental derive: the first pass failed'))).toBe(true)

    fail = false
    await second.settle()

    expect(second.lastPass().kind).toBe('full')
    expect(await second.fullCheck()).toBe(0)
  })

  it('stays incremental on the restart after a full first pass under the new rules', async () => {
    const stored = storedUnderOtherRules()
    const { second } = await stored.restartWith(() => sourcesOf(stored.world), 'b')
    second.stop()
    const third = createIncrementalDerive({ store: stored.first.store, read: () => sourcesOf(stored.world), now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: () => undefined, rulesVersion: 'b' })
    cleanups.push(() => third.stop())
    await third.start()
    await third.settle()

    expect(third.lastPass().kind).toBe('incremental')
    expect(third.lastPass().recomputed).toEqual([])
  })
})

describe('a restart with a first-pass grace (#2763)', () => {
  /** A stored file whose thread 3 changed while the hub was down, and a second driver over it with a grace. */
  async function restarted() {
    const world = bigWorld()
    const first = rig(world)
    first.mirror()
    await first.driver.start()
    const storedBefore = plain(first.driver.rows())
    first.driver.stop()
    const changed = thread(threadIdFor(storyKey(3), 'u1'), { openUserInput: 'which?', version: 'v2' })
    world.threads = world.threads.map((t) => (t.threadId === changed.threadId ? changed : t))
    first.mirror({ threads: [changed.threadId] })
    const timers: Array<{ run: () => void; delayMs: number; live: boolean }> = []
    const reads = { count: 0 }
    const second = createIncrementalDerive({
      store: first.store,
      read: () => { reads.count++; return sourcesOf(world) },
      now: () => NOW,
      random: () => 0.5,
      schedule: (run, delayMs) => {
        const entry = { run, delayMs, live: true }
        timers.push(entry)
        return () => { entry.live = false }
      },
      log: () => undefined,
    })
    cleanups.push(() => second.stop())
    return { second, timers, reads, storedBefore, world }
  }

  it('serves the stored rows with no source read while the first pass waits, and runs the pass when the grace ends', async () => {
    const { second, timers, reads, storedBefore } = await restarted()
    const started = second.start({ firstPassGraceMs: 5_000 })
    expect(second.servesStored()).toBe(true)
    const served = await second.derivedStored()
    expect(reads.count).toBe(0)
    expect(plain(served.rows)).toEqual(storedBefore)

    const grace = timers.find((timer) => timer.delayMs === 5_000)
    expect(grace?.live).toBe(true)
    grace?.run()
    await started
    expect(second.servesStored()).toBe(false)
    expect(reads.count).toBe(1)
    expect(second.lastPass().recomputed).toEqual([storyKey(3)])
  })

  it('runs the first pass at release() before the grace ends', async () => {
    const { second, reads } = await restarted()
    const started = second.start({ firstPassGraceMs: 5_000 })
    expect(reads.count).toBe(0)
    second.release()
    await started
    expect(reads.count).toBe(1)
    expect(second.servesStored()).toBe(false)
  })

  it('lets settle() and derived() run the first pass at once, since a runner needs current rows', async () => {
    const { second, reads, world } = await restarted()
    void second.start({ firstPassGraceMs: 5_000 })
    const derived = await second.derived()
    expect(reads.count).toBe(1)
    expect(plain(derived.rows)).toEqual(plain(deriveRows(sourcesOf(world), NOW, createRowCache()).rows))
  })

  it('runs the first pass now on an empty store, with nothing stored to serve', async () => {
    const world = bigWorld()
    const empty = rig(world)
    empty.mirror()
    const reads = { count: 0 }
    const driver = createIncrementalDerive({ store: empty.store, read: () => { reads.count++; return sourcesOf(world) }, now: () => NOW, random: () => 0.5, schedule: () => () => undefined, log: () => undefined })
    cleanups.push(() => driver.stop())
    await driver.start({ firstPassGraceMs: 5_000 })
    expect(driver.servesStored()).toBe(false)
    expect(driver.rows()).toHaveLength(2001)
    expect(reads.count).toBe(1)
  })
})

/** A small seeded generator, so a failing day replays the same way. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('a recorded day of events replayed against the incremental derive', () => {
  it('reports zero mismatches at every full check across 288 events, each naming its subjects', async () => {
    const rand = seeded(2584)
    const pick = (n: number): number => Math.floor(rand() * n)
    const world: World = {
      issues: Array.from({ length: 400 }, (_, index) => issue(index + 1)),
      prs: Array.from({ length: 30 }, (_, index) => pr(3000 + index, { closes: [storyKey(index + 1)] })),
      threads: [],
      launches: [],
    }
    const r = rig(world)
    r.mirror()
    await r.driver.start()
    const blockedEdges = (i: IssueFacts) => i.blockedBy.map((b) => ({ kind: 'blocked-by', to: b.ref }))
    const writeIssue = (number: number): void => {
      const i = world.issues[number - 1]!
      r.store.transaction((tx) => tx.upsert('issues', [{ repo: REPO, number, data: i, edges: blockedEdges(i) }]))
    }
    const kinds = ['label', 'close', 'block', 'pr-checks', 'pr-new', 'thread-new', 'thread-message', 'thread-settle', 'launch'] as const
    const seen = new Set<string>()
    let mismatches = 0
    let nextPr = 3100
    for (let step = 1; step <= 288; step++) {
      r.clock.now = new Date(NOW.getTime() + step * 5 * MIN)
      const kind = kinds[pick(kinds.length)]!
      seen.add(kind)
      const n = pick(400) + 1
      if (kind === 'label') {
        world.issues[n - 1] = { ...world.issues[n - 1]!, labels: [...world.issues[n - 1]!.labels, `l${step}`], updatedAt: r.clock.now.toISOString() }
        writeIssue(n)
      } else if (kind === 'close') {
        world.issues[n - 1] = { ...world.issues[n - 1]!, state: 'closed', closedAt: r.clock.now.toISOString(), updatedAt: r.clock.now.toISOString() }
        writeIssue(n)
      } else if (kind === 'block') {
        const blocker = pick(400) + 1
        if (blocker !== n) {
          world.issues[n - 1] = { ...world.issues[n - 1]!, blockedBy: [{ ref: refKey(blocker) as IssueFacts['blockedBy'][number]['ref'], state: 'open' }], updatedAt: r.clock.now.toISOString() }
          writeIssue(n)
        }
      } else if (kind === 'pr-checks') {
        const index = pick(world.prs.length)
        world.prs[index] = { ...world.prs[index]!, checks: step % 2 === 0 ? 'failure' : 'success' }
        r.mirror({ prs: [world.prs[index]!.number] })
      } else if (kind === 'pr-new') {
        world.prs.push(pr(nextPr, { closes: [storyKey(n)], createdAt: r.clock.now.toISOString() }))
        r.mirror({ prs: [nextPr++] })
      } else if (kind === 'thread-new') {
        const id = threadIdFor(storyKey(n), `u${step}`)
        if (!world.threads.some((t) => t.threadId === id)) {
          world.threads.push(thread(id, { createdAt: r.clock.now.toISOString(), updatedAt: r.clock.now.toISOString() }))
          r.mirror({ threads: [id] })
        }
      } else if (kind === 'thread-message' && world.threads.length > 0) {
        const index = pick(world.threads.length)
        const t = world.threads[index]!
        world.threads[index] = { ...t, updatedAt: r.clock.now.toISOString(), messages: [...t.messages, { id: `m${step}`, role: 'assistant', createdAt: r.clock.now.toISOString(), text: `step ${step}`, streaming: false, createdBy: null }] }
        r.mirror({ threads: [t.threadId] })
      } else if (kind === 'thread-settle' && world.threads.length > 0) {
        const index = pick(world.threads.length)
        const t = world.threads[index]!
        world.threads[index] = { ...t, settledAt: r.clock.now.toISOString(), updatedAt: r.clock.now.toISOString(), runs: t.runs.map((run) => ({ ...run, status: 'completed' as const })) }
        r.mirror({ threads: [t.threadId] })
      } else if (kind === 'launch') {
        const subject = storyKey(n)
        if (!world.launches.some((l) => l.subjectKey === subject)) {
          world.launches.push(launch(subject, { createdAt: r.clock.now.toISOString(), attemptedAt: r.clock.now.toISOString() }))
          r.mirror({ launches: [subject] })
        }
      }
      await r.driver.settle()
      if (step % 24 === 0) mismatches += await r.driver.fullCheck()
    }

    mismatches += await r.driver.fullCheck()
    expect(seen.size).toBe(kinds.length)
    expect(r.logs.filter((line) => line.includes('mismatch: row'))).toEqual([])
    expect(mismatches).toBe(0)
  })
})
