// #2364: the hub stores the samples its agents send (the shared `activity` stream as the bridge writes it, and #3314's per-account `usage-readings` store) and serves the wall frame's
// reads (`/api/frame/supply`, `/api/frame/tokens`, `/api/frame/closes`, `/api/limits/usage`, `/api/system/activity`) and its one write (`POST /api/limits:autostart`) in the bridge's shapes.
import { readFileSync } from 'node:fs'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { LOG_FROM_START } from '../../../src/state/state-store.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorIssue, MirrorMeta } from '../../../src/github-mirror/types.js'
import { parseCswapList } from '../../../src/tokens/cswap-parse.js'
import { pooledSeries } from '../../../src/usage/pooled.js'
import { createUsageStore } from '../../../src/usage/store.js'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const TOKEN = 'test-token'
const REPO = 'acme/app'
const NOW = '2026-11-07T12:00:00.000Z'
const HOUR = 3_600_000
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const CSWAP = readFileSync(new URL('../../fixtures/cswap-list.txt', import.meta.url), 'utf8')

const hubs: RunningHub[] = []
const sockets: WebSocket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  for (const hub of hubs.splice(0)) await hub.stop()
})

const story = (number: number, over: Partial<MirrorIssue> = {}): MirrorIssue => ({
  number, title: `Story ${number}`, state: 'open', stateReason: null, body: '## Done when\n- [ ] it works\n\n## Won\'t\n- Anything else.\n',
  url: `https://github.com/${REPO}/issues/${number}`, updatedAt: '2026-11-06T08:00:00Z', createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story' }, { name: 'approved' }], comments: [], parent: { number: 1, state: 'open', labels: ['epic'] }, ...over,
})

