// #1140: the backfill adapter reads GitHub only when the mirror is empty or forced.
import { describe, expect, it } from 'vitest'
import { createBackfiller } from '../../../src/github-mirror/backfill.js'
import { createMemoryMirrorStore } from '../../helpers/memory-mirror-store.js'
import type { MirrorIssue, MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'

const REPO = 'acme/app'

const issue = (number: number): MirrorIssue => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  stateReason: null,
  body: '',
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-10-29T12:00:00Z',
  labels: [],
  comments: [],
})

const pr = (number: number): MirrorPr => ({
  number,
  title: `PR ${number}`,
  state: 'open',
  draft: false,
  headSha: 'a'.repeat(40),
  headRef: `branch-${number}`,
  baseRef: 'develop',
  updatedAt: '2026-10-29T12:00:00Z',
  labels: [],
  checks: 'pending',
})

function setup() {
  const store = createMemoryMirrorStore()
  let issues = [issue(1), issue(2)]
  let prs = [pr(7)]
  let calls = 0
  let now = 1_000
  const backfiller = createBackfiller({
    store,
    now: () => now,
    cooldownMs: 60_000,
    source: {
      issues: async () => {
        calls += 1
        return { issues, etag: 'e-1', defaultBranch: 'develop' }
      },
      prs: async () => prs,
    },
  })
  return {
    store,
    backfiller,
    calls: () => calls,
    set: (next: { issues?: MirrorIssue[]; prs?: MirrorPr[] }) => {
      if (next.issues !== undefined) issues = next.issues
      if (next.prs !== undefined) prs = next.prs
    },
    tick: (ms: number) => {
      now += ms
    },
  }
}

describe('createBackfiller (#1140)', () => {
  it('fills an empty mirror once and writes the meta and changes', async () => {
    const h = setup()
    expect(await h.backfiller.backfill(REPO)).toEqual({ issues: true, prs: true })
    expect((await h.store.loadIssues(REPO)).map((i) => i.number)).toEqual([1, 2])
    expect((await h.store.loadPrs(REPO)).map((p) => p.number)).toEqual([7])
    expect(await h.store.loadMeta(REPO)).toEqual({ repo: REPO, defaultBranch: 'develop', etag: 'e-1' })
    expect((await h.store.readAfter(null)).map((entry) => entry.change.kind)).toEqual(['issues', 'prs'])
  })

  it('does not read a healthy mirror again, and force overrides it', async () => {
    const h = setup()
    await h.backfiller.backfill(REPO)
    expect(await h.backfiller.backfill(REPO)).toEqual({ issues: false, prs: false })
    expect(h.calls()).toBe(1)

    expect(await h.backfiller.backfill(REPO, { force: true })).toEqual({ issues: true, prs: true })
    expect(h.calls()).toBe(2)
  })

  it('removes issues the source no longer names', async () => {
    const h = setup()
    await h.backfiller.backfill(REPO)
    h.set({ issues: [issue(2)] })
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadIssues(REPO)).map((i) => i.number)).toEqual([2])
  })

  it('a forced backfill keeps an issue the mirror holds at a newer updatedAt than the list read, and replaces the one that is older (#2473)', async () => {
    const h = setup()
    await h.backfiller.backfill(REPO)
    // A write's read-back saved issue 1 with its label removed at 13:00; the list GitHub answers late still shows the label at 12:00. Issue 2 changed on GitHub at 14:00.
    await h.store.saveIssues(REPO, [{ ...issue(1), updatedAt: '2026-10-29T13:00:00Z', labels: [] }, issue(2)], [1], [])
    h.set({ issues: [{ ...issue(1), labels: [{ name: 'on-hold' }] }, { ...issue(2), title: 'Renamed', updatedAt: '2026-10-29T14:00:00Z' }] })

    await h.backfiller.backfill(REPO, { force: true })

    const held = await h.store.loadIssues(REPO)
    expect(held.find((i) => i.number === 1)).toMatchObject({ labels: [], updatedAt: '2026-10-29T13:00:00Z' })
    expect(held.find((i) => i.number === 2)?.title).toBe('Renamed')
  })

  it('honours the cooldown for a mirror that is no longer filled, while force bypasses it', async () => {
    const h = setup()
    await h.backfiller.backfill(REPO)
    // Empty the issue hash but keep the meta: the mirror is no longer "filled", so a normal call would read.
    await h.store.saveIssues(REPO, [], [], [1, 2])
    expect(await h.backfiller.backfill(REPO)).toEqual({ issues: false, prs: false })
    h.tick(60_000)
    expect(await h.backfiller.backfill(REPO)).toEqual({ issues: true, prs: true })
    expect(await h.backfiller.backfill(REPO, { force: true })).toEqual({ issues: true, prs: true })
  })

  it('a forced backfill keeps the meta fields it did not read: the work etags and the consumer ext (#1180)', async () => {
    const h = setup()
    await h.backfiller.backfill(REPO)
    await h.store.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: 'e-0', pullsEtag: 'p-1', checkEtags: { sha7: { runs: 'r', statuses: null } }, ext: { issues: true } })

    await h.backfiller.backfill(REPO, { force: true })

    expect(await h.store.loadMeta(REPO)).toEqual({ repo: REPO, defaultBranch: 'develop', etag: 'e-1', pullsEtag: 'p-1', checkEtags: { sha7: { runs: 'r', statuses: null } }, ext: { issues: true } })
  })

  it('a second forced pass over the same source saves no issue and no PR and appends no change; one edited issue on a third pass saves only that issue', async () => {
    const store = createMemoryMirrorStore()
    const saved: Array<{ kind: 'issues' | 'prs'; changed: readonly number[]; removed: readonly number[] }> = []
    const spy: typeof store = {
      ...store,
      saveIssues: async (repo, list, changed, removed) => {
        saved.push({ kind: 'issues', changed, removed })
        await store.saveIssues(repo, list, changed, removed)
      },
      savePrs: async (repo, list, changed, removed) => {
        saved.push({ kind: 'prs', changed, removed })
        await store.savePrs(repo, list, changed, removed)
      },
    }
    // Fresh objects with reordered keys on every read, as a new GitHub response parses.
    const reorder = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).reverse()) as T
    let issues = [issue(1), issue(2), issue(3)]
    const prs = [pr(7), pr(8)]
    const backfiller = createBackfiller({
      store: spy,
      source: { issues: async () => ({ issues: issues.map(reorder), etag: null, defaultBranch: 'develop' }), prs: async () => prs.map(reorder) },
    })

    await backfiller.backfill(REPO, { force: true })
    expect(saved).toEqual([
      { kind: 'issues', changed: [1, 2, 3], removed: [] },
      { kind: 'prs', changed: [7, 8], removed: [] },
    ])
    const changesAfterFirst = (await store.readAfter(null)).length

    saved.length = 0
    await backfiller.backfill(REPO, { force: true })
    expect(saved.flatMap((entry) => entry.changed)).toEqual([])
    expect(saved.flatMap((entry) => entry.removed)).toEqual([])
    expect((await store.readAfter(null)).length).toBe(changesAfterFirst)

    saved.length = 0
    issues = [issue(1), { ...issue(2), title: 'Issue 2, renamed' }, issue(3)]
    await backfiller.backfill(REPO, { force: true })
    expect(saved.filter((entry) => entry.kind === 'prs').flatMap((entry) => entry.changed)).toEqual([])
    expect(saved.filter((entry) => entry.kind === 'issues').flatMap((entry) => entry.changed)).toEqual([2])
    const events = (await store.readAfter(null)).slice(changesAfterFirst).map((entry) => entry.change)
    expect(events).toEqual([{ repo: REPO, kind: 'issues', numbers: [2], removed: [] }])
  })

  it('a removed issue reaches the store and the change event as removed, not as changed', async () => {
    const h = setup()
    await h.backfiller.backfill(REPO)
    const before = (await h.store.readAfter(null)).length
    h.set({ issues: [issue(2)] })
    await h.backfiller.backfill(REPO, { force: true })
    const events = (await h.store.readAfter(null)).slice(before).map((entry) => entry.change)
    expect(events).toEqual([{ repo: REPO, kind: 'issues', numbers: [], removed: [1] }])
  })
})

