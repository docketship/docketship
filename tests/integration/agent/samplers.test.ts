// #2364: each agent samples this machine's activity, tokens (`cswap list`, only when cswap exists) and host resources, and reports them to the hub as `samples` messages.
// The samples come from the bridge's own functions (`sampleActivity`, `readTokenSample`); the hub gets them only after a welcome that lists `samples`.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RunError } from '../../../src/ports/types.js'
import { createSamplers, cswapListIfPresent } from '../../../packages/agent/src/samplers.js'
import { accountKeyOf, antigravityKeyOf, identityKeyOf, openRouterKeyOf } from '../../../src/tokens/account-key.js'
import { createFixture, fakeClient, startAgent } from './agent-fixture.js'

const FIXTURE = readFileSync(new URL('../../fixtures/cswap-list.txt', import.meta.url), 'utf8')
const NOW = new Date('2026-11-07T12:00:00.000Z')
const REAL = readFileSync(new URL('../../fixtures/claude-swap-list-real.txt', import.meta.url), 'utf8')

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

type Seen = Array<{ threadId: string; running: boolean }>

async function run(over: { t3Providers?: () => Promise<{ providers: ReadonlyArray<Record<string, unknown> & { instanceId: string; driver: string }> }>; identityKey?: (email: string, workspaceId: string, hubSalt?: string) => string; threads?: () => Seen; cswap?: () => Promise<string | null>; accountKey?: (email: string, hubSalt?: string) => string; welcomeSalt?: string; resources?: () => Promise<{ sampledAt: number; cpuUtilization: number | null; cpuCount: number; availableMemoryBytes: number; totalMemoryBytes: number }>; welcome?: string[] | null; loadOne?: () => number; cpuBusy?: () => number | undefined; memoryPressure?: () => Promise<'normal' | 'warn' | 'critical' | undefined> } = {}) {
  const fx = createFixture()
  const log: string[] = []
  const samplers = createSamplers({
    host: 'machine-1',
    now: () => NOW,
    openThreads: { read: async () => ({ ok: true as const, threads: (over.threads ?? (() => []))() }) },
    cswapList: over.cswap ?? (async () => FIXTURE),
    ...(over.t3Providers === undefined ? {} : { t3Providers: over.t3Providers }),
    ...(over.identityKey === undefined ? {} : { identityKey: over.identityKey }),
    ...(over.accountKey === undefined ? {} : { accountKey: over.accountKey }),
    hostResources: over.resources ?? (async () => ({ sampledAt: NOW.getTime(), cpuUtilization: 0.25, cpuCount: 10, availableMemoryBytes: 8, totalMemoryBytes: 16 })),
    ...(over.loadOne === undefined ? {} : { loadOne: over.loadOne }),
    ...(over.cpuBusy === undefined ? {} : { cpuBusy: over.cpuBusy }),
    ...(over.memoryPressure === undefined ? {} : { memoryPressure: over.memoryPressure }),
    warn: (message) => log.push(message),
  })
  const { client } = fakeClient()
  const started = await startAgent({ dbPath: fx.dbPath, client, extra: { samplers, log: (message) => log.push(message) } })
  stops.push(started.stop, async () => fx.close())
  await started.hub.waitFor((m) => m.kind === 'hello')
  if (over.welcome !== null) started.hub.send({ v: 1, kind: 'welcome', accepts: over.welcome ?? ['launch-progress', 'samples'], ...(over.welcomeSalt === undefined ? {} : { usageSalt: over.welcomeSalt }) })
  // The agent applies the welcome when it arrives; `sampleNow` sends nothing before then, so retry until the first message shows.
  const samples = () => started.hub.received.filter((m) => m.kind === 'samples')
  return { ...started, log, samples }
}

