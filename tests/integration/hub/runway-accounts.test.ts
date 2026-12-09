// #3448: `GET /api/runway` lists one row per real account. Each agent reads its machine's T3 providers, keys every signed-in Claude instance by identity (`identityKeyOf`) and reports it;
// the hub merges the reports by that key. An instance that is not signed in is a sign-in problem, not an account. The reports run through the agent's real sampler into the hub's agent link.
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createSamplers } from '../../../packages/agent/src/samplers.ts'
import { RunwayResponseSchema } from '../../../packages/hub/src/schemas.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { antigravityKeyOf, identityKeyOf, openRouterKeyOf } from '../../../src/tokens/account-key.js'
import { createUsageStore } from '../../../src/usage/store.js'

const TOKEN = 'test-token'
const NOW = '2026-11-13T13:20:00.000Z'
const auth = { Authorization: `Bearer ${TOKEN}` }
const SALT = 'hub-salt'

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

type OpenRouterBudget = { spendUsd: number; remainingUsd: number; resetsAt: string | null; keyId?: string } | null

async function startHub(over: { openrouter?: OpenRouterBudget; raw?: ReturnType<typeof createMemoryStateStore>; log?: (line: string) => void } = {}) {
  const raw = over.raw ?? createMemoryStateStore()
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [], log: over.log ?? (() => undefined), ledgerPollMs: 20, writeSamples: true,
    now: () => Date.parse(NOW), rows: { now: () => new Date(NOW) },
    ...(over.openrouter === undefined ? {} : { openrouterBudget: async () => over.openrouter ?? null }),
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  return { hub, raw }
}

/** The usage salt each socket's welcome carried. */
const welcomeSalts = new WeakMap<WebSocket, string>()

async function connect(hub: RunningHub, machineId: string): Promise<WebSocket> {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as { kind?: string; usageSalt?: string }
    if (message.kind === 'welcome' && message.usageSalt !== undefined) welcomeSalts.set(socket, message.usageSalt)
  })
  await new Promise((resolve) => socket.once('open', resolve))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0, commandKinds: ['welcome'] }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  return socket
}

interface T3Instance {
  instanceId: string
  email?: string
  workspaceId?: string
  type?: string
  checkedAt?: string
  used7d?: number
  message?: string
}

/** The providers a machine's T3 answers `server.getConfig` with. An instance with no email is not signed in. */
const providersOf = (instances: T3Instance[]) => ({
  providers: instances.map((i) => ({
    instanceId: i.instanceId,
    driver: 'claudeAgent',
    auth: i.email === undefined ? { status: 'unauthenticated' } : { status: 'authenticated', email: i.email, workspaceId: i.workspaceId ?? 'ws', type: i.type ?? 'Claude Team' },
    ...(i.message === undefined ? {} : { message: i.message }),
    ...(i.checkedAt === undefined ? {} : { usageLimits: { checkedAt: i.checkedAt, windows: [{ id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: i.used7d ?? 10, resetsAt: '2026-11-19T20:00:00.000Z' }] } }),
  })),
})

/** The machine's agent sampler, run for real, and its `accounts` report sent to the hub. */
async function report(socket: WebSocket, machineId: string, instances: T3Instance[]): Promise<void> {
  const samplers = createSamplers({
    host: machineId,
    now: () => new Date(NOW),
    warn: () => undefined,
    t3Providers: async () => providersOf(instances),
    identityKey: (email, workspaceId) => identityKeyOf(email, workspaceId, SALT),
  })
  const accounts = await samplers.accounts?.()
  socket.send(JSON.stringify({ v: 1, kind: 'samples', accounts }))
}

const get = (hub: RunningHub) => fetch(`${hub.url}/api/runway`, { headers: auth })

async function runwayWhen(hub: RunningHub, ready: (body: ReturnType<typeof RunwayResponseSchema.parse>) => boolean) {
  let body = RunwayResponseSchema.parse(await (await get(hub)).json())
  for (let i = 0; i < 150 && !ready(body); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    body = RunwayResponseSchema.parse(await (await get(hub)).json())
  }
  return body
}