// #2632: a forced backfill of a filled mirror is a cursor read; a whole-repo read is for an empty mirror or an explicit `whole`.
describe('createBackfiller since reads (#2632)', () => {
  const at = (number: number, updatedAt: string): MirrorIssue => ({ ...issue(number), updatedAt })

  function sinceSetup() {
    const store = createMemoryMirrorStore()
    const wholeReads: string[] = []
    const lists: string[] = []
    const reads: number[] = []
    let remote: MirrorIssue[] = [at(1, '2026-10-29T10:00:00Z'), at(2, '2026-10-29T12:00:00Z'), at(3, '2026-10-29T11:00:00Z')]
    const backfiller = createBackfiller({
      store,
      source: {
        issues: async (repo) => {
          wholeReads.push(repo)
          return { issues: remote, etag: null, defaultBranch: 'develop' }
        },
        prs: async () => [],
        changedIssues: async (_repo, since) => {
          lists.push(since)
          // GitHub's `since` is inclusive: the newest held issue is listed again.
          return remote.filter((candidate) => candidate.updatedAt >= since).map(({ number, updatedAt }) => ({ number, updatedAt }))
        },
        issue: async (_repo, number) => {
          reads.push(number)
          return remote.find((candidate) => candidate.number === number) ?? null
        },
      },
    })
    return { store, backfiller, wholeReads, lists, reads, remote: (next: MirrorIssue[]) => (remote = next) }
  }

  it('reads an empty mirror whole: a fresh install has no cursor', async () => {
    const h = sinceSetup()
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.wholeReads).toEqual([REPO])
    expect(h.lists).toEqual([])
    expect((await h.store.loadIssues(REPO)).map((i) => i.number)).toEqual([1, 2, 3])
  })

  it('a forced backfill of a filled mirror lists issues since the newest held updatedAt and reads only the changed ones', async () => {
    const h = sinceSetup()
    await h.backfiller.backfill(REPO, { force: true })
    h.remote([at(1, '2026-10-29T10:00:00Z'), at(2, '2026-10-29T12:00:00Z'), { ...at(3, '2026-10-29T13:00:00Z'), title: 'Renamed' }])
    const before = (await h.store.readAfter(null)).length

    await h.backfiller.backfill(REPO, { force: true })

    expect(h.wholeReads).toEqual([REPO])
    expect(h.lists).toEqual(['2026-10-29T12:00:00Z'])
    // Issue 2 is listed again (inclusive `since`) but its updatedAt equals the held copy's, so only issue 3 is read.
    expect(h.reads).toEqual([3])
    expect((await h.store.loadIssues(REPO)).find((i) => i.number === 3)?.title).toBe('Renamed')
    const events = (await h.store.readAfter(null)).slice(before).map((entry) => entry.change)
    expect(events).toEqual([{ repo: REPO, kind: 'issues', numbers: [3], removed: [] }])
  })

  it('a listed issue whose read finds nothing (transferred or deleted since the list) leaves the mirror', async () => {
    const h = sinceSetup()
    await h.backfiller.backfill(REPO, { force: true })
    h.remote([at(1, '2026-10-29T10:00:00Z'), at(2, '2026-10-29T12:00:00Z')])
    const gone = createBackfiller({
      store: h.store,
      source: {
        issues: async () => ({ issues: [], etag: null, defaultBranch: 'develop' }),
        prs: async () => [],
        changedIssues: async () => [{ number: 3, updatedAt: '2026-10-29T14:00:00Z' }],
        issue: async () => null,
      },
    })
    await gone.backfill(REPO, { force: true })
    expect((await h.store.loadIssues(REPO)).map((i) => i.number)).toEqual([1, 2])
    const events = (await h.store.readAfter(null)).map((entry) => entry.change)
    expect(events.at(-1)).toEqual({ repo: REPO, kind: 'issues', numbers: [], removed: [3] })
  })

  it('whole: true reads the whole repo even when the mirror is filled', async () => {
    const h = sinceSetup()
    await h.backfiller.backfill(REPO, { force: true })
    await h.backfiller.backfill(REPO, { force: true, whole: true })
    expect(h.wholeReads).toEqual([REPO, REPO])
    expect(h.lists).toEqual([])
  })

  it('reads the whole repo when the list is cut off (the source answers null)', async () => {
    const h = sinceSetup()
    await h.backfiller.backfill(REPO, { force: true })
    const cut = createBackfiller({
      store: h.store,
      source: {
        issues: async (repo) => {
          h.wholeReads.push(repo)
          return { issues: [], etag: null, defaultBranch: 'develop' }
        },
        prs: async () => [],
        changedIssues: async () => null,
        issue: async () => null,
      },
    })
    await cut.backfill(REPO, { force: true })
    expect(h.wholeReads).toEqual([REPO, REPO])
  })
})

