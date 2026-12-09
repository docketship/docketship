// #2763: a hub that restarts over a stored SQLite file serves `GET /api/rows` from the stored rows before its startup derive finishes. A real hub over a file-backed store restarts
// after an issue closed while it was down; the first read shows the stored row, and a later read shows the row after the startup derive. No test spawns `gh` or T3.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'

const issue = (number: number, state: 'open' | 'closed' = 'open'): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state,
  stateReason: state === 'closed' ? 'completed' : null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
})

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Listed { key: string; presentation: { section: string } }
const rowsOf = async (url: string): Promise<Listed[]> => {
  const res = await fetch(`${url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: Listed[] }).data
}

const sectionsOf = (rows: Listed[]): Record<string, string> => Object.fromEntries(rows.map((row) => [row.key, row.presentation.section]))

describe('a hub restarted over a stored SQLite file', () => {
  it('serves the stored rows on its first read, and the derived rows once the startup derive has run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-restart-2763-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'hub.sqlite')
    const raw = createMemoryStateStore()
    const mirrorOver = (store: ReturnType<typeof openHubStore>) => createHubMirrorStore(store, () => undefined)
    const boot = async () => startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore: openHubStore({ path }), incrementalDerive: true })

    // First life: two open stories, derived and stored.
    const seedStore = openHubStore({ path })
    const seed = mirrorOver(seedStore)
    await seed.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
    await seed.savePrs(REPO, [], [], [])
    await seed.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    seedStore.close()
    const first = await boot()
    const before = await rowsOf(first.url)
    expect(before.map((row) => row.key)).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
    await first.stop()

    // While the hub is down, story 8 closes. Only the mirror knows; the stored rows still hold it open.
    const downStore = openHubStore({ path })
    await mirrorOver(downStore).saveIssues(REPO, [issue(7), issue(8, 'closed')], [8], [])
    downStore.close()

    const second = await boot()
    cleanups.push(() => second.stop())
    // The first read is the stored rows: story 8 still sits in `tidy`, as the startup derive has not rewritten it.
    expect(sectionsOf(await rowsOf(second.url))).toEqual({ 'story:Acme/App#7': 'tidy', 'story:Acme/App#8': 'tidy' })

    // The startup derive still runs after that read: story 8 leaves the listing.
    const deadline = Date.now() + 10_000
    let after = sectionsOf(await rowsOf(second.url))
    while (Date.now() < deadline && after['story:Acme/App#8'] !== 'done') {
      await new Promise((resolve) => setTimeout(resolve, 25))
      after = sectionsOf(await rowsOf(second.url))
    }
    expect(after).toEqual({ 'story:Acme/App#7': 'tidy', 'story:Acme/App#8': 'done' })
  })
})
