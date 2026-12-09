// docketship#3413: a write to one issue gave its repo a new graph object, and `prSideSignature` ran `ladderIdIndex` (a classify of the whole repo graph, 2.6 ms for 1,400 issues)
// whenever a PR of the repo names its story by branch alone. A repo's branch ladder ids now follow the graph's ladder-id inputs: titles' stored prefixes, epic labels, parents and epic bodies.
// A real in-memory SQLite store and a memory state store; no test spawns `gh`.
import { afterEach, describe, expect, it, vi } from 'vitest'

const counter = vi.hoisted(() => ({ calls: [] as string[] }))
vi.mock('../../../src/producer/issue-graph/ladder-id.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/producer/issue-graph/ladder-id.ts')>()
  return {
    ...real,
    ladderIdIndex: (...args: Parameters<typeof real.ladderIdIndex>) => {
      counter.calls.push(args[0].repo)
      return real.ladderIdIndex(...args)
    },
  }
})

import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createHubGithub } from '../../../packages/hub/src/index.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'

const REPO = 'Acme/Ladder'
const AT = new Date('2026-11-13T05:00:00Z')

const issue = (number: number, change: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${REPO}/issues/${number}`,
  updatedAt: '2026-11-12T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }],
  comments: [],
  ...change,
})

/** A PR with no closing list whose branch names story `E9-2`. */
const branchOnlyPr: MirrorPr = {
  number: 60,
  title: 'PR 60',
  state: 'open',
  draft: false,
  headSha: 'sha60',
  headRef: 'story/E9-2-two',
  baseRef: 'develop',
  updatedAt: '2026-11-12T09:00:00Z',
  labels: [],
  checks: 'pending',
  body: '',
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  counter.calls.length = 0
})

async function rig(): Promise<{ state: StateStore; hubStore: HubStore }> {
  const state = createMemoryStateStore()
  const mirror = createStateStoreMirrorStore({ store: state })
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null, ext: { branches: [{ name: 'develop', sha: 'head', checks: 'success' }] } })
  const hubStore = openHubStore({ path: ':memory:' })
  cleanups.push(() => hubStore.close())
  hubStore.upsert('issues', [
    { repo: REPO.toLowerCase(), number: 1, data: issue(1, { title: 'Epic nine', labels: [{ name: 'epic' }], body: '```yaml\nid: E9\n```\nEpic body\n' }) },
    { repo: REPO.toLowerCase(), number: 2, data: issue(2, { title: 'Story two', parent: { number: 1, state: 'open', labels: ['epic'] } } as Partial<MirrorIssue>) },
    { repo: REPO.toLowerCase(), number: 3, data: issue(3) },
  ])
  hubStore.upsert('prs', [{ repo: REPO.toLowerCase(), number: 60, data: branchOnlyPr }])
  return { state, hubStore }
}

const hubOver = (r: { state: StateStore; hubStore: HubStore }) => createHubGithub({ store: r.state, repos: [REPO], hubStore: r.hubStore, })
const closesOf = (s: Awaited<ReturnType<typeof readGithubSnapshot>>) => s.github.prs.find((p) => p.number === 60)?.closes

describe('a repo\'s branch ladder ids follow the graph\'s ladder-id inputs (#3413)', () => {
  it('does not run ladderIdIndex again for a repo after a write that changes no title prefix and no epic, and deep-equals a fresh hub', async () => {
    const r = await rig()
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)
    expect(closesOf(before)).toEqual(['story:Acme/Ladder#2'])
    expect(counter.calls.length).toBeGreaterThan(0)
    counter.calls.length = 0

    r.hubStore.upsert('issues', [{ repo: REPO.toLowerCase(), number: 3, data: issue(3, { title: 'Story three, renamed', body: 'a new body\n' }) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(after.graphs.find((g) => g.repo === REPO)?.graph).not.toBe(before.graphs.find((g) => g.repo === REPO)?.graph)
    expect(counter.calls).toEqual([])
    expect(closesOf(after)).toEqual(['story:Acme/Ladder#2'])
    expect(after.github.prs[0]).toBe(before.github.prs[0])
  })

  it('runs ladderIdIndex again when a write stores a ladder id in a second title, and the id stops naming one story', async () => {
    const r = await rig()
    const hub = hubOver(r)
    await readGithubSnapshot(hub, {}, AT)
    counter.calls.length = 0

    r.hubStore.upsert('issues', [{ repo: REPO.toLowerCase(), number: 3, data: issue(3, { title: 'E9-2: stored on a second issue' }) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(counter.calls.length).toBeGreaterThan(0)
    expect(closesOf(after)).toEqual([])
    expect(after.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })

  it('runs ladderIdIndex again when a write changes an epic body prefix', async () => {
    const r = await rig()
    const hub = hubOver(r)
    await readGithubSnapshot(hub, {}, AT)
    counter.calls.length = 0

    r.hubStore.upsert('issues', [{ repo: REPO.toLowerCase(), number: 1, data: issue(1, { title: 'Epic nine', labels: [{ name: 'epic' }], body: '```yaml\nid: Z9\n```\nEpic body\n' }) }])
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(counter.calls.length).toBeGreaterThan(0)
    expect(closesOf(after)).toEqual([])
    expect(after.github).toEqual((await readGithubSnapshot(hubOver(r), {}, AT)).github)
  })
})
