// #2584 phase P2, docketship#5579: the hub's mirror writes every issue and PR to the SQLite hub store and to no other store, and every read of them (the mirror's loads and the snapshot) comes from
// SQLite. No test spawns `gh`: the picker reads are fakes, and the store is a real in-memory SQLite database.
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createHubGithub, type HubGithubOptions } from '../../../packages/hub/src/github.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.ts'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.ts'
import type { OpenPr, RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const REPO = 'acme/app'

const graphIssue = (number: number, extra: Partial<GraphIssue> = {}): GraphIssue => ({
  number,
  title: `issue ${number}`,
  state: 'OPEN',
  stateReason: null,
  body: `body ${number}`,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-04T12:00:00Z',
  createdAt: '2026-11-01T00:00:00Z',
  labels: ['story'],
  labelColors: {},
  parent: null,
  blockedBy: { total: 0, nodes: [] },
  comments: [],
  prs: [],
  ...extra,
})

const openPr = (number: number, closingIssues: number[]): OpenPr => ({
  number,
  title: `pr ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  isDraft: false,
  mergeable: 'MERGEABLE',
  baseRef: 'develop',
  headRef: `story/${number}`,
  headSha: `sha${number}`,
  labels: [],
  closingIssues,
  checks: 'success',
  createdAt: '2026-11-04T10:00:00Z',
  body: '',
  reviewDecision: null,
  files: [],
  filesTruncated: false,
})

const ISSUES = [
  graphIssue(7),
  graphIssue(8, { parent: { number: 7, state: 'OPEN', labels: [] } }),
  graphIssue(9, { blockedBy: { total: 1, nodes: [{ number: 3, state: 'OPEN', repository: { nameWithOwner: 'acme/other' } }] } }),
]
const PRS = [openPr(20, [7]), openPr(21, [])]

const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_token', cachedTokenFor: () => null, scopedTokenFor: async () => null }

/** A hub GitHub whose backfill reads come from `issues` and `prs`; `clock.at` moves the per-repo read cooldown. */
const hubWith = (hubStore: HubStore | undefined, extra: Partial<HubGithubOptions> = {}, issues: GraphIssue[] = ISSUES, prs: OpenPr[] = PRS) => {
  const clock = { at: 1_000_000 }
  const store = createMemoryStateStore()
  const github = createHubGithub({
    store,
    gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
    broker,
    repos: [REPO],
    now: () => clock.at,
    cooldownMs: 60_000,
    ...(hubStore === undefined ? {} : { hubStore }),
    ...extra,
    readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues }, cost: { total: 1, requests: 1, remaining: 4999 } }),
    readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs, branches: [] }, pullsEtag: null, checkEtags: {} }),
  })
  return { github, clock, store }
}

describe('the mirror writes to the hub store', () => {
  it('shows each saved issue and PR in SQLite with its closes, parent and blocked-by edges', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const { github } = hubWith(hubStore)
    await github.refreshRepo(REPO, { whole: true })
    expect(hubStore.listRepo('issues', REPO).map((row) => row.number)).toEqual([7, 8, 9])
    expect(hubStore.listRepo('prs', REPO).map((row) => row.number)).toEqual([20, 21])
    expect(hubStore.dependents([`${REPO}#20`], ['closes'])).toEqual([`${REPO}#7`])
    expect(hubStore.dependents([`${REPO}#8`], ['parent'])).toEqual([`${REPO}#7`])
    expect(hubStore.dependents([`${REPO}#9`], ['blocked-by'])).toEqual(['acme/other#3'])
    expect(hubStore.dependents([`${REPO}#21`], ['closes', 'parent', 'blocked-by'])).toEqual([])
    hubStore.close()
  })

  it('takes no new seq when the same data is saved again', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const { github, clock } = hubWith(hubStore)
    await github.refreshRepo(REPO, { whole: true })
    const seqs = (): number[] => [...hubStore.changedSince('issues', 0, 100).items, ...hubStore.changedSince('prs', 0, 100).items].map((item) => item.seq)
    const first = seqs()
    const commits: number[] = []
    hubStore.onCommit((commit) => commits.push(commit.maxSeq))
    clock.at += 120_000
    expect((await github.refreshRepo(REPO, { whole: true })).issues).toBe(true)
    expect(seqs()).toEqual(first)
    expect(commits).toEqual([])
    hubStore.close()
  })

  it('removes an issue from SQLite when the mirror drops it, with the edges it named', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const issues = [...ISSUES]
    const { github, clock } = hubWith(hubStore, {}, issues)
    await github.refreshRepo(REPO, { whole: true })
    issues.splice(1, 1)
    clock.at += 120_000
    await github.refreshRepo(REPO, { whole: true })
    expect(hubStore.listRepo('issues', REPO).map((row) => row.number)).toEqual([7, 9])
    expect(hubStore.dependents([`${REPO}#8`], ['parent'])).toEqual([])
    hubStore.close()
  })

  it('leaves the single-issue read-back appending its change entry when nothing changed', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const issue = ISSUES[0] as GraphIssue
    const { github } = hubWith(hubStore, {
      readIssue: async () => ({ kind: 'issue', issue }),
    })
    await github.refreshRepo(REPO, { whole: true })
    const before = (await github.mirror.readAfter(null)).length
    await github.readBack(REPO, [{ kind: 'issue', number: 7 }])
    expect((await github.mirror.readAfter(null)).length).toBe(before + 1)
    hubStore.close()
  })

  it('writes no issue, PR or repo meta record to the state store (the meta is in SQLite, docketship#5591)', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const { github, store } = hubWith(hubStore)
    await github.refreshRepo(REPO, { whole: true })
    expect(Object.keys(await store.getAllRecords(`gh:${REPO}:issues`))).toEqual([])
    expect(Object.keys(await store.getAllRecords(`gh:${REPO}:prs`))).toEqual([])
    expect(await store.get(`gh:${REPO}:mirror-meta`)).toBeUndefined()
    expect((await github.mirror.meta(REPO))?.defaultBranch).toBe('develop')
    expect((await github.mirror.issues(REPO)).map((issue) => issue.number)).toEqual([7, 8, 9])
    hubStore.close()
  })

  it('leaves the state store with no copy of an issue when SQLite throws', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    hubStore.close()
    const { github, store } = hubWith(hubStore, { log: () => undefined })
    await github.refreshRepo(REPO, { whole: true }).catch(() => undefined)
    expect(Object.keys(await store.getAllRecords(`gh:${REPO}:issues`))).toEqual([])
    expect(Object.keys(await store.getAllRecords(`gh:${REPO}:prs`))).toEqual([])
  })
})

describe('the snapshot read from SQLite', () => {
  it('returns the same snapshot from a second hub that shares the SQLite store and holds nothing in its state store', async () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const first = hubWith(hubStore)
    await first.github.refreshRepo(REPO, { whole: true })
    const second = hubWith(hubStore)
    const at = new Date('2026-11-08T00:00:00Z')
    const fromFirst = await readGithubSnapshot(first.github, {}, at)
    const fromSecond = await readGithubSnapshot(second.github, {}, at)
    expect(fromSecond.github.issues.length).toBeGreaterThan(0)
    expect(fromSecond).toEqual(fromFirst)
    hubStore.close()
  })
})
