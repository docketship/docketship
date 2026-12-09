// docketship#2873: the hub's live feed recomputes the page rows about once a second while threads run, and each compute rebuilt, cloned and froze every row (~120 ms for ~2,400 rows
// in the 2026-11-10 hub profile). `buildPageRows` with `reuse` hands out the last build's row object for a row whose inputs are the same. These tests change one input at a time over a
// 2,000-row world and check the reused rows against a build with no reuse.
import { randomBytes } from 'node:crypto'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import type { Viewer } from '../../../src/core/addressee.js'
import type { GithubSnapshot, IssueFacts, PrSnapshot, Row, SubjectKey, ThreadFacts } from '../../../src/core/model.js'
import { buildPageRows, createPageRowReuse, type PageRowDetails } from '../../../packages/hub/src/rows/page-rows.js'
import type { PageRow } from '../../../src/core/page-rows-types.js'

const REPOS = ['acme/app', 'acme/api'] as const
const NOW = Date.parse('2026-11-10T12:00:00.000Z')
const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString()

const issue = (key: SubjectKey, repo: string, number: number, over: Partial<IssueFacts> = {}): IssueFacts => ({
  key, repo, number, kind: key.startsWith('epic:') ? 'epic' : 'story', title: `Issue ${number}`, url: `https://github.com/${repo}/issues/${number}`, state: 'open', stateReason: null,
  createdAt: iso(-86_400_000), updatedAt: iso(-3_600_000), closedAt: null, labels: ['story', `area-${number % 3}`], marker: null, blockedBy: [], markerRefs: [],
  hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
}) as IssueFacts

const pr = (repo: string, number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: `pr:${repo}#${number}`, repo, number, title: `feat: ${number}`, url: `https://github.com/${repo}/pull/${number}`, isDraft: false, checks: 'success', mergeable: 'MERGEABLE', reviewDecision: null,
  headRef: `story/${number}`, baseRef: 'develop', headSha: 'a'.repeat(40), labels: [], createdAt: iso(-7_200_000), body: '', files: [], filesTruncated: false, closes: [`story:${repo}#${number - 5000}`], reviewedSha: null, author: 'dana-dev', ...over,
}) as PrSnapshot

const thread = (threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId, createdAt: iso(-600_000), updatedAt: iso(-60_000), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: iso(0), branch: null, relationshipToParent: null,
  parentThreadId: null, pullRequests: [], runs: [], messages: [], openUserInput: null, subagents: [], ...over,
}) as ThreadFacts

const row = (key: SubjectKey, kind: Row['kind'], repo: string, over: { threadId?: string; red?: boolean; section?: string; title?: string } = {}): Row => ({
  key, kind, repo, title: over.title ?? key, url: `https://github.com/${repo}/x`,
  state: over.threadId === undefined
    ? { kind: 'idle', facts: { kind: over.red === true ? 'red' : 'ready' } }
    : { kind: 'busy', work: { kind: 'working', thread: { threadId: over.threadId }, lastActivityAt: iso(-180_000) }, facts: { kind: over.red === true ? 'red' : 'ready' } },
  presentation: { section: over.section ?? (over.threadId === undefined ? 'ready' : 'running'), label: over.red === true ? 'Red: checks failing' : 'x', actions: over.threadId === undefined ? [{ op: 'start' }] : [{ op: 'open' }, { op: 'reply' }, { op: 'settle' }] },
  annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
  hidden: false,
}) as unknown as Row

interface World {
  rows: Row[]
  issues: IssueFacts[]
  prs: PrSnapshot[]
  threads: ThreadFacts[]
  machines: Map<string, string>
  unreachable: Set<string>
  fixNotes: Map<SubjectKey, string>
  staleNotes: Map<SubjectKey, string>
  launchEnvs: Map<SubjectKey, string>
  lagging: Set<string>
  viewer: Viewer | undefined
  colors: Map<string, Record<string, string>>
  bodies: Map<string, string>
  now: number
}