describe('agent samplers report to the hub (#2364)', () => {
  it('sends the activity entry the bridge appends: host, time, running count, and opened, closed and paused against the last sample', async () => {
    let seen: Seen = [{ threadId: 'a', running: true }, { threadId: 'b', running: false }]
    const r = await run({ threads: () => seen })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().length).toBeGreaterThan(0)
    })
    const first = r.samples().find((m) => m.kind === 'samples' && m.activity !== undefined)
    expect(first).toEqual({ v: 1, kind: 'samples', activity: { host: 'machine-1', t: NOW.getTime(), running: 1, opened: 0, closed: 0, paused: 0 } })

    seen = [{ threadId: 'a', running: false }, { threadId: 'c', running: true }]
    const activities = () => r.samples().filter((m) => m.kind === 'samples' && m.activity !== undefined)
    await r.agent.sampleNow()
    await vi.waitFor(() => expect(activities().at(-1)).toMatchObject({ activity: { running: 1, opened: 1, closed: 1, paused: 1 } }))
  })

  it('sends the cswap reading as accounts with no email or org name', async () => {
    const r = await run()
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().some((m) => m.kind === 'samples' && m.tokens !== undefined)).toBe(true)
    })
    const message = r.samples().find((m) => m.kind === 'samples' && m.tokens !== undefined)
    if (message?.kind !== 'samples' || message.tokens === undefined) throw new Error('no tokens sample')
    expect(message.tokens.at).toBe(NOW.toISOString())
    expect(message.tokens.accounts.map((a) => [a.index, a.fiveHourUsedPct, a.needsLogin])).toEqual([[1, 0, false], [2, 45, false], [3, null, true]])
    expect(JSON.stringify(message)).not.toMatch(/@|Example Org/)
  })

  // #3313
  it('sends this machine\'s id, each account\'s key, its 7-day reset and its model lines, with no `@` anywhere in the message', async () => {
    const r = await run({ cswap: async () => REAL, accountKey: (email) => accountKeyOf(email, 'install-salt') })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().some((m) => m.kind === 'samples' && m.tokens !== undefined)).toBe(true)
    })
    const message = r.samples().find((m) => m.kind === 'samples' && m.tokens !== undefined)
    if (message?.kind !== 'samples' || message.tokens === undefined) throw new Error('no tokens sample')
    expect(message.tokens.machineId).toBe('machine-1')
    expect(message.tokens.accounts.map((a) => a.key)).toEqual([accountKeyOf('a@example.com', 'install-salt'), accountKeyOf('b@example.com', 'install-salt')])
    expect(message.tokens.accounts[1]).toMatchObject({ sevenDayResetAt: new Date(NOW.getTime() + (2 * 24 + 21) * 3_600_000).toISOString(), models: [{ name: 'Fable', usedPct: 0 }] })
    expect(JSON.stringify(message)).not.toMatch(/@|Example-org/)
  })

  // docketship#3345
  it('hands the hub\'s usageSalt from the welcome to the account key source', async () => {
    const r = await run({ cswap: async () => REAL, welcomeSalt: 'hub-salt', accountKey: (email, hubSalt) => accountKeyOf(email, hubSalt ?? 'install-salt') })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().some((m) => m.kind === 'samples' && m.tokens !== undefined)).toBe(true)
    })
    const message = r.samples().find((m) => m.kind === 'samples' && m.tokens !== undefined)
    if (message?.kind !== 'samples' || message.tokens === undefined) throw new Error('no tokens sample')
    expect(message.tokens.accounts.map((a) => a.key)).toEqual([accountKeyOf('a@example.com', 'hub-salt'), accountKeyOf('b@example.com', 'hub-salt')])
  })

  it('sends a token sample with no keys when the machine has no account key source', async () => {
    const r = await run()
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().some((m) => m.kind === 'samples' && m.tokens !== undefined)).toBe(true)
    })
    const message = r.samples().find((m) => m.kind === 'samples' && m.tokens !== undefined)
    if (message?.kind !== 'samples' || message.tokens === undefined) throw new Error('no tokens sample')
    expect(message.tokens.accounts.every((a) => a.key === undefined)).toBe(true)
  })

  it('sends T3\'s host resources as read', async () => {
    const r = await run()
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().some((m) => m.kind === 'samples' && m.resources !== undefined)).toBe(true)
    })
    expect(r.samples().find((m) => m.kind === 'samples' && m.resources !== undefined)).toEqual({ v: 1, kind: 'samples', resources: { sampledAt: NOW.getTime(), cpuUtilization: 0.25, cpuCount: 10, availableMemoryBytes: 8, totalMemoryBytes: 16 } })
  })

  it('sends no token sample and logs nothing when cswap is absent', async () => {
    const r = await run({ cswap: async () => null })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().some((m) => m.kind === 'samples' && m.activity !== undefined)).toBe(true)
    })
    expect(r.samples().some((m) => m.kind === 'samples' && m.tokens !== undefined)).toBe(false)
    expect(r.log.filter((line) => /cswap|token/i.test(line))).toEqual([])
  })

  it('logs a cswap that fails and still sends the other samples', async () => {
    const r = await run({ cswap: async () => { throw new Error('cswap exploded') } })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.samples().some((m) => m.kind === 'samples' && m.resources !== undefined)).toBe(true)
    })
    expect(r.samples().some((m) => m.kind === 'samples' && m.tokens !== undefined)).toBe(false)
    expect(r.log.some((line) => line.includes('cswap exploded'))).toBe(true)
  })

  it('sends no samples to a hub whose welcome does not list them, and none to a hub that sent no welcome', async () => {
    for (const welcome of [['launch-progress'], null]) {
      const r = await run({ welcome })
      await new Promise((resolve) => setTimeout(resolve, 150))
      await r.agent.sampleNow()
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(r.samples()).toEqual([])
    }
  })
})