// #2646: a since read leaves three things a whole read settled: the marker refs, a deleted issue, and a closed issue older than the 30-day window.
describe('createBackfiller since reads keep what a whole read settled (#2646)', () => {
  const DAY = 86_400_000
  const NOW = Date.parse('2026-11-09T12:00:00Z')
  const at = (number: number, updatedAt: string, state: MirrorIssue['state'] = 'open'): MirrorIssue => ({ ...issue(number), updatedAt, state })

  function harness(options: { pickerMeta?: boolean; sweepMs?: number; keepClosed?: (held: MirrorIssue) => boolean } = {}) {
    const store = createMemoryMirrorStore()
    let clock = NOW
    let remote: MirrorIssue[] = [at(1, '2026-11-08T10:00:00Z'), at(2, '2026-11-08T12:00:00Z'), at(3, '2026-11-08T11:00:00Z')]
    let refs: Record<string, 'open' | 'closed' | null> = { 'acme/other#5': 'open' }
    let runPrs: MirrorMeta['runPrs'] | undefined = { 'acme/other#7': { state: 'open', base: 'develop' } }
    let live: Set<number> | null | undefined
    const wholeReads: string[] = []
    const refReads: number[][] = []
    const liveReads: string[] = []
    const singles: number[] = []
    const backfiller = createBackfiller({
      store,
      now: () => clock,
      pickerMeta: options.pickerMeta ?? true,
      ...(options.sweepMs === undefined ? {} : { sweepMs: options.sweepMs }),
      ...(options.keepClosed === undefined ? {} : { keepClosed: options.keepClosed }),
      source: {
        issues: async (repo) => {
          wholeReads.push(repo)
          return { issues: remote, etag: null, defaultBranch: 'develop', markerRefs: refs, runPrs }
        },
        prs: async () => [],
        changedIssues: async (_repo, since) => remote.filter((candidate) => candidate.updatedAt >= since).map(({ number, updatedAt }) => ({ number, updatedAt })),
        issue: async (_repo, number) => {
          singles.push(number)
          return remote.find((candidate) => candidate.number === number) ?? null
        },
        markerRefs: async (_repo, issues) => {
          refReads.push(issues.map((held) => held.number))
          return refs
        },
        runPrs: async () => runPrs ?? null,
        liveIssueNumbers: async (_repo, closedSince) => {
          liveReads.push(closedSince)
          return live === undefined ? new Set(remote.map((candidate) => candidate.number)) : live
        },
      },
    })
    return {
      store,
      backfiller,
      wholeReads,
      refReads,
      liveReads,
      singles,
      remote: (next: MirrorIssue[]) => (remote = next),
      refs: (next: Record<string, 'open' | 'closed' | null>) => (refs = next),
      runPrs: (next: MirrorMeta['runPrs'] | undefined) => (runPrs = next),
      live: (next: Set<number> | null) => (live = next),
      advance: (ms: number) => (clock += ms),
    }
  }

  it("updates the meta's markerRefs on a since read when a blocker in another repo changed state", async () => {
    const h = harness()
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadMeta(REPO))?.markerRefs).toEqual({ 'acme/other#5': 'open' })

    h.refs({ 'acme/other#5': 'closed' })
    await h.backfiller.backfill(REPO, { force: true })

    expect(h.wholeReads).toEqual([REPO])
    expect(h.refReads).toEqual([[1, 2, 3]])
    expect((await h.store.loadMeta(REPO))?.markerRefs).toEqual({ 'acme/other#5': 'closed' })
  })

  it("(#3274) updates the meta's runPrs on a since read when a PR a Run step names merged, keeps them when the read fails, and writes none to a store that is not the hub's", async () => {
    const h = harness()
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadMeta(REPO))?.runPrs).toEqual({ 'acme/other#7': { state: 'open', base: 'develop' } })

    h.runPrs({ 'acme/other#7': { state: 'merged', base: 'develop' } })
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadMeta(REPO))?.runPrs).toEqual({ 'acme/other#7': { state: 'merged', base: 'develop' } })

    h.runPrs(undefined)
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadMeta(REPO))?.runPrs).toEqual({ 'acme/other#7': { state: 'merged', base: 'develop' } })

    const bridge = harness({ pickerMeta: false })
    await bridge.backfiller.backfill(REPO, { force: true })
    await bridge.backfiller.backfill(REPO, { force: true })
    expect((await bridge.store.loadMeta(REPO))?.runPrs).toBeUndefined()
  })

  it('keeps the held markerRefs when the ref read fails, and writes none to a store that is not the hub’s', async () => {
    const h = harness()
    await h.backfiller.backfill(REPO, { force: true })
    h.refs(undefined as never)
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadMeta(REPO))?.markerRefs).toEqual({ 'acme/other#5': 'open' })

    const bridge = harness({ pickerMeta: false })
    await bridge.backfiller.backfill(REPO, { force: true })
    await bridge.backfiller.backfill(REPO, { force: true })
    expect((await bridge.store.loadMeta(REPO))?.markerRefs).toBeUndefined()
    expect(bridge.refReads).toEqual([])
  })

  it('drops an issue deleted on GitHub that no other issue’s update names, within the sweep interval', async () => {
    const h = harness({ sweepMs: 3_600_000 })
    await h.backfiller.backfill(REPO, { force: true })
    h.remote([at(1, '2026-11-08T10:00:00Z'), at(2, '2026-11-08T12:00:00Z')])

    // Inside the interval of the first read, nothing is checked.
    h.advance(60_000)
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.liveReads).toEqual([])
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2, 3])

    h.advance(3_600_000)
    await h.backfiller.backfill(REPO, { force: true })

    expect(h.liveReads).toEqual([new Date(NOW + 3_660_000 - 30 * DAY).toISOString()])
    expect(h.singles).toEqual([3])
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2])
    const events = (await h.store.readAfter(null)).map((entry) => entry.change)
    expect(events.at(-1)).toEqual({ repo: REPO, kind: 'issues', numbers: [], removed: [3] })
  })

  it('adds an open issue GitHub lists that the mirror never held and the cursor has passed (a lost `opened` delivery), once per sweep interval', async () => {
    const h = harness({ sweepMs: 3_600_000 })
    await h.backfiller.backfill(REPO, { force: true })
    // #3686 was created and labelled at 15:10:42; its `opened` delivery was lost and other issues moved the cursor past it.
    const lost: MirrorIssue = { ...at(3686, '2026-11-08T09:00:00Z'), labels: [{ name: 'bug' }, { name: 'tier:rough' }] }
    h.remote([at(1, '2026-11-08T10:00:00Z'), at(2, '2026-11-08T12:00:00Z'), at(3, '2026-11-08T11:00:00Z'), lost])

    // Inside the interval the cursor read lists nothing before 12:00, so the issue stays unseen.
    h.advance(60_000)
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2, 3])

    h.advance(3_600_000)
    await h.backfiller.backfill(REPO, { force: true })

    expect(h.singles).toEqual([3686])
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2, 3, 3686])
    const events = (await h.store.readAfter(null)).map((entry) => entry.change)
    expect(events.at(-1)).toEqual({ repo: REPO, kind: 'issues', numbers: [3686], removed: [] })
  })

  it('keeps an issue the live list lacks when its own read still finds it, and skips the sweep when the list read fails', async () => {
    const h = harness({ sweepMs: 1_000 })
    await h.backfiller.backfill(REPO, { force: true })
    h.live(new Set([1, 2]))
    h.advance(2_000)
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.singles).toEqual([3])
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2, 3])

    h.remote([at(1, '2026-11-08T10:00:00Z'), at(2, '2026-11-08T12:00:00Z')])
    h.live(null)
    h.advance(2_000)
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2, 3])
  })

  it('drops a closed issue last updated before the 30-day window, as a whole read left it out, and keeps an old open one', async () => {
    const h = harness()
    const old = new Date(NOW - 31 * DAY).toISOString()
    const recent = new Date(NOW - 29 * DAY).toISOString()
    h.remote([at(1, old, 'closed'), at(2, recent, 'closed'), at(3, old, 'open'), at(4, '2026-11-08T12:00:00Z')])
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2, 3, 4])

    await h.backfiller.backfill(REPO, { force: true })

    expect(h.wholeReads).toEqual([REPO])
    expect((await h.store.loadIssues(REPO)).map((held) => held.number)).toEqual([2, 3, 4])
    const events = (await h.store.readAfter(null)).map((entry) => entry.change)
    expect(events.at(-1)).toEqual({ repo: REPO, kind: 'issues', numbers: [], removed: [1] })
  })
})

