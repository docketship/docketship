// #3448: T3's provider snapshot becomes accounts by signed-in identity. The agent keys each authenticated Claude instance by `identityKeyOf(email, workspaceId, salt)` and lists an
// unauthenticated one as a sign-in problem; the hub merges every machine's report by that key and keeps the newest reading.
import { readFileSync } from 'node:fs'
import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import { ServerConfigUsage } from '../../src/t3/rpc.js'
import { identityKeyOf } from '../../src/tokens/account-key.js'
import { accountsSampleOf, createT3UsageProvider, signInProblemsOf, type AccountsSample } from '../../src/usage/t3-provider.js'

const FIXTURE_URL = new URL('../fixtures/t3-get-config-usage.json', import.meta.url)
const recorded = Schema.decodeUnknownSync(ServerConfigUsage)(JSON.parse(readFileSync(FIXTURE_URL, 'utf8')))
const AT = new Date('2026-11-13T13:20:00.000Z')
const key = (email: string, workspaceId: string): string => identityKeyOf(email, workspaceId, 'salt-a')

const sample = (providers: Parameters<typeof accountsSampleOf>[0]['providers'], machineId = 'machine-a'): AccountsSample =>
  accountsSampleOf({ providers, machineId, at: AT, identityKey: (email, workspaceId) => key(email, workspaceId) })

const claude = (instanceId: string, email: string, workspaceId: string, extra: { type?: string; checkedAt?: string; used7d?: number } = {}) => ({
  instanceId,
  driver: 'claudeAgent',
  auth: { status: 'authenticated', email, workspaceId, type: extra.type ?? 'Claude Team' },
  ...(extra.checkedAt === undefined ? {} : { usageLimits: { checkedAt: extra.checkedAt, windows: [{ id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: extra.used7d ?? 10, resetsAt: '2026-11-19T20:00:00.000Z' }] } }),
})

describe('identityKeyOf', () => {
  it('is 16 hex characters, the same for one email and workspace (any case) and different for another workspace, email or salt', () => {
    expect(key('Me@Example.com', 'ws-1')).toMatch(/^[0-9a-f]{16}$/)
    expect(key(' me@example.com ', 'ws-1')).toBe(key('Me@Example.com', 'ws-1'))
    expect(key('me@example.com', 'ws-2')).not.toBe(key('me@example.com', 'ws-1'))
    expect(key('you@example.com', 'ws-1')).not.toBe(key('me@example.com', 'ws-1'))
    expect(identityKeyOf('me@example.com', 'ws-1', 'salt-b')).not.toBe(key('me@example.com', 'ws-1'))
  })
})

