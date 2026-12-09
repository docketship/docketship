// docketship#5214: a hub with an agent connected stops promptly. On a VM, SIGTERM to `hub serve` with one agent link open waited out systemd's 90 s and ended in SIGKILL.
// The agent reconnects 500 ms after the hub closes its link (`scheduleReconnect` in packages/agent/src/agent.ts); a link that reached the hub after `link.close()` was accepted,
// nothing ended it, and the listener's close waited on it. tests/integration/agent/run.test.ts "reconnects when the hub goes away" covers the agent's side of a hub stop.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { startShutdownDeadline } from '../../../packages/hub/src/shutdown-deadline.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'

const TOKEN = 'test-token'
const auth = { Authorization: `Bearer ${TOKEN}` }
const hubs: RunningHub[] = []
const sockets: WebSocket[] = []

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

const startHub = async (store: StateStore = createMemoryStateStore()): Promise<RunningHub> => {
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store, repos: () => [], log: () => undefined })
  hubs.push(hub)
  return hub
}

const within = <T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> =>
  Promise.race([promise, new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms).unref())])

const openLink = (hub: RunningHub, token: string): { socket: WebSocket; opened: Promise<boolean>; closed: Promise<void> } => {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${token}` } })
  sockets.push(socket)
  socket.on('error', () => undefined)
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
  const opened = new Promise<boolean>((resolve) => {
    socket.once('open', () => resolve(true))
    socket.once('close', () => resolve(false))
  })
  return { socket, opened, closed }
}

/** An agent on the real WebSocket link that has said hello and shows in `GET /api/system`, as the agent service does once it starts. */
const connectAgent = async (hub: RunningHub, machineId: string): Promise<{ socket: WebSocket; closed: Promise<void> }> => {
  const link = openLink(hub, TOKEN)
  expect(await link.opened).toBe(true)
  link.socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: `env-${machineId}`, bootId: `boot-${machineId}`, lastSeq: 0 }))
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const health: unknown = await (await fetch(`${hub.url}/api/system`, { headers: auth })).json()
    if (JSON.stringify(health).includes(machineId)) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return link
}

/**
 * A memory store whose machine-token reads wait while `hold` is armed, so an agent link's upgrade stays in its token check until the test lets it finish.
 * A held read then answers an unbound token record, so the upgrade passes the check.
 */
const heldTokenStore = (): { store: StateStore; hold(): void; release(): void; waiting(): number } => {
  const inner = createMemoryStateStore()
  let held = false
  const waiters: Array<() => void> = []
  const store = new Proxy(inner, {
    get(target, key, receiver) {
      if (key !== 'getRecords') return Reflect.get(target, key, receiver)
      return async (set: string, ids: string[]) => {
        if (!set.endsWith('machine-tokens') || !held) return target.getRecords(set, ids)
        await new Promise<void>((resolve) => waiters.push(resolve))
        return Object.fromEntries(ids.map((id) => [id, { machineId: null, issuedAt: '2026-12-02T00:00:00.000Z' }]))
      }
    },
  })
  return {
    store,
    hold: () => void (held = true),
    release: () => {
      held = false
      for (const resolve of waiters.splice(0)) resolve()
    },
    waiting: () => waiters.length,
  }
}

describe('hub stop with an agent connected (docketship#5214)', () => {
  it('stops within 5 s and closes the agent connection', async () => {
    const hub = await startHub()
    const agent = await connectAgent(hub, 'alpha')
    expect(agent.socket.readyState).toBe(WebSocket.OPEN)
    const started = performance.now()
    expect(await within(hub.stop(), 5_000)).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(5_000)
    expect(await within(agent.closed, 1_000)).toBeUndefined()
  }, 15_000)

  it('ends an agent link whose upgrade finishes after the stop began, and still stops within 5 s', async () => {
    const held = heldTokenStore()
    const hub = await startHub(held.store)
    const agent = await connectAgent(hub, 'alpha')
    // The reconnect: a second link, on a machine token, whose token check is still running when the stop begins.
    held.hold()
    const late = openLink(hub, 'machine-token-of-alpha')
    for (let attempt = 0; attempt < 100 && held.waiting() === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(held.waiting()).toBe(1)

    const stopping = hub.stop()
    await new Promise((resolve) => setTimeout(resolve, 50))
    held.release()
    expect(await within(stopping, 5_000)).toBeUndefined()
    expect(await within(agent.closed, 1_000)).toBeUndefined()
    expect(await within(late.closed, 1_000)).toBeUndefined()
  }, 15_000)

  it('names the hub step still running when the shutdown deadline passes, and exits', async () => {
    // A state store whose close never settles: the stop gets past the agent link and the listener and stops at `state store close`.
    const inner = createMemoryStateStore()
    const store = new Proxy(inner, { get: (target, key, receiver) => (key === 'close' ? () => new Promise<void>(() => undefined) : Reflect.get(target, key, receiver)) })
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store, repos: () => [], log: () => undefined })
    const agent = await connectAgent(hub, 'alpha')
    const lines: string[] = []
    let exited: (code: number) => void = () => undefined
    const exit = new Promise<number>((resolve) => (exited = resolve))
    const deadline = startShutdownDeadline({ deadlineMs: 300, log: (line) => lines.push(line), exit: (code) => exited(code), schedule: (run, ms) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer) }, openHandles: () => [] })
    void hub.stop((step) => deadline.step(`hub: ${step}`))
    expect(await within(exit, 5_000)).toBe(1)
    expect(lines.join('\n')).toContain('hub: state store close')
    expect(await within(agent.closed, 1_000)).toBeUndefined()
  }, 15_000)
})