async function startHub(over: { allowCommands?: boolean; writeSamples?: boolean; log?: (line: string) => void; usageAliases?: Record<string, string>; seed?: (raw: ReturnType<typeof createMemoryStateStore>) => Promise<void> } = {}) {
  const raw = createMemoryStateStore()
  await over.seed?.(raw)
  const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
  const issues = [
    story(10, { state: 'closed', stateReason: 'completed', closedAt: new Date(Date.parse(NOW) - 2 * HOUR).toISOString() }),
    story(11, { state: 'closed', stateReason: 'completed', closedAt: new Date(Date.parse(NOW) - 3 * 24 * HOUR).toISOString() }),
    story(12, { state: 'closed', stateReason: 'completed', closedAt: new Date(Date.parse(NOW) - 20 * 24 * HOUR).toISOString() }),
    story(13, { state: 'closed', stateReason: 'not_planned', closedAt: new Date(Date.parse(NOW) - 1 * HOUR).toISOString() }),
    story(14),
  ]
  await mirror.saveIssues(REPO, issues, issues.map((i) => i.number), [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null } satisfies MirrorMeta)
  const hub = await startHubServer({
    port: 0, token: TOKEN, version: 'test', store: raw, repos: () => [REPO], log: over.log ?? (() => undefined), ledgerPollMs: 20, allowCommands: over.allowCommands ?? true, writeSamples: over.writeSamples ?? true,
    ...(over.usageAliases === undefined ? {} : { usageAliases: over.usageAliases }),
    now: () => Date.parse(NOW), rows: { now: () => new Date(NOW) },
    launch: { defaultMachine: 'alpha', config: { default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' }, projects: {}, providers: [], maxThreads: 4 } },
  } as Parameters<typeof startHubServer>[0])
  hubs.push(hub)
  return { hub, raw }
}

/** An agent on the real link: says hello with `welcome`, waits for the welcome, and returns a sender for `samples`. */
async function connectAgent(hub: RunningHub, machineId = 'alpha') {
  const socket = new WebSocket(`${hub.url.replace('http', 'ws')}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  const got: Array<Record<string, unknown>> = []
  socket.on('message', (data) => got.push(JSON.parse(String(data)) as Record<string, unknown>))
  await new Promise((resolve) => socket.once('open', resolve))
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId, agentVersion: '0', t3EnvironmentId: null, bootId: `boot-${machineId}`, lastSeq: 0, commandKinds: ['welcome'] }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [] }))
  for (let i = 0; i < 100 && !got.some((m) => m.kind === 'welcome'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  return { got, send: (message: Record<string, unknown>) => socket.send(JSON.stringify({ v: 1, ...message })) }
}

const get = (hub: RunningHub, path: string) => fetch(`${hub.url}${path}`, { headers: auth })
const post = (hub: RunningHub, path: string, body: unknown) => fetch(`${hub.url}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })
const until = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 150; i += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition not met in 3 s')
}

describe('the hub accepts samples and serves the frame endpoints (#2364)', () => {
  it('lists samples among the messages the welcome accepts', async () => {
    const { hub } = await startHub()
    const agent = await connectAgent(hub)
    expect(agent.got).toContainEqual(expect.objectContaining({ v: 1, kind: 'welcome', accepts: ['launch-progress', 'samples'] }))
  })

  /** #3448: one T3 account as an agent reports it. Keys are 16 hex characters, as `identityKeyOf` gives. */
  const t3Account = (accountKey: string, instanceId: string, fiveHourUsedPct: number, at: string) => ({
    instanceId, accountKey, plan: 'Claude Team', checkedAt: at, windows: [{ name: '5h', usedPct: fiveHourUsedPct, resetAt: null }, { name: '7d', usedPct: 10, resetAt: null }],
  })
  const accountsReport = (at: string, machineId: string, ...accounts: Array<ReturnType<typeof t3Account>>) => ({ at, machineId, accounts, signInProblems: [] })
  const K1 = 'aaaaaaaaaaaaaaa1'
  const K2 = 'aaaaaaaaaaaaaaa2'

  it('GET /api/frame/tokens answers 503 before a token sample, then the outlook; the pooled series is derived from the T3 accounts in the per-account store (#3448), not written to frame:token-samples', async () => {
    const { hub, raw } = await startHub()
    expect((await get(hub, '/api/frame/tokens')).status).toBe(503)
    const agent = await connectAgent(hub)
    const accounts = parseCswapList(CSWAP, new Date(NOW))
    agent.send({ kind: 'samples', tokens: { at: NOW, accounts } })
    await until(async () => (await get(hub, '/api/frame/tokens')).status === 200)
    const body = (await (await get(hub, '/api/frame/tokens')).json()) as { accounts: Array<{ label: string; leftPct: number | null }>; burnPctPerH: number | null; sevenDayWarning: boolean }
    expect(body.accounts.map((a) => a.label)).toEqual(['Account 1', 'Account 2', 'Account 3'])
    expect(body.burnPctPerH).toBeNull()
    expect(JSON.stringify(body)).not.toMatch(/@|Example Org/)
    expect(await raw.get('frame:token-samples')).toBeUndefined()
    // A cswap report feeds the frame's account list only; the usage store holds T3 accounts.
    expect(await raw.getAllRecords('usage-readings')).toEqual({})
    agent.send({ kind: 'samples', accounts: accountsReport(NOW, 'alpha', t3Account(K1, 'claudeAgent', 40, NOW)) })
    await until(async () => Object.keys(await raw.getAllRecords('usage-readings')).length === 1)
    // A second report 30 minutes later with less headroom gives a burn rate: 10 points over half an hour.
    const later = new Date(Date.parse(NOW) + 30 * 60_000).toISOString()
    agent.send({ kind: 'samples', accounts: accountsReport(later, 'alpha', t3Account(K1, 'claudeAgent', 50, later)) })
    await until(async () => ((await (await get(hub, '/api/frame/tokens')).json()) as { burnPctPerH: number | null }).burnPctPerH !== null)
    expect(((await (await get(hub, '/api/frame/tokens')).json()) as { burnPctPerH: number | null }).burnPctPerH).toBe(20)
  })

  it('stores one point per account for two identical reports five minutes apart, and a second point for the account whose reading changed (#3314)', async () => {
    const { hub, raw } = await startHub()
    const agent = await connectAgent(hub)
    const at = (min: number) => new Date(Date.parse(NOW) + min * 60_000).toISOString()
    const report = (min: number, used2: number) => accountsReport(at(min), 'alpha', t3Account(K1, 'claudeAgent', 40, at(min)), t3Account(K2, 'claudeAgent_2', used2, at(min)))
    const points = async (key: string) => ((await raw.getAllRecords('usage-readings'))[key] as { points: unknown[] }).points.length
    agent.send({ kind: 'samples', accounts: report(0, 45) })
    agent.send({ kind: 'samples', accounts: report(5, 45) })
    await until(async () => ((await raw.getAllRecords('usage-readings'))[K2] as { points: Array<{ lastAt: number }> } | undefined)?.points[0]?.lastAt === Date.parse(at(5)))
    expect([await points(K1), await points(K2)]).toEqual([1, 1])
    agent.send({ kind: 'samples', accounts: report(10, 55) })
    await until(async () => (await points(K2)) === 2)
    expect(await points(K1)).toBe(1)
  })

  it('names an account by the hub\'s usage.aliases entry in the stored readings, and keeps the alias out of the frame\'s labels (#3314)', async () => {
    const { hub, raw } = await startHub({ usageAliases: { [K2]: 'Work' } })
    const agent = await connectAgent(hub)
    agent.send({ kind: 'samples', tokens: { at: NOW, accounts: parseCswapList(CSWAP, new Date(NOW)) } })
    agent.send({ kind: 'samples', accounts: accountsReport(NOW, 'alpha', t3Account(K1, 'claudeAgent', 40, NOW), t3Account(K2, 'claudeAgent_2', 45, NOW)) })
    await until(async () => Object.keys(await raw.getAllRecords('usage-readings')).length === 2)
    const stored = await raw.getAllRecords('usage-readings')
    expect(Object.entries(stored).map(([key, r]) => [key, (r as { label: string }).label])).toEqual([[K1, 'Team account 1'], [K2, 'Work']])
    await until(async () => (await get(hub, '/api/frame/tokens')).status === 200)
    expect(((await (await get(hub, '/api/frame/tokens')).json()) as { accounts: Array<{ label: string }> }).accounts.map((a) => a.label)).toEqual(['Account 1', 'Account 2', 'Account 3'])
  })

  it('a hub no agent has reported to logs one usage line about its legacy accounts and one about its readings, and answers /api/frame/tokens 503 as before (#3314, #3448)', async () => {
    const lines: string[] = []
    const { hub, raw } = await startHub({ log: (line) => lines.push(line) })
    expect((await get(hub, '/api/frame/tokens')).status).toBe(503)
    expect((await get(hub, '/api/frame/tokens')).status).toBe(503)
    await until(async () => lines.filter((l) => l.startsWith('usage:')).length >= 2)
    expect(lines.filter((l) => l.startsWith('usage:'))).toEqual([expect.stringMatching(/^usage: dropped 0 stored Claude account/), expect.stringMatching(/no usage provider holds an account reading/)])
    expect(await raw.getAllRecords('usage-readings')).toEqual({})
  })

  // #3313: the hub keeps one reading per account key, the newest wins, and an account seen from two machines is one account.
  const keyed = (key: string, index: number, fiveHourUsedPct: number, over: Record<string, unknown> = {}) => ({ key, index, fiveHourUsedPct, sevenDayUsedPct: 10, resetAt: null, needsLogin: false, lastSeenAt: null, sevenDayResetAt: null, models: [], ...over })
  const tokenAccounts = async (hub: RunningHub) => ((await (await get(hub, '/api/frame/tokens')).json()) as { accounts: Array<{ label: string; leftPct: number | null }> }).accounts

  it('GET /api/frame/tokens lists one account when two agents report the same key five seconds apart, with the newest reading', async () => {
    const { hub } = await startHub()
    const alpha = await connectAgent(hub, 'alpha')
    const beta = await connectAgent(hub, 'beta')
    const t = Date.parse(NOW)
    alpha.send({ kind: 'samples', tokens: { at: new Date(t).toISOString(), machineId: 'alpha', accounts: [keyed('k-one', 1, 40)] } })
    await until(async () => (await get(hub, '/api/frame/tokens')).status === 200)
    beta.send({ kind: 'samples', tokens: { at: new Date(t + 5_000).toISOString(), machineId: 'beta', accounts: [keyed('k-one', 2, 60)] } })
    await until(async () => (await tokenAccounts(hub))[0]?.leftPct === 40)
    expect(await tokenAccounts(hub)).toEqual([{ label: 'Account 2', leftPct: 40, resetAt: null, lastSeenMin: null }])
  })

  it('keeps the newer reading when an older one arrives later', async () => {
    const { hub } = await startHub()
    const alpha = await connectAgent(hub, 'alpha')
    const beta = await connectAgent(hub, 'beta')
    const t = Date.parse(NOW)
    beta.send({ kind: 'samples', tokens: { at: new Date(t + 5_000).toISOString(), machineId: 'beta', accounts: [keyed('k-one', 1, 60)] } })
    await until(async () => (await get(hub, '/api/frame/tokens')).status === 200)
    // The older k-one reading and a k-two reading ride one message; k-two showing proves the message was applied.
    alpha.send({ kind: 'samples', tokens: { at: new Date(t).toISOString(), machineId: 'alpha', accounts: [keyed('k-one', 1, 40), keyed('k-two', 2, 20)] } })
    await until(async () => (await tokenAccounts(hub)).length === 2)
    expect((await tokenAccounts(hub)).map((a) => a.leftPct)).toEqual([40, 80])
  })

  it('lists two accounts for two keys, numbering them 1 and 2 when two machines both call theirs Account 1', async () => {
    const { hub } = await startHub()
    const alpha = await connectAgent(hub, 'alpha')
    const beta = await connectAgent(hub, 'beta')
    const t = Date.parse(NOW)
    alpha.send({ kind: 'samples', tokens: { at: new Date(t).toISOString(), machineId: 'alpha', accounts: [keyed('k-one', 1, 40)] } })
    beta.send({ kind: 'samples', tokens: { at: new Date(t + 5_000).toISOString(), machineId: 'beta', accounts: [keyed('k-two', 1, 70)] } })
    await until(async () => (await tokenAccounts(hub)).length === 2)
    expect((await tokenAccounts(hub)).map((a) => [a.label, a.leftPct])).toEqual([['Account 1', 60], ['Account 2', 30]])
  })

  it('pools the stored headroom sample over the merged accounts, counting a shared account once', async () => {
    const { hub, raw } = await startHub()
    const alpha = await connectAgent(hub, 'alpha')
    const beta = await connectAgent(hub, 'beta')
    const t = Date.parse(NOW)
    const at = (ms: number) => new Date(t + ms).toISOString()
    alpha.send({ kind: 'samples', accounts: accountsReport(at(0), 'alpha', t3Account(K1, 'claudeAgent', 40, at(0)), t3Account(K2, 'claudeAgent_2', 70, at(0))) })
    await until(async () => Object.keys(await raw.getAllRecords('usage-readings')).length === 2)
    beta.send({ kind: 'samples', accounts: accountsReport(at(5_000), 'beta', t3Account(K1, 'claudeAgent', 50, at(5_000))) })
    await until(async () => ((await raw.getAllRecords('usage-readings'))[K1] as { points: unknown[] }).points.length === 2)
    // alpha's second account (30 left) stays; the shared account is beta's newer reading (50 left). The pooled series is derived from the stored points (#3314).
    expect(pooledSeries(await createUsageStore(raw).read(), new Date(NOW), 3 * HOUR)).toEqual([{ at: NOW, pooled: 90 }, { at: at(5_000), pooled: 80 }])
  })

  it('drops an account a machine stops reporting, as the last report did before', async () => {
    const { hub } = await startHub()
    const alpha = await connectAgent(hub, 'alpha')
    const t = Date.parse(NOW)
    alpha.send({ kind: 'samples', tokens: { at: new Date(t).toISOString(), machineId: 'alpha', accounts: [keyed('k-one', 1, 40), keyed('k-two', 2, 70)] } })
    await until(async () => (await tokenAccounts(hub)).length === 2)
    alpha.send({ kind: 'samples', tokens: { at: new Date(t + 60_000).toISOString(), machineId: 'alpha', accounts: [keyed('k-one', 1, 40)] } })
    await until(async () => (await tokenAccounts(hub)).length === 1)
  })

  it('keys an account from an agent that sends no key by its machine and index, so two such machines stay two accounts', async () => {
    const { hub } = await startHub()
    const alpha = await connectAgent(hub, 'alpha')
    const beta = await connectAgent(hub, 'beta')
    const t = Date.parse(NOW)
    const { key: _a, ...old } = keyed('x', 1, 40)
    alpha.send({ kind: 'samples', tokens: { at: new Date(t).toISOString(), accounts: [old] } })
    beta.send({ kind: 'samples', tokens: { at: new Date(t + 5_000).toISOString(), accounts: [old] } })
    await until(async () => (await tokenAccounts(hub)).length === 2)
  })

  it('holds no `@` in the frame tokens body for keyed readings', async () => {
    const { hub } = await startHub()
    const alpha = await connectAgent(hub, 'alpha')
    alpha.send({ kind: 'samples', tokens: { at: NOW, machineId: 'alpha', accounts: [keyed('k-one', 1, 40)] } })
    await until(async () => (await get(hub, '/api/frame/tokens')).status === 200)
    expect(await (await get(hub, '/api/frame/tokens')).text()).not.toMatch(/@/)
  })

  it('GET /api/system/activity groups the appended entries by machine in the bridge\'s shape and names the connected machines as expected', async () => {
    const { hub, raw } = await startHub()
    const agent = await connectAgent(hub)
    const t = Date.parse(NOW)
    agent.send({ kind: 'samples', activity: { host: 'alpha', t, running: 3, opened: 1, closed: 0, paused: 0 } })
    agent.send({ kind: 'samples', activity: { host: 'alpha', t: t + 60_000, running: 2, opened: 0, closed: 1, paused: 1 } })
    await until(async () => (await raw.readAfter('activity', LOG_FROM_START)).length === 2)
    const body = (await (await get(hub, '/api/system/activity')).json()) as { machines: unknown[]; expected: string[] }
    expect(body).toEqual({
      machines: [{ host: 'alpha', points: [{ t, running: 3 }, { t: t + 60_000, running: 2 }], events: [{ t, kind: 'opened' }, { t: t + 60_000, kind: 'closed' }, { t: t + 60_000, kind: 'paused' }] }],
      expected: ['alpha'],
    })
  })

  it('without writeSamples an agent sample writes nothing to the shared activity log or frame:token-samples, and the endpoints answer from what the bridges wrote', async () => {
    const { hub, raw } = await startHub({ writeSamples: false })
    // A bridge's own entries, as it appends them.
    const t = Date.parse(NOW)
    await raw.append('activity', { host: 'beta', t, running: 2, opened: 0, closed: 0, paused: 0 })
    await raw.set('frame:token-samples', [{ at: new Date(t - 40 * 60_000).toISOString(), pooled: 175 }])
    const agent = await connectAgent(hub)
    agent.send({ kind: 'samples', activity: { host: 'alpha', t, running: 3, opened: 0, closed: 0, paused: 0 } })
    agent.send({ kind: 'samples', tokens: { at: NOW, accounts: parseCswapList(CSWAP, new Date(NOW)) } })
    await until(async () => (await get(hub, '/api/frame/tokens')).status === 200)
    expect(await raw.readAfter('activity', LOG_FROM_START)).toHaveLength(1)
    expect(await raw.get('frame:token-samples')).toEqual([{ at: new Date(t - 40 * 60_000).toISOString(), pooled: 175 }])
    const tokens = (await (await get(hub, '/api/frame/tokens')).json()) as { burnPctPerH: number | null; accounts: unknown[] }
    expect(tokens.accounts).toHaveLength(3)
    // The shared key holds one sample, so no burn rate yet; the agent's report supplies the accounts alone.
    expect(tokens.burnPctPerH).toBeNull()
    const activity = (await (await get(hub, '/api/system/activity')).json()) as { machines: Array<{ host: string }> }
    expect(activity.machines.map((m) => m.host)).toEqual(['beta'])
  })

  it('rejects a samples message of no sample and keeps the link up', async () => {
    const { hub, raw } = await startHub()
    const agent = await connectAgent(hub)
    agent.send({ kind: 'samples' })
    agent.send({ kind: 'samples', activity: { host: 'alpha', t: 1, running: 0, opened: 0, closed: 0, paused: 0 } })
    await until(async () => (await raw.readAfter('activity', LOG_FROM_START)).length === 1)
  })

  it('GET /api/frame/closes lists the completed story closes of the last 8 days, times only', async () => {
    const { hub } = await startHub()
    const res = await get(hub, '/api/frame/closes')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { closes: Array<{ closedAt: string }> }
    expect(body.closes.map((c) => c.closedAt).sort()).toEqual([new Date(Date.parse(NOW) - 3 * 24 * HOUR).toISOString(), new Date(Date.parse(NOW) - 2 * HOUR).toISOString()].sort())
    expect(JSON.stringify(body)).not.toMatch(/Story/)
  })

  it('GET /api/frame/supply answers the bridge\'s supply shape from the hub\'s rows', async () => {
    const { hub } = await startHub()
    const res = await get(hub, '/api/frame/supply')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ queue: 0, closesPerHour: 0.01, runwayH: 0, dryAt: NOW, autostartFull: false, startsToday: { auto: 0, manual: 0 } })
  })

  it('GET /api/limits/usage answers running, the hour\'s autostarts, the stored limits and the hub machine', async () => {
    const { hub } = await startHub()
    const res = await get(hub, '/api/limits/usage')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ running: 0, autostartsLastHour: 0, limits: {}, host: 'alpha' })
  })

  // docketship#3517: the usage body answers for any machine the hub lists, so the frame can read each machine's pause.
  it('GET /api/limits/usage?machine=beta answers beta\'s autostartPausedAt, and the hub machine\'s stays unpaused', async () => {
    const { hub } = await startHub()
    await connectAgent(hub, 'beta')
    expect(await (await get(hub, '/api/limits/usage?machine=beta')).json()).toEqual({ running: 0, autostartsLastHour: 0, limits: {}, host: 'beta' })
    await post(hub, '/api/limits:autostart', { scope: 'machine', machine: 'beta', paused: true })
    const beta = await get(hub, '/api/limits/usage?machine=BETA')
    expect(beta.status).toBe(200)
    expect(await beta.json()).toEqual({ running: 0, autostartsLastHour: 0, limits: { machine: { autostartPausedAt: NOW } }, host: 'beta' })
    expect(await (await get(hub, '/api/limits/usage')).json()).toEqual({ running: 0, autostartsLastHour: 0, limits: {}, host: 'alpha' })
    expect(await (await get(hub, '/api/limits/usage?machine=alpha')).json()).toEqual({ running: 0, autostartsLastHour: 0, limits: {}, host: 'alpha' })
  })

  it('GET /api/limits/usage answers 400 for a machine the hub does not list and for an empty machine', async () => {
    const { hub } = await startHub()
    const unknown = await get(hub, '/api/limits/usage?machine=gamma')
    expect(unknown.status).toBe(400)
    expect(await unknown.text()).toMatch(/gamma/)
    expect((await get(hub, '/api/limits/usage?machine=')).status).toBe(400)
  })

  it('POST /api/limits:autostart pauses and resumes the machine and the total in the shared prefs, and answers the usage body', async () => {
    const { hub, raw } = await startHub()
    const paused = await post(hub, '/api/limits:autostart', { scope: 'machine', paused: true })
    expect(paused.status).toBe(200)
    expect(await paused.json()).toEqual({ running: 0, autostartsLastHour: 0, limits: { machine: { autostartPausedAt: NOW } }, host: 'alpha' })
    expect(await raw.getRecords('prefs', ['settings:thread-limits:alpha'])).toEqual({ 'settings:thread-limits:alpha': { value: JSON.stringify({ autostartPausedAt: NOW }) } })
    expect((await raw.readAfter('prefs:changes', LOG_FROM_START)).map((e) => e.entry)).toEqual([{ key: 'settings:thread-limits:alpha' }])

    const total = await post(hub, '/api/limits:autostart', { scope: 'total', paused: true })
    expect(((await total.json()) as { limits: unknown }).limits).toEqual({ machine: { autostartPausedAt: NOW }, total: { autostartPausedAt: NOW } })
    expect(await raw.getRecords('prefs', ['settings:thread-limits'])).toEqual({ 'settings:thread-limits': { value: JSON.stringify({ total: { autostartPausedAt: NOW } }) } })

    await post(hub, '/api/limits:autostart', { scope: 'machine', paused: false })
    const resumed = await post(hub, '/api/limits:autostart', { scope: 'total', paused: false })
    expect(((await resumed.json()) as { limits: unknown }).limits).toEqual({})
    expect(await raw.getRecords('prefs', ['settings:thread-limits', 'settings:thread-limits:alpha'])).toEqual({})
    expect(((await (await get(hub, '/api/limits/usage')).json()) as { limits: unknown }).limits).toEqual({})
  })

  // docketship#3321: the pause names any machine the hub lists, not only the hub's own host.
  it('POST /api/limits:autostart with machine "beta" pauses beta only, and a resume lifts it', async () => {
    const { hub, raw } = await startHub()
    await connectAgent(hub, 'beta')
    const paused = await post(hub, '/api/limits:autostart', { scope: 'machine', machine: 'beta', paused: true })
    expect(paused.status).toBe(200)
    expect(await paused.json()).toEqual({ running: 0, autostartsLastHour: 0, limits: { machine: { autostartPausedAt: NOW } }, host: 'beta' })
    expect(await raw.getRecords('prefs', ['settings:thread-limits:beta', 'settings:thread-limits:alpha'])).toEqual({ 'settings:thread-limits:beta': { value: JSON.stringify({ autostartPausedAt: NOW }) } })
    expect(await (await get(hub, '/api/limits/usage')).json()).toEqual({ running: 0, autostartsLastHour: 0, limits: {}, host: 'alpha' })

    const resumed = await post(hub, '/api/limits:autostart', { scope: 'machine', machine: 'BETA', paused: false })
    expect(((await resumed.json()) as { limits: unknown }).limits).toEqual({})
    expect(await raw.getRecords('prefs', ['settings:thread-limits:beta'])).toEqual({})
  })

  it('answers 400 for a machine the hub does not list, and for a machine named with the total scope', async () => {
    const { hub, raw } = await startHub()
    await connectAgent(hub, 'beta')
    const unknown = await post(hub, '/api/limits:autostart', { scope: 'machine', machine: 'gamma', paused: true })
    expect(unknown.status).toBe(400)
    expect(await unknown.text()).toMatch(/gamma/)
    expect((await post(hub, '/api/limits:autostart', { scope: 'total', machine: 'beta', paused: true })).status).toBe(400)
    expect(await raw.getRecords('prefs', ['settings:thread-limits:gamma', 'settings:thread-limits:beta', 'settings:thread-limits'])).toEqual({})
  })

  it('answers a bad autostart body with 400, and a read-only hub with 403', async () => {
    const { hub } = await startHub()
    expect((await post(hub, '/api/limits:autostart', { scope: 'everything', paused: true })).status).toBe(400)
    expect((await post(hub, '/api/limits:autostart', { scope: 'machine' })).status).toBe(400)
    const readOnly = await startHub({ allowCommands: false })
    expect((await post(readOnly.hub, '/api/limits:autostart', { scope: 'machine', paused: true })).status).toBe(403)
  })

  it('GET /api/activity answers 404 now that the read lives at /api/system/activity (docketship#96)', async () => {
    const { hub } = await startHub()
    expect((await get(hub, '/api/activity')).status).toBe(404)
    expect((await get(hub, '/api/system/activity')).status).toBe(200)
  })

  it('answers every frame endpoint 401 without the bearer token', async () => {
    const { hub } = await startHub()
    for (const path of ['/api/frame/supply', '/api/frame/tokens', '/api/frame/closes', '/api/limits/usage', '/api/system/activity']) {
      expect((await fetch(`${hub.url}${path}`)).status, path).toBe(401)
    }
  })
})