describe('accountsSampleOf (the agent)', () => {
  it('turns each authenticated Claude instance of the recorded snapshot into an account keyed by identity, with its plan and windows', () => {
    const out = sample(recorded.providers)
    expect(out.machineId).toBe('machine-a')
    expect(out.accounts.map((a) => [a.instanceId, a.accountKey, a.plan])).toEqual([
      ['claudeAgent_work', key('work@example.com', 'ws-work'), 'Claude Team'],
      ['claudeAgent_2', key('personal@example.com', 'ws-personal'), 'Claude Ultra'],
    ])
    expect(out.accounts[0]?.checkedAt).toBe('2026-11-13T13:19:42.994Z')
    expect(out.accounts[0]?.windows).toEqual([
      { name: '5h', usedPct: 9, resetAt: '2026-11-13T15:50:00.274Z' },
      { name: '7d', usedPct: 15, resetAt: '2026-11-19T20:00:00.274Z' },
      { name: '7d-model', label: 'Weekly · Fable', usedPct: 0, resetAt: '2026-11-19T20:00:00.000Z' },
    ])
    expect(out.accounts[1]).toMatchObject({ checkedAt: null, windows: [] })
  })

  it('lists an unauthenticated instance as a sign-in problem with T3\'s message, and in no account', () => {
    const out = sample(recorded.providers)
    expect(out.signInProblems).toEqual([{ instanceId: 'claudeAgent_jv2', message: 'Not signed in. Run claude auth login as [email]' }])
    expect(out.accounts.map((a) => a.instanceId)).not.toContain('claudeAgent_jv2')
  })

  it('ignores a provider whose driver is not claudeAgent', () => {
    expect(sample([{ instanceId: 'codex', driver: 'codex', auth: { status: 'authenticated', email: 'x@example.com', workspaceId: 'w' } }])).toMatchObject({ accounts: [], signInProblems: [] })
  })

  it('reports an authenticated instance with no email as a problem, since it has no identity to key', () => {
    const out = sample([{ instanceId: 'claudeAgent_x', driver: 'claudeAgent', auth: { status: 'authenticated' } }])
    expect(out.accounts).toEqual([])
    expect(out.signInProblems).toEqual([{ instanceId: 'claudeAgent_x', message: null }])
  })

  it('keeps an authenticated instance when T3 omits auth.workspaceId, using workspaceIdOf first so existing hub keys survive', () => {
    const provider = {
      instanceId: 'claudeAgent_work',
      driver: 'claudeAgent',
      auth: { status: 'authenticated', email: 'work@example.com', type: 'Claude Team' },
      usageLimits: { checkedAt: '2026-12-05T21:46:24.000Z', windows: [{ id: 'seven_day', kind: 'weekly', label: 'Weekly', usedPercent: 46, resetsAt: '2026-12-10T20:00:00.000Z' }] },
    }
    const withLookup = accountsSampleOf({
      providers: [provider],
      machineId: 'machine-a',
      at: AT,
      identityKey: (email, workspaceId) => key(email, workspaceId),
      workspaceIdOf: (id) => (id === 'claudeAgent_work' ? 'ws-work' : undefined),
    })
    expect(withLookup.signInProblems).toEqual([])
    expect(withLookup.accounts).toHaveLength(1)
    expect(withLookup.accounts[0]?.accountKey).toBe(key('work@example.com', 'ws-work'))
    expect(withLookup.accounts[0]?.windows).toEqual([{ name: '7d', usedPct: 46, resetAt: '2026-12-10T20:00:00.000Z' }])

    // Even without workspaceIdOf (e.g. missing .claude.json), falls back to auth.type rather than dropping readings.
    const fallback = sample([provider])
    expect(fallback.signInProblems).toEqual([])
    expect(fallback.accounts).toHaveLength(1)
    expect(fallback.accounts[0]?.accountKey).toBe(key('work@example.com', 'Claude Team'))
  })

  it('puts no @ in any field of the sample, including a T3 message that names the email', () => {
    expect(JSON.stringify(sample(recorded.providers))).not.toContain('@')
  })

  it('one email in two workspaces gives two account keys; two instances of one email and workspace give one', () => {
    const out = sample([claude('claudeAgent', 'me@example.com', 'ws-1'), claude('claudeAgent_2', 'me@example.com', 'ws-2'), claude('claudeAgent_3', 'me@example.com', 'ws-1')])
    expect(new Set(out.accounts.map((a) => a.accountKey)).size).toBe(2)
    expect(out.accounts[0]?.accountKey).toBe(out.accounts[2]?.accountKey)
  })
})