describe('agent resources samples carry the machine load (docketship#2500)', () => {
  const resourcesOf = (r: Awaited<ReturnType<typeof run>>) => r.samples().flatMap((m) => (m.kind === 'samples' && m.resources !== undefined ? [m.resources] : []))

  it('adds the 1-minute load average as loadOne to T3\'s host resources, read at each sample', async () => {
    let load = 31.5
    const r = await run({ loadOne: () => load })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(resourcesOf(r).length).toBeGreaterThan(0)
    })
    expect(resourcesOf(r)[0]).toEqual({ sampledAt: NOW.getTime(), cpuUtilization: 0.25, cpuCount: 10, availableMemoryBytes: 8, totalMemoryBytes: 16, loadOne: 31.5 })
    load = 2
    await r.agent.sampleNow()
    await vi.waitFor(() => expect(resourcesOf(r).at(-1)?.loadOne).toBe(2))
  })

  it('sends no loadOne when the machine reports no load source', async () => {
    const r = await run()
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(resourcesOf(r).length).toBeGreaterThan(0)
    })
    expect('loadOne' in (resourcesOf(r)[0] ?? {})).toBe(false)
  })
})

describe('agent resources samples carry measured CPU busy time (docketship#3005)', () => {
  const resourcesOf = (r: Awaited<ReturnType<typeof run>>) => r.samples().flatMap((m) => (m.kind === 'samples' && m.resources !== undefined ? [m.resources] : []))

  it('adds cpuBusy to the host resources, read at each sample', async () => {
    let busy: number | undefined = 0.18
    const r = await run({ cpuBusy: () => busy })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(resourcesOf(r).length).toBeGreaterThan(0)
    })
    expect(resourcesOf(r)[0]).toEqual({ sampledAt: NOW.getTime(), cpuUtilization: 0.25, cpuCount: 10, availableMemoryBytes: 8, totalMemoryBytes: 16, cpuBusy: 0.18 })
    busy = 0.6
    await r.agent.sampleNow()
    await vi.waitFor(() => expect(resourcesOf(r).at(-1)?.cpuBusy).toBe(0.6))
  })

  it('sends no cpuBusy while the sampler has no reading yet', async () => {
    const r = await run({ cpuBusy: () => undefined })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(resourcesOf(r).length).toBeGreaterThan(0)
    })
    expect('cpuBusy' in (resourcesOf(r)[0] ?? {})).toBe(false)
  })
})

describe('agent resources samples carry macOS memory pressure (docketship#3020)', () => {
  const resourcesOf = (r: Awaited<ReturnType<typeof run>>) => r.samples().flatMap((m) => (m.kind === 'samples' && m.resources !== undefined ? [m.resources] : []))

  it('adds memoryPressure to the host resources, read at each sample', async () => {
    let level: 'normal' | 'warn' | 'critical' | undefined = 'normal'
    const r = await run({ memoryPressure: async () => level })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(resourcesOf(r).length).toBeGreaterThan(0)
    })
    expect(resourcesOf(r)[0]).toEqual({ sampledAt: NOW.getTime(), cpuUtilization: 0.25, cpuCount: 10, availableMemoryBytes: 8, totalMemoryBytes: 16, memoryPressure: 'normal' })
    level = 'warn'
    await r.agent.sampleNow()
    await vi.waitFor(() => expect(resourcesOf(r).at(-1)?.memoryPressure).toBe('warn'))
  })

  it('sends no memoryPressure when the host has no such reading', async () => {
    const r = await run({ memoryPressure: async () => undefined })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(resourcesOf(r).length).toBeGreaterThan(0)
    })
    expect('memoryPressure' in (resourcesOf(r)[0] ?? {})).toBe(false)
  })
})

