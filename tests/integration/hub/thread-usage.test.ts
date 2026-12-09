// docketship#5026: the hub stores each Claude thread's usage with who started it (the owner or automation), from the `threadUsage` samples its agents send, and `GET /api/runway` returns
// the owner's daily burn and the reserve it sets on each account's launch cap.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createThreadUsageStore } from '../../../src/usage/thread-usage-store.js'
import { createUsageStore } from '../../../src/usage/store.js'
import { RunwayResponseSchema } from '../../../packages/hub/src/schemas.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const NOW = '2026-11-30T12:00:00.000Z'
const DAY = 86_400_000
const auth = { Authorization: `Bearer ${TOKEN}` }

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

async function startHub() {
  const raw = createMemoryStateStore()
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [], log: () => undefined, ledgerPollMs: 20, writeSamples: true,
    now: () => Date.parse(NOW), rows: { now: () => new Date(NOW) },
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  return { hub, raw }
}

async function connectAgent(hub: RunningHub, machineId = 'alpha') {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  const got: Array<Record<string, unknown>> = []
  socket.on('message', (data) => got.push(JSON.parse(String(data)) as Record<string, unknown>))
  await new Promise((resolve) => socket.once('open', resolve))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0, commandKinds: ['welcome'] }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
  for (let i = 0; i < 100 && !got.some((m) => m.kind === 'welcome'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  return { send: (message: Record<string, unknown>) => socket.send(JSON.stringify({ v: 1, ...message })) }
}

const until = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 150; i += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition not met in 3 s')
}

const launch = (threadId: string, autostart: boolean) => ({
  threadId, subjectKey: `story:acme/app#${threadId.length}`, kind: 'start', commandId: null, attempts: 1, branch: null, createdAt: NOW, attemptedAt: NOW, sentAt: NOW, step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
  ...(autostart ? { autostart: true } : {}),
})
const turn = (id: string, threadId: string, daysAgo: number, tokens: number) => ({ id, threadId, instanceId: 'claude-team', at: new Date(Date.parse(NOW) - daysAgo * DAY).toISOString(), tokens })

describe('the hub stores each thread\'s usage with who started it (docketship#5026)', () => {
  it('a thread whose launch carries `autostart` is automation\'s, any other thread is the owner\'s, and a turn sent twice is stored once', async () => {
    const { hub, raw } = await startHub()
    const agent = await connectAgent(hub)
    agent.send({ kind: 'registry', registry: [], launches: [launch('auto-thread', true), launch('click-thread', false)], adopted: {}, snoozes: [], automation: [] })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const sample = { at: NOW, machineId: 'alpha', turns: [turn('t1', 'auto-thread', 1, 500), turn('t2', 'hand-thread', 2, 700), turn('t3', 'click-thread', 1, 300)] }
    agent.send({ kind: 'samples', threadUsage: sample })
    agent.send({ kind: 'samples', threadUsage: sample })
    const store = createThreadUsageStore(raw)
    await until(async () => (await store.read()).length === 3)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const stored = await store.read()
    expect(stored.map((t) => [t.threadId, t.startedBy, t.machineId, t.instanceId, t.turns.map((x) => [x.id, x.tokens])])).toEqual([
      ['auto-thread', 'automation', 'alpha', 'claude-team', [['t1', 500]]],
      ['click-thread', 'owner', 'alpha', 'claude-team', [['t3', 300]]],
      ['hand-thread', 'owner', 'alpha', 'claude-team', [['t2', 700]]],
    ])
    // Re-reporting an existing turn id with a corrected token weight updates the stored turn in place.
    agent.send({ kind: 'samples', threadUsage: { at: NOW, machineId: 'alpha', turns: [turn('t2', 'hand-thread', 2, 120)] } })
    await until(async () => (await store.read()).find((t) => t.threadId === 'hand-thread')?.turns[0]?.tokens === 120)
    expect((await store.read()).find((t) => t.threadId === 'hand-thread')?.turns).toHaveLength(1)
  })
})

describe('GET /api/runway reserve (docketship#5026)', () => {
  /** Account `k-team` read by machine `alpha`'s instance `claude-team`: 40% of its week used, 2 days to reset. */
  async function seed(raw: ReturnType<typeof createMemoryStateStore>, turns: Array<ReturnType<typeof turn>>): Promise<void> {
    const at = new Date(Date.parse(NOW))
    await createUsageStore(raw).record([{ key: 'k-team', label: 'Team 1', kind: 'claude-subscription', sources: [{ machineId: 'alpha', instanceId: 'claude-team' }], windows: [{ name: '7d', usedPct: 40, resetAt: new Date(Date.parse(NOW) + 2 * DAY).toISOString() }] }], at, at)
    for (const t of turns) await createThreadUsageStore(raw).record('alpha', [t], () => (t.threadId.startsWith('auto') ? 'automation' : 'owner'), at)
  }

  it('returns the owner\'s daily burn and the active-hours reserve until reset, and the launch cap they set once 14 days of usage exist', async () => {
    const { hub, raw } = await startHub()
    // Mon 07:00 EST -> Wed 07:00 EST is 18 of 45 active coding hours (0.4 of the workweek).
    // The window began 5 days ago: owner 3000 tokens + automation 1000 -> 0.01%/token. Owner 14 days: 14000 tokens -> 10%/day -> 70%/week -> 0.4 * 70 = 28% reserve -> launchCap 72.
    await seed(raw, [turn('o1', 'owner-1', 14, 11_000), turn('o2', 'owner-1', 4, 3_000), turn('a1', 'auto-1', 3, 1_000)])
    const body = RunwayResponseSchema.parse(await (await fetch(`${hub.url}/api/runway`, { headers: auth })).json())
    expect(body.reserve).toMatchObject({ windowDays: 14, dataDays: 14, measured: true })
    expect(body.reserve.accounts).toHaveLength(1)
    const account = body.reserve.accounts[0]
    expect(account?.key).toBe('k-team')
    expect(account?.ownerDailyPct).toBeCloseTo(10, 5)
    expect(account?.reservePct).toBeCloseTo(28, 5)
    expect(account?.launchCap).toBeCloseTo(72, 5)
  })

  it('decays the configured 70 cap by remaining active coding hours with 13 days of usage', async () => {
    const { hub, raw } = await startHub()
    await seed(raw, [turn('o1', 'owner-1', 13, 11_000), turn('o2', 'owner-1', 4, 3_000), turn('a1', 'auto-1', 3, 1_000)])
    const body = RunwayResponseSchema.parse(await (await fetch(`${hub.url}/api/runway`, { headers: auth })).json())
    expect(body.reserve.measured).toBe(false)
    // 0.4 active workweek left -> 0.4 * 30 = 12% reserve -> launchCap 88.
    expect(body.reserve.accounts[0]?.reservePct).toBeCloseTo(12, 5)
    expect(body.reserve.accounts[0]?.launchCap).toBeCloseTo(88, 5)
  })
})
