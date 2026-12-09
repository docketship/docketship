// docketship#3327: the 2026-11-13 hub-resource profile spent 1.7 s of 15 s listing and decoding every repo's issues and PRs from SQLite, and 2.9 s rebuilding every repo's issue facts, on each
// mirror change. A store-backed snapshot read now lists only the repo and table a write moved, and keeps the graph, PR work and issue facts of everything else.
// A real in-memory SQLite store and a memory state store; no test spawns `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createHubGithub } from '../../../packages/hub/src/index.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'

const A = 'Acme/App'
const B = 'Acme/Lib'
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

const pr = (number: number): MirrorPr => ({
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
})

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

interface Rig {
  state: StateStore
  hubStore: HubStore
  lists: Array<[string, string]>
}

async function rig(): Promise<Rig> {
  const state = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  cleanups.push(() => hubStore.close())
  for (const repo of [A, B]) hubStore.mirror.putMeta(repo, { repo, defaultBranch: 'develop', etag: null })
  hubStore.upsert('issues', [1, 2, 3].map((number) => ({ repo: A.toLowerCase(), number, data: issue(A, number) })))
  hubStore.upsert('issues', [1, 2].map((number) => ({ repo: B.toLowerCase(), number, data: issue(B, number) })))
  hubStore.upsert('prs', [{ repo: B.toLowerCase(), number: 40, data: pr(40) }])
  const lists: Array<[string, string]> = []
  const list = hubStore.listRepo.bind(hubStore)
  hubStore.listRepo = (kind, repo) => {
    lists.push([kind, repo])
    return list(kind, repo)
  }
  // docketship#3379: a write to a few issues reads each alone, recorded as `issues#N`.
  const item = hubStore.repoItem.bind(hubStore)
  hubStore.repoItem = (kind, repo, number) => {
    lists.push([`${kind}#${number}`, repo])
    return item(kind, repo, number)
  }
  return { state, hubStore, lists }
}

const hubOver = (r: Rig) => createHubGithub({ store: r.state, repos: [A, B], hubStore: r.hubStore, })

const factsOf = (snapshot: Awaited<ReturnType<typeof readGithubSnapshot>>, repo: string) => snapshot.github.issues.filter((f) => f.repo === repo)

describe('the store-backed snapshot read lists only what a write moved (#3327)', () => {
  it('reads one repo\'s written issue after a write to it, and keeps the other repo\'s issue facts as the same objects', async () => {
    const r = await rig()
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)
    expect(before.github.issues).toHaveLength(5)

    r.lists.length = 0
    r.hubStore.upsert('issues', [{ repo: A.toLowerCase(), number: 2, data: issue(A, 2, { title: 'Story 2, renamed' }) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(r.lists).toEqual([['issues#2', 'acme/app']])
    expect(factsOf(after, B)).toHaveLength(2)
    factsOf(after, B).forEach((f, index) => expect(f).toBe(factsOf(before, B)[index]))
    expect(factsOf(after, A).find((f) => f.number === 2)?.title).toBe('Story 2, renamed')
    expect(after.graphs.find((g) => g.repo === B)?.graph).toBe(before.graphs.find((g) => g.repo === B)?.graph)

    r.lists.length = 0
    expect(after.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })

  it('lists one repo\'s PRs after a write to them alone, and keeps every issue fact of both repos as the same object', async () => {
    const r = await rig()
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)

    r.lists.length = 0
    r.hubStore.upsert('prs', [{ repo: A.toLowerCase(), number: 50, data: pr(50) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(r.lists).toEqual([['prs', 'acme/app']])
    expect(after.github.issues).toHaveLength(5)
    after.github.issues.forEach((f, index) => expect(f).toBe(before.github.issues[index]))
    expect(after.github.prs.map((p) => p.key).sort()).toEqual(['pr:Acme/App#50', 'pr:Acme/Lib#40'])

    expect(after.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })

  it('reads a removed issue alone, and lists a repo again when its meta moves', async () => {
    const r = await rig()
    const hub = hubOver(r)
    await readGithubSnapshot(hub, {}, AT)

    r.lists.length = 0
    r.hubStore.remove('issues', [{ repo: B.toLowerCase(), number: 2 }])
    const removed = await readGithubSnapshot(hub, {}, AT)
    expect(r.lists).toEqual([['issues#2', 'acme/lib']])
    expect(factsOf(removed, B).map((f) => f.number)).toEqual([1])

    r.lists.length = 0
    r.hubStore.mirror.putMeta(A, { repo: A, defaultBranch: 'main', etag: 'e2' })
    r.hubStore.upsert('prs', [{ repo: B.toLowerCase(), number: 41, data: pr(41) }])
    const moved = await readGithubSnapshot(hub, {}, AT)
    expect(r.lists.sort()).toEqual([['issues', 'acme/app'], ['prs', 'acme/app'], ['prs', 'acme/lib']])
    expect(moved.graphs.find((g) => g.repo === A)?.graph.defaultBranch).toBe('main')
    expect(moved.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })
})
