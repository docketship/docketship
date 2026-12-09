// #2584 phase P4: `--incremental-derive` makes the hub's rows service read rows from the SQLite hub store. A real hub over a memory store and a real in-memory SQLite database serves the same
// rows with the flag on as with it off, and a mirror write reaches the served rows through the store's change cursor. No test spawns `gh` or T3.
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { tmpDir } from '../../helpers/tmp.ts'
import { sqliteFaultStore } from '../../helpers/sqlite-fault-store.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'

const issue = (number: number, title = `Story ${number}`): MirrorIssue => ({
  number,
  title,
  state: 'open',
  stateReason: null,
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

const rowsOf = async (hub: RunningHub): Promise<Array<{ key: string; title: string }>> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: Array<{ key: string; title: string }> }).data
}

async function startHub(incrementalDerive: boolean) {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const logs: string[] = []
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 20, hubStore, incrementalDerive })
  cleanups.push(() => hub.stop())
  return { hub, hubStore, mirror, logs }
}

describe('the hub with --incremental-derive', () => {
  it('serves the rows the full derive serves, from the store', async () => {
    const off = await startHub(false)
    const on = await startHub(true)
    const fromFull = await rowsOf(off.hub)
    const fromStore = await rowsOf(on.hub)
    expect(fromFull.map((row) => row.key)).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
    expect(fromStore).toEqual(fromFull)
    // The rows the page reads are the rows the driver stored.
    expect(on.hubStore.changedSince('rows', 0, 100).items.filter((item) => !item.deleted).map((item) => item.key)).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
  })

  it('shows a mirror write in the served rows through the store, deriving only the written issue', async () => {
    const on = await startHub(true)
    const before = on.hubStore.changedSince('rows', 0, 100).items.map((item) => ({ key: item.key, seq: item.seq }))
    await on.mirror.saveIssues(REPO, [issue(7), issue(8, 'Story 8, retitled')], [8], [])
    const deadline = Date.now() + 5000
    let rows = await rowsOf(on.hub)
    while (rows.find((row) => row.key === 'story:Acme/App#8')?.title !== 'Story 8, retitled' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      rows = await rowsOf(on.hub)
    }
    expect(rows.find((row) => row.key === 'story:Acme/App#8')?.title).toBe('Story 8, retitled')
    const after = on.hubStore.changedSince('rows', 0, 100).items.map((item) => ({ key: item.key, seq: item.seq }))
    // Story 7 kept its seq: its row was not rewritten.
    expect(after.find((item) => item.key === 'story:Acme/App#7')?.seq).toBe(before.find((item) => item.key === 'story:Acme/App#7')?.seq)
  })

  it('refuses to start with the flag and no store', async () => {
    await expect(startHubServer({ port: 0, token: TOKEN, version: 'test', store: createMemoryStateStore(), repos: () => [], log: () => undefined, incrementalDerive: true })).rejects.toThrow(/hub store/)
  })
})

describe('a hub restarted under another build (docketship#3137)', () => {
  /** The two stores a hub reads on start: the issues in the state store, and the hub store file the dual write fills beside it. */
  async function seedStores(dir: string, raw: ReturnType<typeof createMemoryStateStore>): Promise<void> {
    const seed = openHubStore({ path: join(dir, 'hub.sqlite') })
    const dual = createHubMirrorStore(seed, () => undefined)
    await dual.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
    await dual.savePrs(REPO, [], [], [])
    await dual.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    seed.close()
  }

  /** A hub over a hub store file that outlives it, and a state store whose close keeps its data, so the next start reads what this one wrote. */
  async function startOver(dir: string, raw: ReturnType<typeof createMemoryStateStore>, buildId: string, stored = true, extra: Partial<Parameters<typeof startHubServer>[0]> = {}) {
    const hubStore = openHubStore({ path: join(dir, 'hub.sqlite') })
    const logs: string[] = []
    const kept = { ...raw, close: async () => undefined }
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', buildId, store: kept, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 20, hubStore, incrementalDerive: true, ...extra })
    let stopped = false
    const stop = async (): Promise<void> => {
      if (stopped) return
      stopped = true
      await hub.stop()
    }
    cleanups.push(stop)
    // Over stored rows the first rows read begins the first pass (#2763), which logs its timing when it ends; over none the first derive ends before the hub listens.
    await rowsOf(hub)
    const deadline = Date.now() + 5000
    while (stored && !logs.some((line) => line.includes('the first pass over')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    return { hub, logs, stop }
  }

  it('derives every row on its first pass, and a second start under the same build does not', async () => {
    const dir = tmpDir('derive-rules-')
    const raw = createMemoryStateStore()
    await seedStores(dir, raw)

    const a = await startOver(dir, raw, 'a', false)
    await a.stop()
    const b = await startOver(dir, raw, 'b')
    await b.stop()
    const again = await startOver(dir, raw, 'b')

    const rulesLine = (logs: string[]): string[] => logs.filter((line) => line.includes('a build other than'))
    expect(rulesLine(b.logs)).toEqual(['incremental derive: the stored rows were derived by a build other than b, so the first pass derives every row'])
    expect(rulesLine(again.logs)).toEqual([])
    expect((await rowsOf(again.hub)).map((row) => row.key)).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
  })

  it('answers a rows read with the stored rows while its state store rejects every call (docketship#3269)', async () => {
    const dir = tmpDir('derive-rules-down-')
    const raw = createMemoryStateStore()
    await seedStores(dir, raw)
    const a = await startOver(dir, raw, 'a', false)
    await a.stop()
    const b = await startOver(dir, raw, 'b')
    await b.stop()

    // Build c starts over the rows build b stored, and its state store rejects every call, as a sqlite file another process holds locked does.
    const down = sqliteFaultStore(raw, 'reject')
    const c = await startOver(dir, down.store, 'c', true, { })
    expect(down.refused().length).toBeGreaterThan(0)
    expect((await rowsOf(c.hub)).map((row) => row.key)).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
    expect((await rowsOf(c.hub)).map((row) => row.key)).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
  })
})