describe('GET /api/runway lists one row per account (#3448)', () => {
  it('merges the same email and workspace read as claudeAgent on machine A and claudeAgent_b on machine B into one account holding the newer reading', async () => {
    const { hub } = await startHub()
    const alpha = await connect(hub, 'machine-a')
    const beta = await connect(hub, 'machine-b')
    await report(alpha, 'machine-a', [{ instanceId: 'claudeAgent', email: 'me@example.com', workspaceId: 'ws-1', checkedAt: '2026-11-13T13:00:00.000Z', used7d: 10 }])
    await report(beta, 'machine-b', [{ instanceId: 'claudeAgent_b', email: 'ME@example.com', workspaceId: 'ws-1', checkedAt: '2026-11-13T13:10:00.000Z', used7d: 12 }])
    const body = await runwayWhen(hub, (b) => b.accounts.some((a) => a.sources.length === 2))
    expect(body.accounts).toHaveLength(1)
    const [account] = body.accounts
    expect(account?.kind).toBe('claude-subscription')
    expect(account?.windows).toEqual([{ name: '7d', usedPct: 12, resetAt: '2026-11-19T20:00:00.000Z' }])
    expect(account?.sources).toEqual([{ machineId: 'machine-b', instanceId: 'claudeAgent_b' }, { machineId: 'machine-a', instanceId: 'claudeAgent' }])
    expect(account?.label).toBe('Team account 1')
  })

  it('lists the same email in two workspaces as two accounts', async () => {
    const { hub } = await startHub()
    const alpha = await connect(hub, 'machine-a')
    await report(alpha, 'machine-a', [
      { instanceId: 'claudeAgent', email: 'me@example.com', workspaceId: 'ws-1', checkedAt: '2026-11-13T13:00:00.000Z' },
      { instanceId: 'claudeAgent_2', email: 'me@example.com', workspaceId: 'ws-2', checkedAt: '2026-11-13T13:00:00.000Z' },
    ])
    const body = await runwayWhen(hub, (b) => b.accounts.length >= 2)
    expect(body.accounts).toHaveLength(2)
    expect(new Set(body.accounts.map((a) => a.key)).size).toBe(2)
  })

  it('lists an unauthenticated instance under signInProblems with its machine, instance id and T3 message, and in no account', async () => {
    const { hub } = await startHub()
    const alpha = await connect(hub, 'machine-a')
    await report(alpha, 'machine-a', [
      { instanceId: 'claudeAgent', email: 'me@example.com', workspaceId: 'ws-1', checkedAt: '2026-11-13T13:00:00.000Z' },
      { instanceId: 'claudeAgent_jv2', message: 'Not signed in. Run claude auth login' },
    ])
    const body = await runwayWhen(hub, (b) => b.signInProblems.length > 0)
    expect(body.signInProblems).toEqual([{ machineId: 'machine-a', instanceId: 'claudeAgent_jv2', message: 'Not signed in. Run claude auth login' }])
    expect(body.accounts.flatMap((a) => a.sources.map((s) => s.instanceId))).toEqual(['claudeAgent'])
  })

  it('clears a sign-in problem on the machine\'s next report once the instance signs in', async () => {
    const { hub } = await startHub()
    const alpha = await connect(hub, 'machine-a')
    await report(alpha, 'machine-a', [{ instanceId: 'claudeAgent_jv2', message: 'Not signed in' }])
    await runwayWhen(hub, (b) => b.signInProblems.length > 0)
    await report(alpha, 'machine-a', [{ instanceId: 'claudeAgent_jv2', email: 'me@example.com', workspaceId: 'ws-1', checkedAt: '2026-11-13T13:00:00.000Z' }])
    const body = await runwayWhen(hub, (b) => b.signInProblems.length === 0 && b.accounts.length > 0)
    expect(body.signInProblems).toEqual([])
    expect(body.accounts).toHaveLength(1)
  })

  it('carries no @ in the agent\'s sample or in any field of the response, even when T3\'s message names the email', async () => {
    const { hub } = await startHub()
    const alpha = await connect(hub, 'machine-a')
    const instances: T3Instance[] = [
      { instanceId: 'claudeAgent', email: 'me@example.com', workspaceId: 'ws-1', checkedAt: '2026-11-13T13:00:00.000Z' },
      { instanceId: 'claudeAgent_jv2', message: 'Not signed in as me@example.com' },
    ]
    const sample = await createSamplers({ host: 'machine-a', now: () => new Date(NOW), warn: () => undefined, t3Providers: async () => providersOf(instances), identityKey: (e, w) => identityKeyOf(e, w, SALT) }).accounts?.()
    expect(JSON.stringify(sample)).not.toContain('@')
    await report(alpha, 'machine-a', instances)
    const text = await (await (async () => { await runwayWhen(hub, (b) => b.signInProblems.length > 0); return get(hub) })()).text()
    expect(text).not.toContain('@')
    expect(text).toContain('[email]')
  })

  it('lists an OpenRouter key as one account of kind openrouter, keyed by a hash that holds no part of the key identity', async () => {
    const { hub } = await startHub({ openrouter: { spendUsd: 10, remainingUsd: 40, resetsAt: '2026-11-16T00:00:00.000Z', keyId: 'sk-or-v1-abc...xyz|ws-or' } })
    const body = await runwayWhen(hub, (b) => b.accounts.some((a) => a.kind === 'openrouter'))
    const open = body.accounts.filter((a) => a.kind === 'openrouter')
    expect(open).toHaveLength(1)
    expect(open[0]?.windows).toEqual([{ name: 'week-allowance', usedPct: 20, resetAt: '2026-11-16T00:00:00.000Z' }])
    expect(open[0]?.usdLeft).toBe(40)
    expect(open[0]?.key).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(body)).not.toContain('sk-or')
  })

  it('drops Claude accounts stored under an instance id or a cswap key at boot, logs how many went, and rebuilds from the next report', async () => {
    const raw = createMemoryStateStore()
    const seed = createUsageStore(raw)
    const at = new Date(Date.parse(NOW) - 60_000)
    const windows = [{ name: '7d' as const, usedPct: 4, resetAt: '2026-11-19T20:00:00.000Z' }]
    await seed.record([
      { key: 'claudeAgent_jv2', label: 'claudeAgent_jv2', kind: 'claude-subscription', windows },
      { key: 'abcdef0123456789', label: 'Account 1', kind: 'claude-subscription', windows },
    ], at, at)
    const lines: string[] = []
    const { hub } = await startHub({ raw, log: (line) => lines.push(line) })
    const body = await runwayWhen(hub, (b) => b.accounts.length === 0)
    expect(body.accounts).toEqual([])
    expect(lines.some((l) => /dropped 2 stored Claude account\(s\).*0 remain/.test(l))).toBe(true)
    const alpha = await connect(hub, 'machine-a')
    await report(alpha, 'machine-a', [{ instanceId: 'claudeAgent', email: 'me@example.com', workspaceId: 'ws-1', checkedAt: '2026-11-13T13:00:00.000Z' }])
    expect((await runwayWhen(hub, (b) => b.accounts.length > 0)).accounts).toHaveLength(1)
  })
})

