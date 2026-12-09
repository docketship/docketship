// docketship#5591: the hub's mirror keeps each repo's meta (default branch, marker refs, run PRs) and its change log in hub.sqlite, so the state store holds no mirror data. No test spawns `gh`:
// the picker reads are fakes, and the hub store is a real SQLite database (in memory, or a file the test reopens).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { FetchResult } from '../../../src/producer/issue-graph/fetch.ts'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.ts'
import type { MirrorChange, MirrorMeta } from '../../../src/github-mirror/types.ts'
import { LOG_FROM_START } from '../../../src/state/state-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const REPO = 'acme/app'
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_token', cachedTokenFor: () => null, scopedTokenFor: async () => null }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const META: MirrorMeta = {
  repo: REPO,
  defaultBranch: 'develop',
  etag: 'W/"abc"',
  markerRefs: { 'acme/other#3': 'open', 'acme/other#4': null },
  runPrs: { 'acme/app#20': { state: 'merged', base: 'develop' } },
}
const change = (n: number): MirrorChange => ({ repo: REPO, kind: 'issues', numbers: [n], removed: [] })

describe('the hub mirror store keeps the meta and the change log in hub.sqlite', () => {
  it('reads back a saved meta (default branch, marker refs, run PRs) after the file is reopened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-mirror-meta-'))
    dirs.push(dir)
    const path = join(dir, 'hub.sqlite')
    const first = openHubStore({ path })
    await createHubMirrorStore(first, () => undefined).saveMeta(REPO, META)
    first.close()
    const second = openHubStore({ path })
    const mirror = createHubMirrorStore(second, () => undefined)
    expect(await mirror.loadMeta(REPO)).toEqual(META)
    expect(await mirror.loadMeta('acme/never-saved')).toBeNull()
    second.close()
  })

  it('finds a meta saved under one case of the repo name when it is read under another', async () => {
    const hub = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hub, () => undefined)
    await mirror.saveMeta('Acme/App', { ...META, repo: 'Acme/App' })
    expect((await mirror.loadMeta('acme/app'))?.defaultBranch).toBe('develop')
    hub.close()
  })

  it('returns the changes after a cursor in order, and every change for a null cursor', async () => {
    const hub = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hub, () => undefined)
    const cursors = [await mirror.appendChange(change(1)), await mirror.appendChange(change(2)), await mirror.appendChange(change(3))]
    expect((await mirror.readAfter(null)).map((entry) => entry.change.numbers[0])).toEqual([1, 2, 3])
    const after = await mirror.readAfter(cursors[0] ?? null)
    expect(after.map((entry) => entry.change.numbers[0])).toEqual([2, 3])
    expect(after.map((entry) => entry.cursor)).toEqual(cursors.slice(1))
    expect(await mirror.readAfter(cursors[2] ?? null)).toEqual([])
    hub.close()
  })

  it('keeps about the newest 1000 changes', async () => {
    const hub = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hub, () => undefined)
    for (let n = 1; n <= 1005; n++) await mirror.appendChange(change(n))
    const held = await mirror.readAfter(null)
    expect(held.length).toBe(1000)
    expect(held[0]?.change.numbers[0]).toBe(6)
    expect(held.at(-1)?.change.numbers[0]).toBe(1005)
    hub.close()
  })

  it('skips a stored change that is not a mirror change and answers the rest', async () => {
    const hub = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hub, () => undefined)
    await mirror.appendChange(change(1))
    hub.mirror.appendChange({ stranger: true }, 1000)
    await mirror.appendChange(change(3))
    expect((await mirror.readAfter(null)).map((entry) => entry.change.numbers[0])).toEqual([1, 3])
    hub.close()
  })

  it('throws when SQLite is closed, so a lost write is not reported as saved', async () => {
    const hub = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hub, () => undefined)
    hub.close()
    await expect(mirror.saveMeta(REPO, META)).rejects.toThrow()
    await expect(mirror.appendChange(change(1))).rejects.toThrow()
  })
})

describe('the hub writes the meta and the change log to hub.sqlite and not to the state store', () => {
  const issue = (number: number): GraphIssue => ({
    number, title: `issue ${number}`, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-04T12:00:00Z', createdAt: '2026-11-01T00:00:00Z',
    labels: [], labelColors: {}, parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
  })
  const build = () => {
    const hubStore = openHubStore({ path: ':memory:' })
    const store = createMemoryStateStore()
    const clock = { at: 1_000_000 }
    const issues = [issue(7), issue(8)]
    const github = createHubGithub({
      store,
      hubStore,
      gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
      broker,
      repos: [REPO],
      now: () => clock.at,
      cooldownMs: 60_000,
      readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues }, cost: { total: 1, requests: 1, remaining: 4999 } }),
      readWork: async (repo) => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
    })
    return { hubStore, store, github, clock, issues }
  }

  it('leaves the state store with no meta key and no change entry after a backfill', async () => {
    const { hubStore, store, github } = build()
    await github.refreshRepo(REPO, { whole: true })
    expect(hubStore.mirror.meta(REPO)).toMatchObject({ repo: REPO, defaultBranch: 'develop' })
    expect(hubStore.mirror.changesAfter(0, 100).length).toBeGreaterThan(0)
    expect(await store.get(`gh:${REPO}:mirror-meta`)).toBeUndefined()
    expect(await store.readAfter('gh:changes', LOG_FROM_START)).toEqual([])
    expect((await github.mirror.meta(REPO))?.defaultBranch).toBe('develop')
    expect((await github.mirror.readAfter(null)).length).toBe(hubStore.mirror.changesAfter(0, 100).length)
    hubStore.close()
  })

  it('resumes the shared snapshot from its saved cursor and reads only the changes written after it', async () => {
    const { hubStore, github, clock, issues } = build()
    await github.refreshRepo(REPO, { whole: true })
    const at = new Date('2026-11-08T00:00:00Z')
    const before = await readGithubSnapshot(github, {}, at)
    const cursor = (await github.mirror.readAfter(null)).at(-1)?.cursor ?? null
    expect(await github.mirror.readAfter(cursor)).toEqual([])
    issues.push(issue(9))
    clock.at += 120_000
    await github.refreshRepo(REPO, { whole: true })
    const news = await github.mirror.readAfter(cursor)
    expect(news.map((entry) => entry.change)).toEqual([{ repo: REPO, kind: 'issues', numbers: [9], removed: [] }])
    const after = await readGithubSnapshot(github, {}, at)
    expect(after.github.issues.length).toBe(before.github.issues.length + 1)
    hubStore.close()
  })
})
