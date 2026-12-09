// docketship#3379: after #3327 a store-backed snapshot read still listed and decoded every issue of the repo a write moved, and rebuilt every issue fact of it
// (64.3 ms for one issue write in a 1,400-issue repo). A write to one issue now decodes that issue alone and rebuilds the facts of that issue and of each issue whose facts read it.
// A real in-memory SQLite store and a memory state store; no test spawns `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorComment, MirrorIssue } from '../../../src/github-mirror/types.ts'
import type { IssueFacts } from '../../../src/core/model.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createHubGithub } from '../../../packages/hub/src/index.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'

const A = 'Acme/App'
const STORE_A = A.toLowerCase()
const AT = new Date('2026-11-13T05:00:00Z')

const issue = (number: number, change: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n\n## Related\n- none found\n`,
  url: `https://github.com/${A}/issues/${number}`,
  updatedAt: '2026-11-12T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }],
  comments: [],
  ...change,
})

const blockedMarker = (ref: string): MirrorComment => ({
  id: 900,
  author: 'docketship[bot]',
  createdAt: '2026-11-09T07:00:00Z',
  body: `<!-- docketship:status ${JSON.stringify({ status: 'blocked', reason: `WAITING ON ${ref} (thread t1)`, refs: [ref], confirmedAt: '2026-11-09T00:00:00Z' })} -->\nStory status.`,
})

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

interface Rig {
  state: StateStore
  hubStore: HubStore
  /** Every list and single-item read the snapshot made of the store. */
  reads: Array<[string, string, string, number?]>
}

async function rig(issues: MirrorIssue[]): Promise<Rig> {
  const state = createMemoryStateStore()
  await createStateStoreMirrorStore({ store: state }).saveMeta(A, { repo: A, defaultBranch: 'develop', etag: null })
  const hubStore = openHubStore({ path: ':memory:' })
  cleanups.push(() => hubStore.close())
  hubStore.upsert('issues', issues.map((data) => ({ repo: STORE_A, number: data.number, data })))
  const reads: Rig['reads'] = []
  const list = hubStore.listRepo.bind(hubStore)
  hubStore.listRepo = (kind, repo) => {
    reads.push(['listRepo', kind, repo])
    return list(kind, repo)
  }
  const item = hubStore.repoItem.bind(hubStore)
  hubStore.repoItem = (kind, repo, number) => {
    reads.push(['repoItem', kind, repo, number])
    return item(kind, repo, number)
  }
  return { state, hubStore, reads }
}

const hubOver = (r: Rig) => createHubGithub({ store: r.state, repos: [A], hubStore: r.hubStore, })
const write = (r: Rig, data: MirrorIssue): void => { r.hubStore.upsert('issues', [{ repo: STORE_A, number: data.number, data }]) }
const fresh = async (r: Rig) => (await readGithubSnapshot(hubOver(r), {}, AT)).github
const factOf = (snapshot: { github: { issues: IssueFacts[] } }, number: number): IssueFacts => {
  const found = snapshot.github.issues.find((f) => f.number === number)
  if (found === undefined) throw new Error(`no facts for #${number}`)
  return found
}
/** The numbers whose facts are a new object since `before`. */
const rebuilt = (before: { github: { issues: IssueFacts[] } }, after: { github: { issues: IssueFacts[] } }): number[] => {
  const held = new Map(before.github.issues.map((f) => [f.number, f]))
  return after.github.issues.filter((f) => held.get(f.number) !== f).map((f) => f.number)
}