describe('createT3UsageProvider (the hub)', () => {
  const reports = (...entries: Array<[string, AccountsSample]>): ReadonlyMap<string, AccountsSample> => new Map(entries)

  it('merges the same account read on two machines into one account holding the newer reading, and records both sources', async () => {
    const older = sample([claude('claudeAgent', 'me@example.com', 'ws-1', { checkedAt: '2026-11-13T13:00:00.000Z', used7d: 10 })], 'machine-a')
    const newer = sample([claude('claudeAgent_b', 'me@example.com', 'ws-1', { checkedAt: '2026-11-13T13:10:00.000Z', used7d: 12 })], 'machine-b')
    const accounts = await createT3UsageProvider({ reports: () => reports(['machine-a', older], ['machine-b', newer]) }).sample()
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.key).toBe(key('me@example.com', 'ws-1'))
    expect(accounts[0]?.windows).toEqual([{ name: '7d', usedPct: 12, resetAt: '2026-11-19T20:00:00.000Z' }])
    expect(accounts[0]?.sources).toEqual([{ machineId: 'machine-b', instanceId: 'claudeAgent_b' }, { machineId: 'machine-a', instanceId: 'claudeAgent' }])
  })

  it('keeps one account per workspace when the email is the same', async () => {
    const one = sample([claude('claudeAgent', 'me@example.com', 'ws-1', { checkedAt: '2026-11-13T13:00:00.000Z' }), claude('claudeAgent_2', 'me@example.com', 'ws-2', { checkedAt: '2026-11-13T13:00:00.000Z' })])
    expect(await createT3UsageProvider({ reports: () => reports(['machine-a', one]) }).sample()).toHaveLength(2)
  })

  it('labels an account by its alias, else `<plan> account <n>` with n counting accounts of that plan in key order', async () => {
    const two = sample([claude('a', 'a@example.com', 'w', { type: 'Claude Ultra' }), claude('b', 'b@example.com', 'w', { type: 'Claude Ultra' }), claude('c', 'c@example.com', 'w', { type: 'Claude Team' })])
    const aliases = { [key('c@example.com', 'w')]: 'Team' }
    const labels = (await createT3UsageProvider({ reports: () => reports(['machine-a', two]), aliases }).sample()).map((a) => a.label).sort()
    expect(labels).toEqual(['Team', 'Ultra account 1', 'Ultra account 2'])
  })

  it('carries no @ in any account', async () => {
    const accounts = await createT3UsageProvider({ reports: () => reports(['machine-a', sample(recorded.providers)]) }).sample()
    expect(JSON.stringify(accounts)).not.toContain('@')
  })

  it('returns no account when no machine has reported', async () => {
    expect(await createT3UsageProvider({ reports: () => reports() }).sample()).toEqual([])
  })
})

describe('signInProblemsOf', () => {
  it('lists each machine\'s problems as machine and instance id with T3\'s message', () => {
    const problems = signInProblemsOf(new Map([['machine-a', sample(recorded.providers)]]))
    expect(problems).toEqual([{ machineId: 'machine-a', instanceId: 'claudeAgent_jv2', message: 'Not signed in. Run claude auth login as [email]' }])
  })
})

describe('ServerConfigUsage', () => {
  it('decodes the recorded server.getConfig fixture and keeps each window and each auth field the provider reads', () => {
    expect(recorded.providers.map((p) => p.instanceId)).toEqual(['claudeAgent_work', 'claudeAgent_2', 'claudeAgent_jv2', 'codex'])
    expect(recorded.providers[0]?.usageLimits?.windows.map((w) => w.id)).toEqual(['five_hour', 'seven_day', 'seven_day_fable'])
    expect(recorded.providers[0]?.auth).toMatchObject({ status: 'authenticated', email: 'work@example.com', workspaceId: 'ws-work', type: 'Claude Team' })
    expect(recorded.providers[2]?.message).toContain('Not signed in')
  })
})

// The owner, 2026-11-25: Runway shows every source T3 runs. The agent reports each enabled provider besides the Claude logins, with T3's status, so none drops out unseen.
describe('accountsSampleOf providers', () => {
  it('lists each enabled provider that is no Claude login, with its status and message, and skips a disabled one', () => {
    const got = sample([
      claude('claudeAgent', 'me@example.com', 'ws-1'),
      { instanceId: 'opencode', driver: 'opencode', displayName: 'OpenCode', enabled: true, status: 'ready', auth: { status: 'authenticated' }, message: 'OpenCode 2.4.1 lists 64 models.' },
      { instanceId: 'cursor', driver: 'cursor', enabled: true, status: 'error', auth: { status: 'unknown' }, message: 'Cursor sign-in for me@example.com expired' },
      { instanceId: 'codex', driver: 'codex', enabled: false, status: 'disabled', auth: { status: 'unknown' }, message: 'Codex is disabled in T3 Code settings.' },
    ])
    expect(got.providers).toEqual([
      { instanceId: 'opencode', driver: 'opencode', name: 'OpenCode', status: 'ready', message: 'OpenCode 2.4.1 lists 64 models.' },
      { instanceId: 'cursor', driver: 'cursor', name: 'cursor', status: 'error', message: 'Cursor sign-in for [email] expired' },
    ])
  })
})