// docketship#4513: `keepClosed` exempts a closed issue past the 30-day window, on a since read and on a whole read.
describe('createBackfiller keeps a closed issue past the window that keepClosed flags (docketship#4513)', () => {
  const DAY = 86_400_000
  const NOW = Date.parse('2026-11-09T12:00:00Z')
  const old = new Date(NOW - 31 * DAY).toISOString()
  const at = (number: number, updatedAt: string, state: MirrorIssue['state'] = 'open'): MirrorIssue => ({ ...issue(number), updatedAt, state })
  const keep = (held: MirrorIssue): boolean => held.number === 1
  const remote = [at(1, old, 'closed'), at(2, old, 'closed'), at(3, '2026-11-08T12:00:00Z')]

  function build() {
    const store = createMemoryMirrorStore()
    // A whole read lists a closed issue only inside the window (`fetchGraphAsync`); `windowed` switches that on after the first pass held every issue.
    let windowed = false
    const backfiller = createBackfiller({
      store,
      now: () => NOW,
      keepClosed: keep,
      source: {
        issues: async () => ({ issues: windowed ? remote.filter((candidate) => candidate.state === 'open') : remote, etag: null, defaultBranch: 'develop' }),
        prs: async () => [],
        changedIssues: async () => [],
        issue: async (_repo, number) => remote.find((candidate) => candidate.number === number) ?? null,
      },
    })
    return { store, backfiller, window: () => (windowed = true) }
  }

  it('a since read drops the unflagged old closed issue and keeps the flagged one', async () => {
    const { store, backfiller } = build()
    await backfiller.backfill(REPO, { force: true })
    expect((await store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 2, 3])
    await backfiller.backfill(REPO, { force: true })
    expect((await store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 3])
  })

  it('a whole read, which leaves every old closed issue out, carries the flagged one over from the held copy', async () => {
    const { store, backfiller, window } = build()
    await backfiller.backfill(REPO, { force: true })
    window()
    await backfiller.backfill(REPO, { force: true, whole: true })
    expect((await store.loadIssues(REPO)).map((held) => held.number)).toEqual([1, 3])
  })
})

