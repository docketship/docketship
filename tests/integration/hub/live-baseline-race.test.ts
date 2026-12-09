// #2893: a row change made after a page's snapshot read and before the hub's first baseline read finishes must still reach the page. A real hub serves the socket and the REST snapshot;
// the viewer read holds the first read after the socket connects (the baseline read of the live feed) until the press has been written. The mirror lives in SQLite (docketship#5591), so the state store no longer sees a read there. No test spawns `gh` or T3.
import { io, type Socket } from 'socket.io-client'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const KEY = 'story:Acme/App#8'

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
const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface PageRowLike {
  key: string
  title?: string
}

describe('a change between the page snapshot and the hub baseline read (#2893)', () => {
  it('reaches the page as a patched event, or is already in the snapshot', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
    await mirror.savePrs(REPO, [], [], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })

    // The first viewer read after `armed` waits for `release`: with no socket yet, that read is the live feed's baseline read.
    let armed = false
    let held = false
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const gatedViewer = (): Promise<null> | null => {
      if (!armed || held) return null
      held = true
      return gate.then(() => null)
    }
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, viewer: gatedViewer, repos: () => [REPO], log: () => undefined, ledgerPollMs: 600_000, hubStore, incrementalDerive: true })
    cleanups.push(() => { release(); return hub.stop() })
    await settle(300)

    armed = true
    const socket: Socket = io(hub.url, { auth: { token: TOKEN }, reconnection: false, timeout: 1500, transports: ['websocket'] })
    cleanups.push(() => void socket.disconnect())
    const patched: PageRowLike[] = []
    socket.on('api/rows patched', (row: PageRowLike) => patched.push(row))
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject) })

    // The page's snapshot read, as `connectRows` does on `connect`.
    const snapshot = fetch(`${hub.url}/api/rows?%24limit=200`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(async (res) => (await res.json()) as { data: PageRowLike[] })
    // The snapshot waits for the baseline read: a row the snapshot shows is then older than the baseline, so any change after the snapshot is diffed. Before #2893 it answered at once with the pre-press rows.
    expect(await Promise.race([snapshot.then(() => 'answered'), settle(400).then(() => 'waiting')])).toBe('waiting')
    // The press: the row changes before the baseline read has finished.
    await mirror.saveIssues(REPO, [issue(7), issue(8, 'Story 8, retitled')], [8], [])
    release()

    const page = await snapshot
    const inSnapshot = page.data.find((row) => row.key === KEY)?.title === 'Story 8, retitled'
    if (!inSnapshot) await expect.poll(() => patched.some((row) => row.key === KEY && row.title === 'Story 8, retitled'), { timeout: 5000 }).toBe(true)
    expect(held).toBe(true)
  })
})