describe('agent account samples (#3448)', () => {
  const providers = [
    { instanceId: 'claudeAgent', driver: 'claudeAgent', auth: { status: 'authenticated', email: 'me@example.com', workspaceId: 'ws-1', type: 'Claude Team' }, usageLimits: { checkedAt: '2026-11-07T11:59:00.000Z', windows: [{ id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: 12, resetsAt: '2026-11-14T12:00:00.000Z' }] } },
    { instanceId: 'claudeAgent_jv2', driver: 'claudeAgent', auth: { status: 'unauthenticated' }, message: 'Not signed in as me@example.com' },
  ]
  const accountsOf = (r: Awaited<ReturnType<typeof run>>) => r.samples().filter((m) => m.kind === 'samples' && m.accounts !== undefined)

  it('sends T3\'s Claude instances as accounts keyed with the hub\'s salt, and the unauthenticated one as a sign-in problem, with no email in the message', async () => {
    const r = await run({ t3Providers: async () => ({ providers }), identityKey: (email, workspaceId, hubSalt) => identityKeyOf(email, workspaceId, hubSalt ?? 'install-salt'), welcomeSalt: 'hub-salt' })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(accountsOf(r).length).toBeGreaterThan(0)
    })
    const sample = (accountsOf(r)[0] as { accounts: unknown }).accounts
    expect(sample).toEqual({
      at: NOW.toISOString(),
      machineId: 'machine-1',
      accounts: [{ instanceId: 'claudeAgent', accountKey: identityKeyOf('me@example.com', 'ws-1', 'hub-salt'), plan: 'Claude Team', checkedAt: '2026-11-07T11:59:00.000Z', windows: [{ name: '7d', usedPct: 12, resetAt: '2026-11-14T12:00:00.000Z' }] }],
      signInProblems: [{ instanceId: 'claudeAgent_jv2', message: 'Not signed in as [email]' }],
      providers: [],
    })
    expect(JSON.stringify(sample)).not.toContain('@')
  })

  it('sends no account sample when T3\'s config cannot be read, and warns', async () => {
    const r = await run({ t3Providers: async () => { throw new Error('connect ECONNREFUSED') }, identityKey: (email, workspaceId) => identityKeyOf(email, workspaceId, 's') })
    await vi.waitFor(async () => {
      await r.agent.sampleNow()
      expect(r.log.some((l) => /account sample failed: connect ECONNREFUSED/.test(l))).toBe(true)
    })
    expect(accountsOf(r)).toEqual([])
  })
})

describe('cswapListIfPresent', () => {
  it('answers null for a program that does not exist, rethrows any other failure, and passes the text through', async () => {
    expect(await cswapListIfPresent(async () => { throw new RunError('spawn claude-swap ENOENT', { stdout: '', stderr: '', code: 'ENOENT', killed: false, signal: null }) })).toBeNull()
    await expect(cswapListIfPresent(async () => { throw new RunError('failed', { stdout: '', stderr: '', code: 1, killed: false, signal: null }) })).rejects.toThrow('failed')
    expect(await cswapListIfPresent(async () => 'Accounts:')).toBe('Accounts:')
  })
})

describe('agent OpenRouter samples (#3460)', () => {
  it('reports the machine\'s OpenRouter key as a salted hash with the week\'s spend, and nothing of the key\'s identity', async () => {
    const samplers = createSamplers({
      host: 'machine-1',
      now: () => NOW,
      warn: () => undefined,
      openRouterKey: async () => ({ keyId: 'my-key|ws-or', spendUsd: 7.5, remainingUsd: 42.5, resetsAt: '2026-11-16T00:00:00.000Z' }),
      openRouterKeyHash: (keyIdentity, hubSalt) => openRouterKeyOf(keyIdentity, hubSalt ?? 'install-salt'),
    })
    const sample = await samplers.openrouter?.('hub-salt')
    expect(sample).toEqual({ at: NOW.toISOString(), machineId: 'machine-1', keys: [{ accountKey: openRouterKeyOf('my-key|ws-or', 'hub-salt'), spendUsd: 7.5, remainingUsd: 42.5, resetsAt: '2026-11-16T00:00:00.000Z' }] })
    expect(JSON.stringify(sample)).not.toContain('my-key')
  })

  it('sends no sample when the machine has no key, or the key reports no week, and warns when the read fails', async () => {
    const warned: string[] = []
    const none = createSamplers({ host: 'machine-1', now: () => NOW, warn: (m) => warned.push(m), openRouterKey: async () => null, openRouterKeyHash: (k, s) => openRouterKeyOf(k, s ?? 'x') })
    expect(await none.openrouter?.('s')).toBeUndefined()
    const failing = createSamplers({ host: 'machine-1', now: () => NOW, warn: (m) => warned.push(m), openRouterKey: async () => { throw new Error('openrouter /key answered 401') }, openRouterKeyHash: (k, s) => openRouterKeyOf(k, s ?? 'x') })
    expect(await failing.openrouter?.('s')).toBeUndefined()
    expect(warned.some((l) => /openrouter sample failed: openrouter \/key answered 401/.test(l))).toBe(true)
  })
})