// #3143: removing a `blocked_by` link changes neither the issue's `updated_at` nor sends a delivery, so a since read never lists the issue and the held `blockedBy` stays.
describe('createBackfiller since reads re-read the held blockers (#3143)', () => {
  const NOW = Date.parse('2026-11-12T12:00:00Z')
  const blocked = (number: number, blockers: number[], state: MirrorIssue['state'] = 'open'): MirrorIssue => ({
    ...issue(number),
    updatedAt: '2026-11-07T22:08:50Z',
    state,
    blockedBy: blockers.map((blocker) => ({ number: blocker, state: 'open' as const })),
  })

  function harness(options: { blockerSweepMs?: number } = {}) {
    const store = createMemoryMirrorStore()
    let clock = NOW
    let remote: MirrorIssue[] = [blocked(1, [9]), blocked(2, [9]), blocked(3, []), blocked(4, [9], 'closed')]
    const wholeReads: string[] = []
    const singles: number[] = []
    const backfiller = createBackfiller({
      store,
      now: () => clock,
      pickerMeta: true,
      ...(options.blockerSweepMs === undefined ? {} : { blockerSweepMs: options.blockerSweepMs }),
      source: {
        issues: async (repo) => {
          wholeReads.push(repo)
          return { issues: remote, etag: null, defaultBranch: 'develop' }
        },
        prs: async () => [],
        changedIssues: async (_repo, since) => remote.filter((candidate) => candidate.updatedAt >= since).map(({ number, updatedAt }) => ({ number, updatedAt })),
        issue: async (_repo, number) => {
          singles.push(number)
          return remote.find((candidate) => candidate.number === number) ?? null
        },
        liveIssueNumbers: async () => new Set(remote.map((candidate) => candidate.number)),
      },
    })
    return { store, backfiller, wholeReads, singles, remote: (next: MirrorIssue[]) => (remote = next), advance: (ms: number) => (clock += ms) }
  }

  it('drops a stored blocker GitHub no longer lists (#1924: the blocker has no row here), with no change to the issue’s updatedAt, and reads only the open blocked rows', async () => {
    const h = harness({ blockerSweepMs: 600_000 })
    await h.backfiller.backfill(REPO, { force: true })
    expect((await h.store.loadIssues(REPO)).find((held) => held.number === 1)?.blockedBy).toEqual([{ number: 9, state: 'open' }])

    // GitHub removes the link from #1 and #4; neither issue's updatedAt moves.
    h.remote([blocked(1, []), blocked(2, [9]), blocked(3, []), blocked(4, [], 'closed')])
    h.advance(600_000)
    await h.backfiller.backfill(REPO, { force: true })

    const held = await h.store.loadIssues(REPO)
    expect(held.find((issue) => issue.number === 1)?.blockedBy).toEqual([])
    expect(held.find((issue) => issue.number === 2)?.blockedBy).toEqual([{ number: 9, state: 'open' }])
    // Only #1 and #2 (open, with an open blocker) are read: not #3 (no blockers) and not #4 (closed).
    expect(h.singles).toEqual([1, 2])
    const events = (await h.store.readAfter(null)).map((entry) => entry.change)
    expect(events.at(-1)).toEqual({ repo: REPO, kind: 'issues', numbers: [1], removed: [] })
  })

  it('reads an issue whose only open blocker is one GitHub counts and does not list, so the count drops once that blocker closes (#4829)', async () => {
    const h = harness({ blockerSweepMs: 600_000 })
    h.remote([{ ...blocked(1, []), unlistedBlockers: 1 }, { ...blocked(3, []), unlistedBlockers: 0 }])
    await h.backfiller.backfill(REPO, { force: true })

    // The blocker closes in a repo the App cannot read: no delivery, and #1's updatedAt stays.
    h.remote([{ ...blocked(1, []), unlistedBlockers: 0 }, { ...blocked(3, []), unlistedBlockers: 0 }])
    h.advance(600_000)
    await h.backfiller.backfill(REPO, { force: true })

    expect(h.singles).toEqual([1])
    expect((await h.store.loadIssues(REPO)).find((held) => held.number === 1)?.unlistedBlockers).toBe(0)
  })

  it('reads the blockers once per interval, not on every since read', async () => {
    const h = harness({ blockerSweepMs: 600_000 })
    await h.backfiller.backfill(REPO, { force: true })
    h.advance(120_000)
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.singles).toEqual([])
    h.advance(480_000)
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.singles).toEqual([1, 2])
    h.advance(120_000)
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.singles).toEqual([1, 2])
  })

  it('keeps the held blockers when a blocker read fails', async () => {
    const h = harness({ blockerSweepMs: 1_000 })
    await h.backfiller.backfill(REPO, { force: true })
    const logs: string[] = []
    const failing = createBackfiller({
      store: h.store,
      now: () => NOW + 5_000,
      blockerSweepMs: 1_000,
      log: (message) => logs.push(message),
      source: {
        issues: async () => ({ issues: [], etag: null, defaultBranch: 'develop' }),
        prs: async () => [],
        changedIssues: async () => [],
        issue: async () => {
          throw new Error('graphql down')
        },
      },
    })
    await expect(failing.backfill(REPO, { force: true })).resolves.toEqual({ issues: true, prs: true })
    expect((await h.store.loadIssues(REPO)).find((held) => held.number === 1)?.blockedBy).toEqual([{ number: 9, state: 'open' }])
    expect(logs.some((line) => line.includes('graphql down'))).toBe(true)
  })
})