interface KeyRead {
  keyId: string
  spendUsd: number
  remainingUsd: number
  resetsAt?: string | null
}

/** The machine's agent sampler, run for real over the key this machine's OPENROUTER_API_KEY reads, and its `openrouter` report sent to the hub. */
async function reportKey(socket: WebSocket, machineId: string, read: KeyRead, salt: string = SALT): Promise<unknown> {
  const samplers = createSamplers({
    host: machineId,
    now: () => new Date(NOW),
    warn: () => undefined,
    openRouterKey: async () => ({ keyId: read.keyId, spendUsd: read.spendUsd, remainingUsd: read.remainingUsd, resetsAt: read.resetsAt ?? '2026-11-16T00:00:00.000Z' }),
    openRouterKeyHash: (keyIdentity, hubSalt) => openRouterKeyOf(keyIdentity, hubSalt ?? salt),
  })
  const openrouter = await samplers.openrouter?.(salt)
  socket.send(JSON.stringify({ v: 1, kind: 'samples', openrouter }))
  return openrouter
}

describe('GET /api/runway lists OpenRouter keys that only an agent reads (#3460)', () => {
  it('lists one openrouter account for a key two machines share and a second account for a second key, on a hub that holds no key', async () => {
    const { hub } = await startHub()
    const [a, b, c] = [await connect(hub, 'machine-a'), await connect(hub, 'machine-b'), await connect(hub, 'machine-c')]
    const sample = await reportKey(a, 'machine-a', { keyId: 'shared-key|ws-or', spendUsd: 10, remainingUsd: 40 })
    await reportKey(b, 'machine-b', { keyId: 'shared-key|ws-or', spendUsd: 12, remainingUsd: 38 })
    await reportKey(c, 'machine-c', { keyId: 'other-key|ws-or', spendUsd: 5, remainingUsd: 15 })
    const body = await runwayWhen(hub, (r) => r.accounts.filter((x) => x.kind === 'openrouter').length >= 2)
    const open = body.accounts.filter((x) => x.kind === 'openrouter')
    expect(open).toHaveLength(2)
    expect(open.map((x) => x.key).sort()).toEqual([openRouterKeyOf('other-key|ws-or', SALT), openRouterKeyOf('shared-key|ws-or', SALT)].sort())
    const shared = open.find((x) => x.key === openRouterKeyOf('shared-key|ws-or', SALT))
    expect(shared?.windows).toEqual([{ name: 'week-allowance', usedPct: 24, resetAt: '2026-11-16T00:00:00.000Z' }])
    expect(shared?.usdLeft).toBe(38)
    expect(new Set(open.map((x) => x.label)).size).toBe(2)
    // The agent's message carries the salted hash and the week's spend, never the key's identity.
    expect(sample).toMatchObject({ machineId: 'machine-a', keys: [{ accountKey: openRouterKeyOf('shared-key|ws-or', SALT), spendUsd: 10, remainingUsd: 40 }] })
    expect(JSON.stringify(sample)).not.toContain('shared-key')
    expect(JSON.stringify(body)).not.toContain('shared-key')
  })

  it('merges an agent-read key into the hub\'s own account when both read the same key', async () => {
    const { hub } = await startHub({ openrouter: { spendUsd: 10, remainingUsd: 40, resetsAt: '2026-11-16T00:00:00.000Z', keyId: 'shared-key|ws-or' } })
    const [a, b] = [await connect(hub, 'machine-a'), await connect(hub, 'machine-b')]
    // The agent hashes with the salt the hub's welcome carries, so its key and the hub's own read of the same key hash alike.
    const salt = welcomeSalts.get(a) ?? ''
    expect(salt).not.toBe('')
    await reportKey(a, 'machine-a', { keyId: 'shared-key|ws-or', spendUsd: 10, remainingUsd: 40 }, salt)
    await reportKey(b, 'machine-b', { keyId: 'second-key|ws-or', spendUsd: 1, remainingUsd: 49 }, salt)
    const body = await runwayWhen(hub, (r) => r.accounts.filter((x) => x.kind === 'openrouter').length >= 2)
    expect(body.accounts.filter((x) => x.kind === 'openrouter')).toHaveLength(2)
  })
})