/** 1,500 stories (every 25th running on a thread), 20 epics, 480 PRs (every 5th red), over two repos. */
const world = (): World => {
  const rows: Row[] = []
  const issues: IssueFacts[] = []
  const prs: PrSnapshot[] = []
  const threads: ThreadFacts[] = []
  const machines = new Map<string, string>()
  for (let e = 0; e < 20; e++) {
    const repo = REPOS[e % 2] as string
    const key: SubjectKey = `epic:${repo}#${9000 + e}`
    rows.push(row(key, 'epic', repo, { title: `Epic ${e}` }))
    issues.push(issue(key, repo, 9000 + e, { labels: ['epic'] }))
  }
  for (let i = 1; i <= 1500; i++) {
    const repo = REPOS[i % 2] as string
    const key: SubjectKey = `story:${repo}#${i}`
    const threadId = i % 25 === 0 ? `t-${i}` : undefined
    rows.push(row(key, 'story', repo, threadId === undefined ? {} : { threadId }))
    issues.push(issue(key, repo, i, { epic: `epic:${repo}#${9000 + ((i * 7) % 20) - ((i * 7) % 20) % 2 + (i % 2)}` as SubjectKey }))
    if (threadId !== undefined) {
      threads.push(thread(threadId))
      machines.set(threadId, i % 2 === 0 ? 'alpha' : 'beta')
    }
  }
  for (let j = 1; j <= 480; j++) {
    const repo = REPOS[j % 2] as string
    rows.push(row(`pr:${repo}#${5000 + j}`, 'pr', repo, { red: j % 5 === 0 }))
    prs.push(pr(repo, 5000 + j))
  }
  const fixNotes = new Map<SubjectKey, string>(prs.filter((_, j) => (j + 1) % 5 === 0).slice(0, 10).map((p) => [p.key, 'bridge full 3 of 3']))
  return {
    rows, issues, prs, threads, machines, unreachable: new Set(), fixNotes, staleNotes: new Map([[`story:acme/api#3`, 'stale for 9 days']]), launchEnvs: new Map([[`story:acme/app#50`, 'env-beta']]),
    lagging: new Set(), viewer: { login: 'example-owner', role: 'maintainer' }, colors: new Map(REPOS.map((repo) => [repo, { story: '0e8a16', epic: '5319e7', 'area-1': 'd73a4a' }])),
    bodies: new Map([[`acme/app#2`, 'About two.\n\n## Done when\n- [ ] it works\n']]), now: NOW,
  }
}

/** The build input `buildPageRows` reads from `w`; each reader looks `w` up when called, as the hub's do. */
const inputOf = (w: World) => {
  const github: GithubSnapshot = { issues: w.issues, prs: w.prs, envs: [], problem: null }
  const details: PageRowDetails = {
    labelColors: (repo) => w.colors.get(repo) ?? {},
    body: (repo, number) => w.bodies.get(`${repo}#${number}`) ?? null,
    reviewScreenshotUrl: () => null,
    ladderId: (_repo, number) => (number >= 9000 ? `E${number - 9000}` : null),
    epicCode: () => null,
  }
  return {
    rows: w.rows,
    github,
    project: (repo: string) => `/work/${repo.split('/')[1]}`,
    threadUrlFor: (threadId: string) => `t3code://threads/env/${threadId}`,
    threadMachineFor: (threadId: string) => w.machines.get(threadId) ?? null,
    threadReachable: (threadId: string) => !w.unreachable.has(threadId),
    launchEnvironmentFor: (subject: SubjectKey) => w.launchEnvs.get(subject) ?? null,
    fixNoteFor: (subject: SubjectKey) => w.fixNotes.get(subject) ?? null,
    staleNoteFor: (subject: SubjectKey) => w.staleNotes.get(subject) ?? null,
    laggingRepos: w.lagging,
    now: new Date(w.now),
    threads: w.threads,
    details,
    ...(w.viewer === undefined ? {} : { viewer: w.viewer }),
  }
}

const sealed = (row: PageRow): PageRow => Object.freeze(structuredClone(row))

/** Replaces the element of `list` that `match` picks with `edit` of it, in a new list. */
const swap = <T,>(list: readonly T[], match: (item: T) => boolean, edit: (item: T) => T): T[] => list.map((item) => (match(item) ? edit(item) : item))

