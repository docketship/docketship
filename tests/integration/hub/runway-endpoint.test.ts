// #3318: `GET /api/runway` reads the per-account usage store (#3314), projects it (#3317) and returns accounts, the pool, the OpenRouter week and, with `?series=24h`, each account's 7-day readings of the last 24 hours.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { parseCswapList } from '../../../src/tokens/cswap-parse.js'
import { createUsageStore } from '../../../src/usage/store.js'
import { RunwayResponseSchema } from '../../../packages/hub/src/schemas.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { WebSocket } from 'ws'

const TOKEN = 'test-token'
const NOW = '2026-11-07T12:00:00.000Z'
const MIN = 60_000
const HOUR = 3_600_000
const auth = { Authorization: `Bearer ${TOKEN}` }
const CSWAP = readFileSync(new URL('../../fixtures/cswap-list.txt', import.meta.url), 'utf8')

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

type OpenRouterBudget = { spendUsd: number; remainingUsd: number; resetsAt: string | null } | null

async function startHub(over: { openrouter?: OpenRouterBudget; usagePassMs?: number; log?: (line: string) => void } = {}) {
  const raw = createMemoryStateStore()
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [], log: over.log ?? (() => undefined), ledgerPollMs: 20, writeSamples: true,
    ...(over.usagePassMs === undefined ? {} : { usagePassMs: over.usagePassMs }),
    now: () => Date.parse(NOW), rows: { now: () => new Date(NOW) },
    ...(over.openrouter === undefined ? {} : { openrouterBudget: async () => over.openrouter ?? null }),
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  return { hub, raw }
}

/** Account `k-one` read every 5 minutes from 26 hours ago to now, its 7-day percent rising 0.1 a reading; `k-two` read once, 2 hours ago. */
async function seedUsage(raw: ReturnType<typeof createMemoryStateStore>): Promise<void> {
  const store = createUsageStore(raw)
  const now = Date.parse(NOW)
  const reset7d = new Date(now + 3 * 24 * HOUR).toISOString()
  const reset5h = new Date(now + 2 * HOUR).toISOString()
  for (let i = 0; i <= 312; i += 1) {
    const at = new Date(now - 26 * HOUR + i * 5 * MIN)
    await store.record([{ key: 'k-one', label: 'Account 1', kind: 'claude-subscription', windows: [{ name: '5h', usedPct: 20, resetAt: reset5h }, { name: '7d', usedPct: 10 + i * 0.1, resetAt: reset7d }] }], at, at)
  }
  const at = new Date(now - 2 * HOUR)
  await store.record([{ key: 'k-two', label: 'Account 2', kind: 'claude-subscription', windows: [{ name: '5h', usedPct: 5, resetAt: reset5h }, { name: '7d', usedPct: 30, resetAt: reset7d }] }], at, at)
}

const get = (hub: RunningHub, path: string, headers: Record<string, string> = auth) => fetch(`${hub.url}${path}`, { headers })

