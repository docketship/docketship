// docketship#105 (HUBLOAD): the hub's rows compute took 10.2 s of a 300 s profile, and the live feed recomputes about once a second while threads run. A thread change builds one page row
// (tests/integration/hub/rows-page-reuse.test.ts); this file covers the other feed, the GitHub mirror. A write to one issue in the hub store calls `buildPageRows`' per-row build for that
// row only, and the page rows equal what a fresh hub computes over the same store. A real in-memory SQLite store, as the live hub reads; no test spawns `gh`.
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { PageRow } from '../../../src/core/page-rows-types.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const REPO = 'acme/app'
const NOW = new Date('2026-11-05T12:00:00Z')

const issue = (number: number, title = `Story ${number}`): MirrorIssue => ({
  number, title, state: 'open', stateReason: null, body: `A paragraph about story ${number}.\n\n## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-04T08:00:00Z', createdAt: '2026-11-01T08:00:00Z', labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }], comments: [],
})

interface RowsService {
  find(params: { query: Record<string, unknown> }): Promise<{ data: PageRow[] }>
  lastBuild(): { built: number; rows: number }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const world = async () => {
  const state = createMemoryStateStore()
  await createStateStoreMirrorStore({ store: state }).saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const hubStore = openHubStore({ path: ':memory:' })
  cleanups.push(() => hubStore.close())
  const write = (...issues: MirrorIssue[]): void => { hubStore.upsert('issues', issues.map((data) => ({ repo: REPO, number: data.number, data }))) }
  write(...Array.from({ length: 200 }, (_, i) => issue(i + 1)))
  // A commit to the hub store moves the snapshot's version; the rows stamp reads it through the delivery and change-log counters a live hub's writers move, which this test moves by hand.
  let moved = 0
  /** A hub app over this world's stores; a second call builds a fresh hub over the same state. */
  const app = (): RowsService => {
    const github = createHubGithub({ store: state, repos: [REPO], hubStore })
    const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
    return createHubApp({ token: 'test-token', version: '1', github, link, rows: { now: () => NOW, ledgerVersion: () => moved, projects: () => [{ dir: '/work/app', repo: REPO }] } }).service('api/rows') as unknown as RowsService
  }
  return { app, write: (...issues: MirrorIssue[]): void => { write(...issues); moved += 1 } }
}

const all = async (service: RowsService): Promise<PageRow[]> => (await service.find({ query: { $limit: 5000 } })).data

describe('a feed change to one issue builds one page row (#105)', () => {
  it('builds 1 row after one story is retitled, and serves what a fresh hub serves', async () => {
    const w = await world()
    const service = w.app()
    const first = await all(service)
    expect(first.length).toBe(200)
    expect(service.lastBuild()).toEqual({ built: 200, rows: 200 })

    w.write(issue(17, 'Story 17, retitled'))
    // The service clears its running compute a tick after the read that started it resolves; a read before that serves the held rows.
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    const second = await all(service)
    expect(second.find((r) => r.key === `story:${REPO}#17`)?.title).toBe('Story 17, retitled')
    expect(service.lastBuild().built).toBe(1)
    expect(second).toEqual(await all(w.app()))
  })
})
