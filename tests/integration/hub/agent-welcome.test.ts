// docketship#2292: the hub tells an agent which optional agent messages it accepts, so a new agent sends `launch-progress` or `samples` only to a hub that does. The agent opts in by naming `welcome` in its hello's `commandKinds`.
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

async function connect(commandKinds: string[] | undefined, over: { store?: ReturnType<typeof createMemoryStateStore>; hub?: RunningHub; machineId?: string } = {}): Promise<Array<Record<string, unknown>>> {
  const hub = over.hub ?? (await startHubServer({ port: 0, token: 't', version: 'test', store: over.store ?? createMemoryStateStore(), repos: () => [], log: () => undefined, ledgerPollMs: 0 } as Parameters<typeof startHubServer>[0]))
  if (over.hub === undefined) hubs.push(hub)
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: 'Bearer t' } })
  sockets.push(socket)
  const got: Array<Record<string, unknown>> = []
  socket.on('message', (data) => got.push(JSON.parse(String(data)) as Record<string, unknown>))
  await new Promise((resolve) => socket.once('open', resolve))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: over.machineId ?? 'm', agentVersion: '0', t3EnvironmentId: null, bootId: 'b', lastSeq: 0, ...(commandKinds === undefined ? {} : { commandKinds }) }))
  await new Promise((resolve) => setTimeout(resolve, 300))
  return got
}

describe('the hub\'s welcome', () => {
  it('names launch-progress and samples (#2364) as accepted to an agent that serves welcome', async () => {
    expect(await connect(['welcome'])).toContainEqual(expect.objectContaining({ v: 1, kind: 'welcome', accepts: ['launch-progress', 'samples'] }))
  })

  // docketship#3345: one salt per hub, so one account email has one key on every machine without a copied `usage-salt` file.
  const saltOf = (got: Array<Record<string, unknown>>): unknown => got.find((m) => m.kind === 'welcome')?.usageSalt

  it('sends two agents of one hub the same usageSalt, 64 hex characters', async () => {
    const hub = await startHubServer({ port: 0, token: 't', version: 'test', store: createMemoryStateStore(), repos: () => [], log: () => undefined, ledgerPollMs: 0 } as Parameters<typeof startHubServer>[0])
    hubs.push(hub)
    const [a, b] = await Promise.all([connect(['welcome'], { hub, machineId: 'm1' }), connect(['welcome'], { hub, machineId: 'm2' })])
    expect(saltOf(a)).toMatch(/^[0-9a-f]{64}$/)
    expect(saltOf(b)).toBe(saltOf(a))
  })

  it('keeps the usageSalt across a hub restart on the same store, and gives another store another salt', async () => {
    // The memory store empties itself on close; a real Redis keeps its records, so this store ignores the hub's close.
    const store = { ...createMemoryStateStore(), close: async () => undefined } as ReturnType<typeof createMemoryStateStore>
    const first = saltOf(await connect(['welcome'], { store }))
    await hubs.pop()?.stop()
    expect(saltOf(await connect(['welcome'], { store }))).toBe(first)
    expect(saltOf(await connect(['welcome'], { store: createMemoryStateStore() }))).not.toBe(first)
  })

  it('sends an agent that does not serve welcome nothing', async () => {
    expect(await connect(['check'])).toEqual([])
    expect(await connect(undefined)).toEqual([])
  })
})