describe('GET /api/runway', () => {
  it('answers 401 without a bearer token', async () => {
    const { hub } = await startHub()
    expect((await get(hub, '/api/runway', {})).status).toBe(401)
  })

  it('returns accounts with their windows and projection, the pool and the OpenRouter week, and a body that matches its Zod schema', async () => {
    const { hub, raw } = await startHub({ openrouter: { spendUsd: 10, remainingUsd: 40, resetsAt: new Date(Date.parse(NOW) + 3 * 24 * HOUR).toISOString() } })
    await seedUsage(raw)
    const res = await get(hub, '/api/runway')
    expect(res.status).toBe(200)
    const body = RunwayResponseSchema.parse(await res.json())
    expect(body.accounts.map((a) => [a.key, a.label])).toEqual([['k-one', 'Account 1'], ['k-two', 'Account 2']])
    expect(body.accounts[0]?.windows.map((w) => w.name)).toEqual(['5h', '7d'])
    expect(body.accounts[0]?.projection?.used7dPct).toBeCloseTo(41.2, 5)
    expect(body.accounts[1]?.projection?.inputs.readings7d).toBe(1)
    expect(body.pool.launches.kind).toBeTypeOf('string')
    expect(body.openrouter?.usdLeft).toBe(40)
    expect(body.openrouter?.allowanceUsd).toBe(50)
    expect(body.series).toEqual({})
  })

  it('returns openrouter null when the hub has no OpenRouter budget, and no accounts for an empty store', async () => {
    const { hub } = await startHub()
    const body = RunwayResponseSchema.parse(await (await get(hub, '/api/runway')).json())
    expect(body.accounts).toEqual([])
    expect(body.openrouter).toBeNull()
    expect(body.pool.launches).toEqual({ kind: 'unknown' })
  })

  it('?series=24h returns at most 288 points per account and none older than 24 hours', async () => {
    const { hub, raw } = await startHub()
    await seedUsage(raw)
    const body = RunwayResponseSchema.parse(await (await get(hub, '/api/runway?series=24h')).json())
    const oldest = Date.parse(NOW) - 24 * HOUR
    const one = body.series['k-one'] ?? []
    expect(one.length).toBeGreaterThan(250)
    expect(one.length).toBeLessThanOrEqual(288)
    expect(one.every(([ts]) => ts >= oldest && ts <= Date.parse(NOW))).toBe(true)
    expect(one.map(([ts]) => ts)).toEqual([...one.map(([ts]) => ts)].sort((a, b) => a - b))
    expect(one[one.length - 1]?.[1]).toBeCloseTo(41.2, 5)
    expect(body.series['k-two']).toEqual([[Date.parse(NOW) - 2 * HOUR, 30]])
  })

  it('rejects a series value other than 24h with 400', async () => {
    const { hub } = await startHub()
    expect((await get(hub, '/api/runway?series=7d')).status).toBe(400)
  })

  it('lists no account for a cswap report: the agents\' `cswap list` readings no longer feed the runway (#3448)', async () => {
    const { hub } = await startHub()
    const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    sockets.push(socket)
    await new Promise((resolve) => socket.once('open', resolve))
    socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'machine-a', agentVersion: '0', t3EnvironmentId: null, bootId: 'boot-a', lastSeq: 0, commandKinds: ['welcome'] }))
    socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
    await new Promise((resolve) => setTimeout(resolve, 200))
    socket.send(JSON.stringify({ v: 1, kind: 'samples', tokens: { at: NOW, accounts: parseCswapList(CSWAP, new Date(NOW)) } }))
    await new Promise((resolve) => setTimeout(resolve, 300))
    const text = await (await get(hub, '/api/runway?series=24h')).text()
    expect((JSON.parse(text) as { accounts: unknown[] }).accounts).toEqual([])
    expect(text).not.toMatch(/@|Example Org/)
  })

  // The owner, 2026-11-25: Runway shows every source T3 runs; one that gives no read is an error row, never a drop-out.
  describe('every T3 source, read or not', () => {
    const connect = async (hub: RunningHub): Promise<WebSocket> => {
      const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
      sockets.push(socket)
      await new Promise((resolve) => socket.once('open', resolve))
      socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'machine-a', agentVersion: '0', t3EnvironmentId: null, bootId: 'boot-a', lastSeq: 0, commandKinds: ['welcome'] }))
      socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
      await new Promise((resolve) => setTimeout(resolve, 200))
      return socket
    }
    const report = (socket: WebSocket, at: string, providers: unknown[] = []): void =>
      socket.send(JSON.stringify({ v: 1, kind: 'samples', accounts: { at, machineId: 'machine-a', accounts: [], signInProblems: [], providers } }))

    it('lists each enabled provider a machine reports besides its Claude logins', async () => {
      const { hub } = await startHub()
      const socket = await connect(hub)
      report(socket, NOW, [{ instanceId: 'opencode', driver: 'opencode', name: 'OpenCode', status: 'ready', message: 'OpenCode 2.4.1 lists 64 models.' }])
      await new Promise((resolve) => setTimeout(resolve, 300))
      const body = RunwayResponseSchema.parse(await (await get(hub, '/api/runway')).json())
      expect(body.providers).toEqual([{ machineId: 'machine-a', instanceId: 'opencode', driver: 'opencode', name: 'OpenCode', status: 'ready', message: 'OpenCode 2.4.1 lists 64 models.' }])
      expect(body.machineProblems).toEqual([])
    })

    it('names a machine whose T3 report is 20 minutes old', async () => {
      const { hub } = await startHub()
      const socket = await connect(hub)
      report(socket, new Date(Date.parse(NOW) - 20 * MIN).toISOString())
      await new Promise((resolve) => setTimeout(resolve, 300))
      const body = RunwayResponseSchema.parse(await (await get(hub, '/api/runway')).json())
      expect(body.machineProblems).toEqual([{ machineId: 'machine-a', message: 'no T3 report for 20 min' }])
    })

    it('names a machine whose agent left', async () => {
      const { hub } = await startHub()
      const socket = await connect(hub)
      report(socket, NOW)
      await new Promise((resolve) => setTimeout(resolve, 300))
      socket.close()
      await new Promise((resolve) => setTimeout(resolve, 300))
      const body = RunwayResponseSchema.parse(await (await get(hub, '/api/runway')).json())
      expect(body.machineProblems).toEqual([{ machineId: 'machine-a', message: 'agent not connected · last T3 report 0 min ago' }])
    })
  })

  describe('saved model-select threshold and active-hours reserve decay', () => {
    it('saving threshold 90 in Settings immediately updates /api/runway launchCap and clears usageHold on /api/limits', async () => {
      // Mon 2026-11-30 07:00 EST with reset in 7 days (full 45 active coding hours ahead -> launchCap = defaultCap).
      const monNow = '2026-11-30T12:00:00.000Z'
      const raw = createMemoryStateStore()
      const hub = await startHubServer({
        port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [], log: () => undefined, ledgerPollMs: 20, usagePassMs: 20, writeSamples: true, allowCommands: true,
        now: () => Date.parse(monNow), rows: { now: () => new Date(monNow) },
      } as Parameters<typeof startHubServer>[0])
      hubs.push(hub)
      const store = createUsageStore(raw)
      const at = new Date(monNow)
      const reset7d = new Date(Date.parse(monNow) + 7 * 24 * HOUR).toISOString()
      await store.record([{ key: 'k-one', label: 'Team account 1', kind: 'claude-subscription', windows: [{ name: '7d', usedPct: 80, resetAt: reset7d }] }], at, at)
      // Wait for the hub's usagePassMs timer to load the seeded account into latestUsage.
      for (let i = 0; i < 50; i += 1) {
        const probe = (await (await get(hub, '/api/limits')).json()) as { effective: { usageHold?: string } }
        if (probe.effective.usageHold !== undefined) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }

      // Before saving threshold 90: defaultCap is 70, so 80% used trips usageHold.
      const beforeRunway = RunwayResponseSchema.parse(await (await get(hub, '/api/runway')).json())
      expect(beforeRunway.reserve.accounts[0]?.launchCap).toBeCloseTo(70, 5)
      const beforeLimits = (await (await get(hub, '/api/limits')).json()) as { effective: { usageHold?: string } }
      expect(beforeLimits.effective.usageHold).toBeDefined()

      // Save threshold: 90 via Settings API.
      const saveRes = await fetch(`${hub.url}/api/limits/model-select:save`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ threshold: 90 }),
      })
      expect(saveRes.status).toBe(200)

      // Immediately: /api/runway reflects launchCap = 90 and /api/limits clears usageHold!
      const afterRunway = RunwayResponseSchema.parse(await (await get(hub, '/api/runway')).json())
      expect(afterRunway.reserve.accounts[0]?.launchCap).toBeCloseTo(90, 5)
      const afterLimits = (await (await get(hub, '/api/limits')).json()) as { effective: { usageHold?: string } }
      expect(afterLimits.effective.usageHold).toBeUndefined()
    })
  })

  describe('the hub usage pass (#3444)', () => {
    it('with no agent report logs one line on the timer and lists no account', async () => {
      const lines: string[] = []
      const { hub } = await startHub({ log: (line) => lines.push(line), usagePassMs: 20 })
      const usageLines = (): string[] => lines.filter((line) => line.startsWith('usage: no usage provider'))
      for (let i = 0; i < 150 && usageLines().length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(usageLines()).toEqual(['usage: no usage provider holds an account reading yet'])
      expect(RunwayResponseSchema.parse(await (await get(hub, '/api/runway')).json()).accounts).toEqual([])
    })
  })
})