// docketship#2500: the agent's resources sample carries the machine's 1-minute load average; the frame says why starts wait.
describe('the hub frame says why starts wait while the machine load is above its limit (#2500)', () => {
  const resources = (loadOne: number) => ({ sampledAt: Date.parse(NOW), cpuUtilization: 0.5, cpuCount: 12, availableMemoryBytes: 8e9, totalMemoryBytes: 32e9, loadOne })
  const supplyHold = async (hub: RunningHub): Promise<string | undefined> => ((await (await get(hub, '/api/frame/supply')).json()) as { loadHold?: string }).loadHold

  it('GET /api/frame/supply carries "Starts wait: load <n> is above <limit>" while the agent reports a load above twice its cores, and drops it when the load falls', async () => {
    const { hub } = await startHub()
    const agent = await connectAgent(hub)
    agent.send({ kind: 'samples', resources: resources(30) })
    await until(async () => (await supplyHold(hub)) !== undefined)
    expect(await supplyHold(hub)).toBe('Starts wait: load 30 is above 24')
    agent.send({ kind: 'samples', resources: resources(3) })
    await until(async () => (await supplyHold(hub)) === undefined)
  })

  it('a resources sample with no load figure (an older agent) leaves the frame without a hold', async () => {
    const { hub } = await startHub()
    const agent = await connectAgent(hub)
    const { loadOne: _drop, ...older } = resources(99)
    agent.send({ kind: 'samples', resources: older })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await supplyHold(hub)).toBeUndefined()
  })
})