describe('buildPageRows reuses the rows whose inputs held (#2873)', () => {
  it('builds 1 row after one thread changes, and hands every other row out as the same object', () => {
    const w = world()
    const reuse = createPageRowReuse(sealed)
    const first = buildPageRows({ ...inputOf(w), reuse })
    expect(first.length).toBeGreaterThan(1900)
    expect(reuse.built).toBe(first.length)
    w.threads = swap(w.threads, (t) => t.threadId === 't-25', (t) => ({ ...t, openTool: { name: 'Bash', since: iso(-120_000) } }) as ThreadFacts)
    const second = buildPageRows({ ...inputOf(w), reuse })
    expect(reuse.built).toBe(1)
    const changed = second.findIndex((r) => r.key === 'story:acme/api#25')
    expect(second[changed]?.threadNote).toBe('in Bash for 2m')
    second.forEach((r, i) => {
      if (i !== changed) expect(r).toBe(first[i])
    })
    expect(second).toEqual(buildPageRows(inputOf(w)))
  })

  /** Each change, and whether it reaches every row (the viewer does: a row's view of it is an input). */
  const steps: Array<[string, (w: World) => void, 'every row'?]> = [
    ['issue facts', (w) => { w.issues = swap(w.issues, (i) => i.key === 'story:acme/app#2', (i) => ({ ...i, title: 'Renamed', labels: ['story', 'area-1'] })) }],
    ['PR', (w) => { w.prs = swap(w.prs, (p) => p.number === 5003, (p) => ({ ...p, headSha: 'b'.repeat(40) })) }],
    ['thread tool', (w) => { w.threads = swap(w.threads, (t) => t.threadId === 't-50', (t) => ({ ...t, openTool: { name: 'Edit', since: iso(-60_000) } }) as ThreadFacts) }],
    ['thread machine', (w) => { w.machines = new Map(w.machines).set('t-75', 'saturn') }],
    ['thread reachability', (w) => { w.unreachable = new Set(['t-100']) }],
    ['fix note', (w) => { w.fixNotes = new Map(w.fixNotes).set('pr:acme/app#5010', 'Fix ended WAITING ON james: asked') }],
    ['stale note', (w) => { w.staleNotes = new Map([[`story:acme/app#4`, 'stale for 3 days']]) }],
    ['launch environment', (w) => { w.launchEnvs = new Map([[`story:acme/app#50`, 'env-alpha']]) }],
    ['viewer', (w) => { w.viewer = { login: 'dana-dev', role: 'guest' } }, 'every row'],
    ['viewer as a new object with the same value', (w) => { w.viewer = w.viewer === undefined ? undefined : { ...w.viewer } }],
    ['lagging repo', (w) => { w.lagging = new Set(['acme/api']) }],
    ['issue graph: label colors', (w) => { w.colors = new Map(w.colors).set('acme/app', { story: 'ffffff' }) }],
    ['issue graph: body', (w) => { w.bodies = new Map(w.bodies).set('acme/app#2', 'Edited.\n') }],
    ['epic title', (w) => { w.rows = swap(w.rows, (r) => r.key === 'epic:acme/app#9000', (r) => ({ ...r, title: 'Epic renamed' })) }],
    ["the clock's minute", (w) => { w.now += 60_000 }],
    ['derived row', (w) => { w.rows = swap(w.rows, (r) => r.key === 'story:acme/app#6', (r) => ({ ...r, presentation: { ...r.presentation, label: 'Blocked' } })) }],
    ['a row added and a row hidden', (w) => { w.rows = [...swap(w.rows, (r) => r.key === 'story:acme/app#8', (r) => ({ ...r, hidden: true })), row('story:acme/app#1600', 'story', 'acme/app')] }],
  ]

  for (const [name, change, reach] of steps) {
    it(`matches a build with no reuse after a change to: ${name}`, () => {
      const w = world()
      const reuse = createPageRowReuse(sealed)
      const before = buildPageRows({ ...inputOf(w), reuse })
      change(w)
      const after = buildPageRows({ ...inputOf(w), reuse })
      expect(after).toEqual(buildPageRows(inputOf(w)))
      if (reach === 'every row') expect(reuse.built).toBe(after.length)
      else expect(reuse.built).toBeLessThanOrEqual(before.length / 2)
    })
  }

  it('builds every row again with `only`, and leaves the held rows as they were', () => {
    const w = world()
    const reuse = createPageRowReuse(sealed)
    buildPageRows({ ...inputOf(w), reuse })
    const held = reuse.held
    const one = buildPageRows({ ...inputOf(w), reuse, only: 'story:acme/app#2' })
    expect(one).toHaveLength(1)
    expect(reuse.held).toBe(held)
  })
})

// docketship#3273: the hub rebuilds its issue graph from the store, so an unchanged issue body comes back as a new string with the same text. A row whose inputs equal the held ones is reused, and
// the held entry kept its first inputs, so every reused row kept the body string of the first graph alive beside the body string of the current one (the live snapshot held two graphs, 10.7 and 8.4 MB).
setFlagsFromString('--expose-gc')
const collect = async (): Promise<void> => {
  const gc = runInNewContext('gc') as () => void
  for (let i = 0; i < 3; i += 1) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('buildPageRows holds one copy of an unchanged body (#3273)', () => {
  it('retains about one generation of 1,000 bodies of 20 KB after a second build reads the same text as new strings', async () => {
    const w = world()
    const reuse = createPageRowReuse(sealed)
    const texts = new Map<string, string>()
    for (const i of w.issues) if (i.key.startsWith('story:')) texts.set(`${i.repo}#${i.number}`, `About ${i.number}.\n\n## Done when\n- [ ] ${randomBytes(10_000).toString('hex')}\n`)
    const stories = [...texts.keys()].slice(0, 1000)
    const fresh = (): Map<string, string> => new Map(stories.map((k) => [k, Buffer.from(texts.get(k) as string).toString()]))
    await collect()
    const before = process.memoryUsage().heapUsed
    w.bodies = fresh()
    buildPageRows({ ...inputOf(w), reuse })
    w.bodies = fresh()
    const second = buildPageRows({ ...inputOf(w), reuse })
    expect(reuse.built).toBe(0)
    await collect()
    const retained = process.memoryUsage().heapUsed - before
    expect(second.length).toBeGreaterThan(1900)
    // One generation of the bodies is 1,000 x 20 KB = 20 MB; the first generation's copy adds 20 MB more while the held entries keep it.
    expect(retained).toBeLessThan(26_000_000)
  })
})
