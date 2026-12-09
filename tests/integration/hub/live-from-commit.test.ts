// #2631: a connected page receives a row's event from the commit that changed it, with no one-second poll behind the socket. A real hub over a memory state store and an in-memory SQLite
// store serves the socket; a mirror write (a hub-store commit) and a ledger change (the shared prefs a refresh reads) each publish the matching `api/rows` event. No test spawns `gh` or T3.
import { io, type Socket } from 'socket.io-client'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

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
const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface RowEvent {
  event: string
  data: { key?: string; title?: string }
}

async function startHub() {
  const raw = createMemoryStateStore()
  const hubStore = openHubStore({ path: ':memory:' })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: () => undefined, ledgerPollMs: 20, hubStore, incrementalDerive: true })
  cleanups.push(() => hub.stop())
  const socket: Socket = io(hub.url, { auth: { token: TOKEN }, reconnection: false, timeout: 1500, transports: ['websocket'] })
  cleanups.push(() => void socket.disconnect())
  const events: RowEvent[] = []
  for (const name of ['created', 'patched', 'removed']) socket.on(`api/rows ${name}`, (data: RowEvent['data']) => events.push({ event: name, data }))
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject) })
  await settle(150)
  return { hub, raw, mirror, events }
}

describe('the hub pushes live events from commits (#2631)', () => {
  it('publishes the patched row when a mirror write commits, and nothing while nothing changes', async () => {
    const { mirror, events } = await startHub()
    await settle(400)
    expect(events).toEqual([])
    await mirror.saveIssues(REPO, [issue(7), issue(8, 'Story 8, retitled')], [8], [])
    await expect.poll(() => events.length, { timeout: 5000 }).toBeGreaterThan(0)
    await settle(300)
    expect(events.map((e) => [e.event, e.data.key, e.data.title])).toEqual([['patched', 'story:Acme/App#8', 'Story 8, retitled']])
  })

  it('publishes the removed rows when the shared ledger prefs turn the repo off', async () => {
    const { raw, events } = await startHub()
    await raw.putRecords('prefs', { 'repos:disabled': { value: JSON.stringify(['acme/app']) } })
    await expect.poll(() => events.filter((e) => e.event === 'removed').length, { timeout: 5000 }).toBe(2)
    expect(events.filter((e) => e.event === 'removed').map((e) => e.data.key).sort()).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
  })
})