describe('createBackfiller reads a blocked issue once in a pass that already read it again (#4829)', () => {
  it('the blocker sweep skips an issue needsReread just read', async () => {
    const store = createMemoryMirrorStore()
    const singles: number[] = []
    const before: MirrorIssue = { ...issue(1), blockedBy: [{ number: 9, state: 'open' }] }
    await store.saveIssues(REPO, [before], [1], [])
    await store.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const backfiller = createBackfiller({
      store,
      needsReread: (held) => held.unlistedBlockers === undefined,
      source: {
        issues: async () => ({ issues: [], etag: null, defaultBranch: 'develop' }),
        prs: async () => [],
        changedIssues: async () => [],
        issue: async (_repo, number) => {
          singles.push(number)
          return { ...before, unlistedBlockers: 0 }
        },
      },
    })
    await backfiller.backfill(REPO, { force: true })
    expect(singles).toEqual([1])
  })
})

describe('createBackfiller since reads re-read an issue whose record lacks a field a reader needs (#3377)', () => {
  const NOW = Date.parse('2026-11-13T12:00:00Z')
  const withAuthor = (number: number, association?: string): MirrorIssue => ({
    ...issue(number),
    ext: { author: { login: 'example-owner', isBot: false, ...(association === undefined ? {} : { association }) } },
  })
  const lacksAssociation = (held: MirrorIssue): boolean => {
    const author = (held.ext as { author?: { association?: string } } | undefined)?.author
    return author !== undefined && author.association === undefined
  }

  async function harness() {
    const store = createMemoryMirrorStore()
    const singles: number[] = []
    // The mirror holds #1 (written before the association was kept) and #2 (written after); GitHub answers each with the association.
    const remote = [withAuthor(1, 'MEMBER'), withAuthor(2, 'MEMBER')]
    await store.saveIssues(REPO, [withAuthor(1), withAuthor(2, 'MEMBER')], [1, 2], [])
    await store.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const backfiller = createBackfiller({
      store,
      now: () => NOW,
      needsReread: lacksAssociation,
      source: {
        issues: async () => ({ issues: remote, etag: null, defaultBranch: 'develop' }),
        prs: async () => [],
        changedIssues: async () => [],
        issue: async (_repo, number) => {
          singles.push(number)
          return remote.find((candidate) => candidate.number === number) ?? null
        },
      },
    })
    return { store, backfiller, singles }
  }

  it('reads only the held issue that lacks the field, keeps what it read, and does not read it again', async () => {
    const h = await harness()
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.singles).toEqual([1])
    const held = await h.store.loadIssues(REPO)
    expect((held.find((i) => i.number === 1)?.ext as { author: { association?: string } }).author.association).toBe('MEMBER')
    await h.backfiller.backfill(REPO, { force: true })
    expect(h.singles).toEqual([1])
  })
})