// docketship#4934: the usage body carries the rate in force and the reason while the Claude accounts' weekly use runs ahead of pace, and says nothing otherwise.
describe('GET /api/limits/usage under the weekly usage pace (#4934)', () => {
  const seedAccount = (used: number, elapsed: number) => async (raw: ReturnType<typeof createMemoryStateStore>): Promise<void> => {
    const resetAt = new Date(Date.parse(NOW) + (1 - elapsed) * 7 * 24 * HOUR).toISOString()
    await createUsageStore(raw).record([{ key: 'acct', label: 'a', kind: 'claude-subscription', windows: [{ name: '7d', usedPct: used, resetAt }], sources: [{ machineId: 'alpha', instanceId: 'claudeAgent' }] }], new Date(Date.parse(NOW) - 5 * 60_000), new Date(NOW))
  }

  it('shows the rate in force and the reason when the account is ahead of pace', async () => {
    const { hub } = await startHub({ seed: seedAccount(42, 0.2) })
    // With active-hours reserve decay, 42% used at 20% elapsed is still ahead of pace against the decayed launch cap, slowing the default 20/h rate.
    const body = (await (await get(hub, '/api/limits/usage')).json()) as { autostartsPerHourInForce?: number; usageReason?: string }
    expect(body.autostartsPerHourInForce).toBeGreaterThan(0)
    expect(body.autostartsPerHourInForce).toBeLessThan(20)
    expect(body.usageReason).toContain('42%')
  })

  it('shows a usage hold when the account is at the launch cap', async () => {
    const { hub } = await startHub({ seed: seedAccount(90, 0.5) })
    expect(await (await get(hub, '/api/limits/usage')).json()).toMatchObject({ usageHold: true, usageReason: expect.stringContaining('launch cap') })
  })

  it('adds nothing while the account is behind its pace', async () => {
    const { hub } = await startHub({ seed: seedAccount(20, 0.5) })
    expect(await (await get(hub, '/api/limits/usage')).json()).toEqual({ running: 0, autostartsLastHour: 0, limits: {}, host: 'alpha' })
  })
})