describe('agent Antigravity samples', () => {
  const AGY_JSON = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.99, reset_time: '2026-11-14T12:00:00Z' }] },
          { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
        ],
      },
    },
  })

  it('reports both Antigravity quota groups keyed with the hub salt', async () => {
    const samplers = createSamplers({
      host: 'machine-1',
      now: () => NOW,
      warn: () => undefined,
      agyUsage: async () => AGY_JSON,
      antigravityKey: (groupId, hubSalt) => antigravityKeyOf(groupId, hubSalt ?? 'install-salt'),
    })
    const sample = await samplers.antigravity?.('hub-salt')
    expect(sample).toEqual({
      at: NOW.toISOString(),
      machineId: 'machine-1',
      groups: [
        { accountKey: antigravityKeyOf('gemini', 'hub-salt'), groupId: 'gemini', label: 'Agy Gemini', windows: [{ name: '7d', usedPct: 1, resetAt: '2026-11-14T12:00:00Z' }] },
        { accountKey: antigravityKeyOf('3p', 'hub-salt'), groupId: '3p', label: 'Agy 3P', windows: [{ name: '7d', usedPct: 0, resetAt: null }] },
      ],
    })
  })

  it('returns undefined silently when agy is absent, and warns when agy fails', async () => {
    const warned: string[] = []
    const absent = createSamplers({ host: 'machine-1', now: () => NOW, warn: (m) => warned.push(m), agyUsage: async () => null, antigravityKey: (g, s) => antigravityKeyOf(g, s ?? 'x') })
    expect(await absent.antigravity?.('s')).toBeUndefined()
    expect(warned).toEqual([])
    const failing = createSamplers({ host: 'machine-1', now: () => NOW, warn: (m) => warned.push(m), agyUsage: async () => { throw new Error('agy exited 1') }, antigravityKey: (g, s) => antigravityKeyOf(g, s ?? 'x') })
    expect(await failing.antigravity?.('s')).toBeUndefined()
    expect(warned.some((l) => /antigravity sample failed: agy exited 1/.test(l))).toBe(true)
  })
})

describe('accounts sampler fallback when T3 omits auth.workspaceId', () => {
  it('uses workspaceIdOf so authenticated Claude accounts with omitted workspaceId still report fresh windows', async () => {
    const samplers = createSamplers({
      host: 'machine-1',
      now: () => NOW,
      warn: () => undefined,
      t3Providers: async () => ({
        providers: [
          {
            instanceId: 'claudeAgent',
            driver: 'claudeAgent',
            auth: { status: 'authenticated', email: 'me@example.com', type: 'Claude Team' },
            usageLimits: { checkedAt: NOW.toISOString(), windows: [{ id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: 46, resetsAt: '2026-11-14T20:00:00.000Z' }] },
          },
        ],
      }),
      identityKey: (email, ws, salt) => identityKeyOf(email, ws, salt ?? 'install-salt'),
      workspaceIdOf: (id) => (id === 'claudeAgent' ? 'org-uuid-1' : undefined),
    })
    const sample = await samplers.accounts?.('hub-salt')
    expect(sample?.signInProblems).toEqual([])
    expect(sample?.accounts).toHaveLength(1)
    expect(sample?.accounts[0]?.accountKey).toBe(identityKeyOf('me@example.com', 'org-uuid-1', 'hub-salt'))
    expect(sample?.accounts[0]?.windows).toEqual([{ name: '7d', usedPct: 46, resetAt: '2026-11-14T20:00:00.000Z' }])
  })
})
