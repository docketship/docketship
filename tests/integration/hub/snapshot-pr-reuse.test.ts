// docketship#3404: a write to one issue gave its repo a new graph object, and the PR snapshot cache keyed on every repo's graph, so the write rebuilt the work graph and the PR and env
// snapshots of all repos (11.2 ms of a 14.5 ms issue write in #3379's bench). A repo's PR and env snapshots now follow that repo's PR work and the graph reads a PR snapshot has.
// A real in-memory SQLite store and a memory state store; no test spawns `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createHubGithub } from '../../../packages/hub/src/index.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'

const REPOS = ['Acme/App', 'Acme/Lib', 'Acme/Web', 'Acme/Ops']
const [A, B, C, D] = REPOS as [string, string, string, string]
const AT = new Date('2026-11-13T05:00:00Z')

const issue = (repo: string, number: number, change: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${repo}/issues/${number}`,
  updatedAt: '2026-11-12T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }],
  comments: [],
  ...change,
})

const pr = (number: number, closes: number): MirrorPr => ({
  number,
  title: `PR ${number}`,
  state: 'open',
  draft: false,
  headSha: `sha${number}`,
  headRef: `story/${number}`,
  baseRef: 'develop',
  updatedAt: '2026-11-12T09:00:00Z',
  labels: [],
  checks: 'pending',
  body: `Closes #${closes}`,
})

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

interface Rig {
  state: StateStore
  hubStore: HubStore
}

async function rig(): Promise<Rig> {
  const state = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  cleanups.push(() => hubStore.close())
  for (const repo of REPOS) hubStore.mirror.putMeta(repo, { repo, defaultBranch: 'develop', etag: null, ext: { branches: [{ name: 'develop', sha: `head-${repo}`, checks: 'success' }] } })
  for (const repo of REPOS) {
    hubStore.upsert('issues', [1, 2, 3].map((number) => ({ repo: repo.toLowerCase(), number, data: issue(repo, number) })))
    hubStore.upsert('prs', [{ repo: repo.toLowerCase(), number: 40, data: pr(40, 1) }])
  }
  return { state, hubStore }
}

const hubOver = (r: Rig) => createHubGithub({ store: r.state, repos: REPOS, hubStore: r.hubStore, })

type Snapshot = Awaited<ReturnType<typeof readGithubSnapshot>>
const prsOf = (snapshot: Snapshot, repo: string) => snapshot.github.prs.filter((p) => p.repo === repo)
const envsOf = (snapshot: Snapshot, repo: string) => snapshot.github.envs.filter((e) => e.repo === repo)

describe('a repo\'s PR and env snapshots follow its PR work and the graph reads a PR has (#3404)', () => {
  it('keeps the PR and env snapshots of all four repos as the same objects after a write to one issue, and deep-equals a fresh hub', async () => {
    const r = await rig()
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)
    expect(before.github.prs).toHaveLength(4)
    expect(before.github.envs).toHaveLength(4)

    r.hubStore.upsert('issues', [{ repo: A.toLowerCase(), number: 2, data: issue(A, 2, { title: 'Story 2, renamed' }) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(after.graphs.find((g) => g.repo === A)?.graph).not.toBe(before.graphs.find((g) => g.repo === A)?.graph)
    for (const repo of REPOS) {
      expect(prsOf(after, repo)).toHaveLength(1)
      expect(prsOf(after, repo)[0]).toBe(prsOf(before, repo)[0])
      expect(envsOf(after, repo)[0]).toBe(envsOf(before, repo)[0])
    }

    const fresh = await readGithubSnapshot(hubOver(r), {}, AT)
    expect(after.github.prs).toEqual(fresh.github.prs)
    expect(after.github.envs).toEqual(fresh.github.envs)
    expect(after.github).toEqual(fresh.github)
  })

  it('rebuilds the written repo\'s PR snapshot when the write changes what its PR closes, and keeps the other three', async () => {
    const r = await rig()
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)
    expect(prsOf(before, A)[0]?.closes).toEqual(['story:Acme/App#1'])

    r.hubStore.upsert('issues', [{ repo: A.toLowerCase(), number: 1, data: issue(A, 1, { labels: [{ name: 'epic' }] }) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(prsOf(after, A)[0]?.closes).toEqual(['epic:Acme/App#1'])
    for (const repo of [B, C, D]) expect(prsOf(after, repo)[0]).toBe(prsOf(before, repo)[0])

    expect(after.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })

  it('rebuilds the written repo\'s PR snapshot when the write moves the branch ladder id a PR names its story by, and keeps the other three', async () => {
    const r = await rig()
    r.hubStore.upsert('issues', [{ repo: A.toLowerCase(), number: 2, data: issue(A, 2, { title: 'E9-2: story two' }) }])
    r.hubStore.upsert('prs', [{ repo: A.toLowerCase(), number: 60, data: { ...pr(60, 2), headRef: 'story/E9-2-two', body: '' } }])
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)
    expect(prsOf(before, A).find((p) => p.number === 60)?.closes).toEqual(['story:Acme/App#2'])

    r.hubStore.upsert('issues', [{ repo: A.toLowerCase(), number: 2, data: issue(A, 2, { title: 'Story two' }) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(prsOf(after, A).find((p) => p.number === 60)?.closes).toEqual([])
    for (const repo of [B, C, D]) expect(prsOf(after, repo)[0]).toBe(prsOf(before, repo)[0])

    expect(after.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })

  it('keeps the other repos\' PR snapshots as the same objects after a write to one repo\'s PR, and rebuilds that repo\'s', async () => {
    const r = await rig()
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)

    r.hubStore.upsert('prs', [{ repo: B.toLowerCase(), number: 41, data: pr(41, 2) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(prsOf(after, B).map((p) => p.number)).toEqual([40, 41])
    for (const repo of [A, C, D]) {
      expect(prsOf(after, repo)[0]).toBe(prsOf(before, repo)[0])
      expect(envsOf(after, repo)[0]).toBe(envsOf(before, repo)[0])
    }

    expect(after.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })
})
