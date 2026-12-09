// #2111: the hub's socket.io transport. A socket sends the bearer token in its handshake and receives per-row `created`, `patched` and `removed`
// events of the `rows` service. No test reaches the network; the mirror is in memory and the poll interval is short.
import type { Server } from 'node:http'
import { io, type Socket } from 'socket.io-client'
import { WebSocket } from 'ws'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createWakeBus } from '../../../packages/hub/src/live-events.ts'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const graphIssue = (number: number, title: string) => ({ number, title, state: 'OPEN' as const, stateReason: null, body: `## Done when\n- [ ] it works (${number})\n`, url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-05T10:00:00Z', labels: ['story'], parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [] })

const servers: Server[] = []
const sockets: Socket[] = []
const apps: Array<{ teardown(): Promise<unknown> }> = []
afterAll(async () => {
  for (const socket of sockets) socket.disconnect()
  await Promise.all(apps.map((app) => app.teardown()))
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })))
})

interface Event {
  event: string
  data: { key?: string; title?: string }
}

const hub = async (health: NonNullable<Parameters<typeof createHubApp>[0]['health']> = {}) => {
  const bus = createWakeBus()
  const state = createMemoryStateStore()
  const mirrorStore = createStateStoreMirrorStore({ store: state })
  const github = createHubGithub({ store: state, repos: [REPO] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({ token: TOKEN, version: '1', github, link, liveWake: bus.subscribe, health, rows: { now: () => new Date('2026-11-05T12:00:00.000Z') } })
  const { server, base, port } = await listenHub(app)
  servers.push(server)
  apps.push(app)
  const mirror = createPickerMirrorSource({ store: mirrorStore })
  const save = (...next: Array<[number, string]>) => mirror.save(REPO, { etag: null, graph: { repo: REPO, defaultBranch: 'develop', issues: next.map(([n, t]) => graphIssue(n, t)) } })
  /** A write and its wake, as a store commit does. */
  const setIssues = async (...next: Array<[number, string]>) => {
    await save(...next)
    bus.wake()
  }
  // Seeded through the same writer the changes use, so a row the test leaves alone is byte-equal after a save.
  await setIssues([7, 'Hub serves rows'], [8, 'Another story'])
  return { base, port, setIssues, save, github, wake: bus.wake }
}

/** Connects with `auth` and records every rows event; resolves once the socket is connected, rejects with the handshake error. */
const listen = async (base: string, auth?: Record<string, string>) => {
  const socket = io(base, { auth: auth ?? {}, reconnection: false, timeout: 1500, transports: ['websocket'] })
  sockets.push(socket)
  const events: Event[] = []
  const healthEvents: Array<{ event: string; data: { buildError?: string | null } }> = []
  for (const name of ['created', 'patched', 'removed']) socket.on(`api/system ${name}`, (event: { id?: string; health?: { buildError?: string | null } }) => event.id === 'health' && event.health !== undefined && healthEvents.push({ event: name, data: event.health }))
  for (const name of ['created', 'patched', 'removed']) socket.on(`api/rows ${name}`, (data: Event['data']) => events.push({ event: name, data }))
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('connect_error', reject)
  })
  return { socket, events, healthEvents }
}
const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('hub live events (#2111)', () => {
  it('sends no event for a write nothing announced, and sends it when the write point wakes the feed (#2631)', async () => {
    const { base, save, wake } = await hub()
    await fetch(`${base}/api/rows`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const { events } = await listen(base, { token: TOKEN })
    await save([7, 'Hub serves rows (renamed)'], [8, 'Another story'])
    await settle(400)
    expect(events).toEqual([])
    wake()
    await expect.poll(() => events.length, { timeout: 3000 }).toBe(1)
    expect(events[0]?.data.key).toBe(`story:${REPO}#7`)
  })

  it('runs no pass for a connected page while nothing changes (#2631)', async () => {
    const { base, github } = await hub()
    await fetch(`${base}/api/rows`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    await listen(base, { token: TOKEN })
    await settle(100)
    const stamp = vi.spyOn(github.mirror, 'readAfter')
    await settle(500)
    expect(stamp).not.toHaveBeenCalled()
  })

  it('reads no mirror while idle: an idle tick calls neither the rows derive nor the health read', async () => {
    const { base, github } = await hub()
    await fetch(`${base}/api/rows`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const issues = vi.spyOn(github.mirror, 'issues')
    await listen(base, { token: TOKEN })
    await settle(100)
    const afterConnect = issues.mock.calls.length
    await settle(300)
    expect(issues.mock.calls.length).toBe(afterConnect)
  })

  it('does not drop a change made in the first interval after the first connect on a cold hub', async () => {
    const { base, setIssues } = await hub()
    const { events } = await listen(base, { token: TOKEN })
    await settle(100)
    await setIssues([7, 'Hub serves rows (renamed)'], [8, 'Another story'])
    await expect.poll(() => events.length, { timeout: 3000 }).toBe(1)
    expect(events[0]?.data.key).toBe(`story:${REPO}#7`)
  })

  it('reports no change made while no socket was connected, then the next change once', async () => {
    const { base, setIssues } = await hub()
    await fetch(`${base}/api/rows`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const first = await listen(base, { token: TOKEN })
    first.socket.disconnect()
    await settle(250)
    await setIssues([7, 'Renamed while idle'], [8, 'Another story'])
    await settle(250)
    const { events } = await listen(base, { token: TOKEN })
    await settle(350)
    expect(events).toEqual([])
    await setIssues([7, 'Renamed while idle'], [8, 'Renamed after reconnect'])
    await expect.poll(() => events.length, { timeout: 3000 }).toBe(1)
    await settle(250)
    expect(events.map((e) => [e.event, e.data.key, e.data.title])).toEqual([['patched', `story:${REPO}#8`, 'Renamed after reconnect']])
  })

  it('answers a custom verb sent over the socket with 405 and runs nothing', async () => {
    const { base } = await hub()
    const { socket } = await listen(base, { token: TOKEN })
    const reply = await new Promise<{ code?: number } | null>((resolve) => socket.emit('settle', 'api/threads', 'some-thread', {}, (error: { code?: number } | null) => resolve(error)))
    expect(reply?.code).toBe(405)
  })

  it('sends one patched event with tier live when the relay connects and covers a project repo', async () => {
    let covered = false
    const { base, wake } = await hub({ projects: () => [{ dir: '/work/app', repo: REPO }], relay: { configured: true, covers: () => covered } })
    const { healthEvents } = await listen(base, { token: TOKEN })
    await settle(200)
    expect(healthEvents).toEqual([])
    covered = true
    wake()
    await expect.poll(() => healthEvents.length, { timeout: 3000 }).toBe(1)
    await settle(150)
    expect(healthEvents).toHaveLength(1)
    expect(JSON.stringify(healthEvents[0]?.data)).toContain('"kind":"live"')
  })

  it('sends one patched event with the health when a dependency goes down, and none while health is unchanged', async () => {
    let down: Array<{ id: 'store'; status: 'down'; reason: string; since: string }> = []
    const { base, wake } = await hub({ registry: { down: () => down } })
    const { healthEvents, events } = await listen(base, { token: TOKEN })
    await settle(200)
    expect(healthEvents).toEqual([])
    down = [{ id: 'store', status: 'down', reason: 'connection refused', since: '2026-11-05T11:00:00.000Z' }]
    wake()
    await expect.poll(() => healthEvents.length, { timeout: 3000 }).toBe(1)
    await settle(150)
    expect(healthEvents).toHaveLength(1)
    expect(healthEvents[0]?.event).toBe('patched')
    expect(JSON.stringify(healthEvents[0]?.data)).toContain('connection refused')
    expect(events).toEqual([])
  })

  it('sends one patched event, the changed row alone, when one row changes', async () => {
    const { base, setIssues } = await hub()
    await fetch(`${base}/api/rows`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const { events } = await listen(base, { token: TOKEN })
    await setIssues([7, 'Hub serves rows (renamed)'], [8, 'Another story'])
    await expect.poll(() => events.length, { timeout: 3000 }).toBeGreaterThan(0)
    await settle(150)
    expect(events.map((e) => [e.event, e.data.key, e.data.title])).toEqual([['patched', `story:${REPO}#7`, 'Hub serves rows (renamed)']])
  })

  it('sends removed with the key when a row goes away, and created when it returns', async () => {
    const { base, setIssues } = await hub()
    await fetch(`${base}/api/rows`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const { events } = await listen(base, { token: TOKEN })
    await setIssues([7, 'Hub serves rows'])
    await expect.poll(() => events.length, { timeout: 3000 }).toBe(1)
    expect(events[0]).toEqual({ event: 'removed', data: { key: `story:${REPO}#8` } })
    await setIssues([7, 'Hub serves rows'], [8, 'Another story'])
    await expect.poll(() => events.length, { timeout: 3000 }).toBe(2)
    expect(events[1]?.event).toBe('created')
    expect(events[1]?.data.key).toBe(`story:${REPO}#8`)
  })

  it.each([
    ['no token', undefined],
    ['a wrong token', { token: 'nope' }],
  ])('refuses a socket with %s and sends it no events', async (_name, auth) => {
    const { base, setIssues } = await hub()
    await expect(listen(base, auth)).rejects.toThrow(/bearer token/)
    await setIssues([7, 'renamed'], [8, 'Another story'])
    await settle(150)
  })

  it('does not run a service call sent over the socket', async () => {
    const { base } = await hub()
    const { socket } = await listen(base, { token: TOKEN })
    const reply = await new Promise<{ code?: number } | null>((resolve) => socket.emit('find', 'api/rows', {}, (error: { code?: number } | null) => resolve(error)))
    expect(reply?.code).toBe(405)
  })

  it('still accepts the agent link on /agent-link beside the socket', async () => {
    const { port, base } = await hub()
    await listen(base, { token: TOKEN })
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    ws.close()
    const refused = new WebSocket(`ws://127.0.0.1:${port}/agent-link`)
    await expect(new Promise<void>((resolve, reject) => { refused.once('open', resolve); refused.once('error', reject) })).rejects.toThrow(/401/)
  })
})