describe('createBackfiller keeps a dropped closed child in its epic\'s sub-issue list (docketship#5050)', () => {
  type Sub = NonNullable<MirrorIssue['subIssues']>[number]
  const NOW = Date.parse('2026-12-15T00:00:00Z')
  const OLD = '2026-11-01T12:00:00Z'
  const entry = (number: number, over: Partial<Sub> = {}): Sub => ({ number, title: `Issue ${number}`, state: 'open', body: '', labels: [], ...over })
  const child = (number: number, stateReason: string): MirrorIssue => ({ ...issue(number), state: 'closed', stateReason, updatedAt: OLD })

  it('copies the child\'s state and close reason into the entry a close delivery left open, as the since read drops the child', async () => {
    const store = createMemoryMirrorStore()
    // A close delivery patches the child alone, so the epic's entries still read open. #4 is another repo's issue that shares #2's number.
    const epic: MirrorIssue = { ...issue(1), updatedAt: '2026-12-14T00:00:00Z', subIssues: [entry(2), entry(3, { state: 'closed', stateReason: 'completed' }), entry(2, { repo: 'other/repo' })] }
    await store.saveIssues(REPO, [epic, child(2, 'completed'), child(3, 'not_planned')], [1, 2, 3], [])
    await store.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const backfiller = createBackfiller({
      store,
      now: () => NOW,
      source: { issues: async () => ({ issues: [], etag: null, defaultBranch: 'develop' }), prs: async () => [], changedIssues: async () => [], issue: async () => null },
    })
    await backfiller.backfill(REPO, { force: true })
    const held = await store.loadIssues(REPO)
    expect(held.map((i) => i.number)).toEqual([1])
    expect(held[0]?.subIssues?.map((e) => [e.repo ?? REPO, e.number, e.state, e.stateReason])).toEqual([
      [REPO, 2, 'closed', 'completed'],
      [REPO, 3, 'closed', 'not_planned'],
      ['other/repo', 2, 'open', undefined],
    ])
  })

  it('copies into an epic a delivery wrote while a whole read ran, and leaves an epic the whole read itself returned', async () => {
    const store = createMemoryMirrorStore()
    const epicOf = (number: number): MirrorIssue => ({ ...issue(number), updatedAt: '2026-12-14T00:00:00Z', subIssues: [entry(3)] })
    await store.saveIssues(REPO, [epicOf(1), epicOf(2), child(3, 'completed')], [1, 2, 3], [])
    await store.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const backfiller = createBackfiller({
      store,
      now: () => NOW,
      source: {
        // The whole read leaves #3 out of its window. A comment on epic #1 lands while it runs; #2 comes back as GitHub lists it.
        issues: async () => {
          await store.saveIssues(REPO, [{ ...epicOf(1), comments: [{ id: 9, body: 'landed during the read' }] }, epicOf(2), child(3, 'completed')], [1], [])
          return { issues: [epicOf(1), epicOf(2)], etag: null, defaultBranch: 'develop' }
        },
        prs: async () => [],
      },
    })
    await backfiller.backfill(REPO, { force: true, whole: true })
    const held = await store.loadIssues(REPO)
    expect(held.map((i) => [i.number, i.subIssues?.[0]?.state])).toEqual([[1, 'closed'], [2, 'open']])
  })

  it('does not count a recently closed child that left for another reason, such as a deletion', async () => {
    const store = createMemoryMirrorStore()
    const epic: MirrorIssue = { ...issue(1), updatedAt: '2026-12-14T00:00:00Z', subIssues: [entry(2)] }
    await store.saveIssues(REPO, [epic, { ...child(2, 'completed'), updatedAt: '2026-12-13T00:00:00Z' }], [1, 2], [])
    await store.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const backfiller = createBackfiller({
      store,
      now: () => NOW,
      // GitHub's live list lacks #2 and reading it alone finds nothing.
      source: { issues: async () => ({ issues: [], etag: null, defaultBranch: 'develop' }), prs: async () => [], changedIssues: async () => [], liveIssueNumbers: async () => new Set([1]), issue: async () => null },
    })
    await backfiller.backfill(REPO, { force: true })
    const held = await store.loadIssues(REPO)
    expect(held.map((i) => i.number)).toEqual([1])
    expect(held[0]?.subIssues?.[0]?.state).toBe('open')
  })
})