const AGY_USAGE_JSON = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.88, reset_time: '2026-11-19T20:00:00.000Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.92, reset_time: '2026-11-13T18:00:00.000Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
})

async function reportAntigravity(socket: WebSocket, machineId: string, stdout: string, salt: string = SALT): Promise<unknown> {
  const samplers = createSamplers({
    host: machineId,
    now: () => new Date(NOW),
    warn: () => undefined,
    agyUsage: async () => stdout,
    antigravityKey: (groupId, hubSalt) => antigravityKeyOf(groupId, hubSalt ?? salt),
  })
  const antigravity = await samplers.antigravity?.(salt)
  socket.send(JSON.stringify({ v: 1, kind: 'samples', antigravity }))
  return antigravity
}

describe('GET /api/runway lists Antigravity quota pools reported by agents', () => {
  it('stores Gemini and 3P pools as kind antigravity with projections while keeping Claude pool and reserve untouched', async () => {
    const { hub } = await startHub()
    const alpha = await connect(hub, 'machine-a')
    const salt = welcomeSalts.get(alpha) ?? SALT
    await reportAntigravity(alpha, 'machine-a', AGY_USAGE_JSON, salt)
    const body = await runwayWhen(hub, (r) => r.accounts.filter((x) => x.kind === 'antigravity').length >= 2)
    const agy = body.accounts.filter((x) => x.kind === 'antigravity')
    expect(agy).toHaveLength(2)
    const gemini = agy.find((a) => a.label === 'Agy Gemini')
    const thirdParty = agy.find((a) => a.label === 'Agy 3P')
    expect(gemini).toMatchObject({
      key: antigravityKeyOf('gemini', salt),
      kind: 'antigravity',
      sources: [{ machineId: 'machine-a', instanceId: 'antigravity' }],
      windows: [
        { name: '7d', usedPct: 12, resetAt: '2026-11-19T20:00:00.000Z' },
        { name: '5h', usedPct: 8, resetAt: '2026-11-13T18:00:00.000Z' },
      ],
    })
    expect(gemini?.projection?.used7dPct).toBe(12)
    expect(thirdParty).toMatchObject({
      key: antigravityKeyOf('3p', salt),
      kind: 'antigravity',
      windows: [
        { name: '7d', usedPct: 0, resetAt: null },
        { name: '5h', usedPct: 0, resetAt: null },
      ],
    })
    expect(body.reserve.accounts).toEqual([])
    expect(body.pool.launches).toEqual({ kind: 'unknown' })
  })
})