describe('a write to one issue decodes that issue alone and rebuilds only the facts that read it (#3379)', () => {
  it('decodes the one written issue of a 1,400-issue repo, and keeps every other issue fact as the same object', async () => {
    const r = await rig(Array.from({ length: 1400 }, (_, i) => issue(i + 1)))
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)
    expect(before.github.issues).toHaveLength(1400)

    r.reads.length = 0
    write(r, issue(700, { title: 'Story 700, renamed' }))
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(r.reads).toEqual([['repoItem', 'issues', STORE_A, 700]])
    expect(rebuilt(before, after)).toEqual([700])
    expect(factOf(after, 700).title).toBe('Story 700, renamed')

    expect(after.github).toEqual(await fresh(r))
  })

  it('decodes a removed issue as gone and an added one as new, and lists the table again for neither', async () => {
    const r = await rig(Array.from({ length: 20 }, (_, i) => issue(i + 1)))
    const hub = hubOver(r)
    const before = await readGithubSnapshot(hub, {}, AT)

    r.reads.length = 0
    r.hubStore.remove('issues', [{ repo: STORE_A, number: 7 }])
    write(r, issue(21))
    const after = await readGithubSnapshot(hub, {}, AT)
    expect(r.reads).toEqual([['repoItem', 'issues', STORE_A, 7], ['repoItem', 'issues', STORE_A, 21]])
    expect(after.github.issues.map((f) => f.number)).toEqual([...Array.from({ length: 20 }, (_, i) => i + 1).filter((n) => n !== 7), 21])
    expect(rebuilt(before, after)).toEqual([21])

    expect(after.github).toEqual(await fresh(r))
  })

  describe('an issue write that moves another issue\'s facts rebuilds that issue too', () => {
    // #1 an epic of #2 and #3; #4 waits on #5 by its blocked marker; #6 a parent with no epic label, over story #7 and its task #8; #9 blocked by #10; #11 reads nothing.
    const graph = (): MirrorIssue[] => [
      issue(1, {
        title: 'EPIC: Group',
        labels: [{ name: 'epic' }],
        body: '## Stories\n- #2\n- #3\n',
        subIssues: [2, 3].map((number) => ({ number, title: `Story ${number}`, state: 'open' as const, body: `## Done when\n- [ ] it works (${number})\n\n## Related\n- none found\n`, labels: ['story'] })),
      }),
      issue(2, { parent: { number: 1, state: 'open', labels: ['epic'] } }),
      issue(3, { parent: { number: 1, state: 'open', labels: ['epic'] } }),
      issue(4, { comments: [blockedMarker('Acme/App#5')] }),
      issue(5),
      issue(6, { labels: [] }),
      issue(7, { parent: { number: 6, state: 'open', labels: [] } }),
      issue(8, { parent: { number: 7, state: 'open', labels: ['story'] } }),
      issue(9, { blockedBy: [{ number: 10, state: 'open' }] }),
      issue(10),
      issue(11),
    ]

    it('an epic\'s child closing rebuilds the epic', async () => {
      const r = await rig(graph())
      const hub = hubOver(r)
      const before = await readGithubSnapshot(hub, {}, AT)

      write(r, issue(2, { state: 'closed', parent: { number: 1, state: 'open', labels: ['epic'] } }))
      const after = await readGithubSnapshot(hub, {}, AT)
      expect(rebuilt(before, after)).toEqual(expect.arrayContaining([1, 2]))
      expect(factOf(after, 11)).toBe(factOf(before, 11))
      expect(factOf(after, 1).children).toEqual([{ ref: 'acme/app#2', state: 'closed' }, { ref: 'acme/app#3', state: 'open' }])
      expect(after.github).toEqual(await fresh(r))
    })

    it('a child moving to another parent rebuilds both parents', async () => {
      const r = await rig(graph())
      const hub = hubOver(r)
      const before = await readGithubSnapshot(hub, {}, AT)

      write(r, issue(3, { parent: { number: 6, state: 'open', labels: [] } }))
      const after = await readGithubSnapshot(hub, {}, AT)
      expect(rebuilt(before, after)).toEqual(expect.arrayContaining([3, 6]))
      expect(factOf(after, 11)).toBe(factOf(before, 11))
      expect(factOf(after, 6).children.map((c) => c.ref)).toEqual(['acme/app#3', 'acme/app#7'])
      expect(after.github).toEqual(await fresh(r))
    })

    it('a blocker closing, then leaving the store, rebuilds the story whose marker names it', async () => {
      const r = await rig(graph())
      const hub = hubOver(r)
      const before = await readGithubSnapshot(hub, {}, AT)
      expect(factOf(before, 4).markerRefs).toEqual([{ ref: 'acme/app#5', state: 'open' }])

      write(r, issue(5, { state: 'closed' }))
      const closed = await readGithubSnapshot(hub, {}, AT)
      expect(factOf(closed, 4).markerRefs).toEqual([{ ref: 'acme/app#5', state: 'closed' }])
      expect(closed.github).toEqual(await fresh(r))

      r.hubStore.remove('issues', [{ repo: STORE_A, number: 5 }])
      const gone = await readGithubSnapshot(hub, {}, AT)
      expect(factOf(gone, 4).markerRefs).toEqual([{ ref: 'acme/app#5', state: 'unread' }])
      expect(gone.github).toEqual(await fresh(r))
    })

    it('a parent taking the epic label rebuilds its story and the story\'s task', async () => {
      const r = await rig(graph())
      const hub = hubOver(r)
      const before = await readGithubSnapshot(hub, {}, AT)
      expect(factOf(before, 7).epic).toBeNull()

      write(r, issue(6, { labels: [{ name: 'epic' }] }))
      const after = await readGithubSnapshot(hub, {}, AT)
      expect(rebuilt(before, after)).toEqual(expect.arrayContaining([6, 7, 8]))
      expect(factOf(after, 11)).toBe(factOf(before, 11))
      expect(factOf(after, 7).epic).toBe('epic:Acme/App#6')
      expect(factOf(after, 8).epic).toBe('epic:Acme/App#6')
      expect(after.github).toEqual(await fresh(r))
    })

    it('a blocker naming its dependent closes a cycle and rebuilds both ends', async () => {
      const r = await rig(graph())
      const hub = hubOver(r)
      const before = await readGithubSnapshot(hub, {}, AT)
      expect(factOf(before, 9).dataFindings.map((f) => f.code)).not.toContain('cycle')

      write(r, issue(10, { blockedBy: [{ number: 9, state: 'open' }] }))
      const after = await readGithubSnapshot(hub, {}, AT)
      expect(factOf(after, 9).dataFindings.map((f) => f.code)).toContain('cycle')
      expect(factOf(after, 10).dataFindings.map((f) => f.code)).toContain('cycle')
      expect(factOf(after, 11)).toBe(factOf(before, 11))
      expect(after.github).toEqual(await fresh(r))
    })
  })
})