// docketship#316: a PR's merge moves the PR, not always the `updatedAt` of the issue that lists it, so a since read never names the issue and its stored link reads OPEN after the merge.
describe('createBackfiller since reads re-read an issue whose linked PR is no longer open (docketship#316)', () => {
  const NOW = Date.parse('2026-11-12T12:00:00Z')
  const linked = (number: number, prs: Array<{ number: number; state: 'OPEN' | 'MERGED' }>, state: MirrorIssue['state'] = 'closed'): MirrorIssue => ({ ...issue(number), updatedAt: '2026-11-07T22:08:50Z', state, ext: { prs } })

  function harness(first: MirrorIssue[]) {
    const store = createMemoryMirrorStore()
    let clock = NOW
    let remote = first
    let failing = false
    const singles: number[] = []
    const logs: string[] = []
    const backfiller = createBackfiller({
      store, now: () => clock, pickerMeta: true, blockerSweepMs: 600_000, log: (line) => logs.push(line),
      source: {
        issues: async () => ({ issues: remote, etag: null, defaultBranch: 'develop' }),
        prs: async () => [pr(50)],
        changedIssues: async (_repo, since) => remote.filter((held) => held.updatedAt >= since).map(({ number, updatedAt }) => ({ number, updatedAt })),
        issue: async (_repo, number) => {
          singles.push(number)
          if (failing) throw new Error('graphql down')
          return remote.find((held) => held.number === number) ?? null
        },
      },
    })
    const pass = () => backfiller.backfill(REPO, { force: true })
    return { store, singles, logs, pass, remote: (next: MirrorIssue[]) => (remote = next), fail: (on: boolean) => (failing = on), advance: (ms: number) => (clock += ms) }
  }

  it('stores the merged state, reading only the issue whose OPEN link no open PR matches', async () => {
    const h = harness([linked(1, [{ number: 40, state: 'OPEN' }]), linked(2, [{ number: 50, state: 'OPEN' }], 'open'), linked(3, [{ number: 41, state: 'MERGED' }]), linked(4, [])])
    await h.pass()
    h.remote([linked(1, [{ number: 40, state: 'MERGED' }]), linked(2, [{ number: 50, state: 'OPEN' }], 'open'), linked(3, [{ number: 41, state: 'MERGED' }]), linked(4, [])])
    await h.pass()
    expect(h.singles).toEqual([1])
    expect((await h.store.loadIssues(REPO)).find((held) => held.number === 1)?.ext).toEqual({ prs: [{ number: 40, state: 'MERGED' }] })
    await h.pass()
    expect(h.singles).toEqual([1])
  })

  it('reads an issue GitHub still answers OPEN for once per interval', async () => {
    const h = harness([linked(1, [{ number: 40, state: 'OPEN' }])])
    await h.pass()
    await h.pass()
    await h.pass()
    expect(h.singles).toEqual([1])
    h.advance(6 * 3_600_000)
    await h.pass()
    expect(h.singles).toEqual([1, 1])
  })

  it('reads at most 25 issues a pass and the rest on the next', async () => {
    const h = harness(Array.from({ length: 30 }, (_, i) => linked(i + 1, [{ number: 100 + i, state: 'OPEN' }])))
    await h.pass()
    await h.pass()
    expect(h.singles).toHaveLength(25)
    await h.pass()
    expect(new Set(h.singles).size).toBe(30)
  })

  it('keeps the held copy when the read fails, and tries again on the next pass', async () => {
    const h = harness([linked(1, [{ number: 40, state: 'OPEN' }])])
    await h.pass()
    h.fail(true)
    await expect(h.pass()).resolves.toEqual({ issues: true, prs: true })
    expect(await h.store.loadIssues(REPO)).toHaveLength(1)
    expect(h.logs.some((line) => line.includes('graphql down'))).toBe(true)
    h.fail(false)
    await h.pass()
    expect(h.singles).toEqual([1, 1])
  })
})
