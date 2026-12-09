// #3314: the hub keeps each account's usage readings for 7 days, read through a provider interface. The store dedupes an unchanged reading, trims past 7 days on write,
// and the pooled series the frame's burn rate reads is derived from it.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { parseCswapList } from '../../src/tokens/cswap-parse.js'
import { pooledHeadroomOf, SAMPLE_WINDOW_MS, tokenOutlook, type TokenSample } from '../../src/tokens/outlook.js'
import { collectUsage } from '../../src/usage/collect.js'
import { pooledSeries } from '../../src/usage/pooled.js'
import type { AccountUsage, UsageProvider } from '../../src/usage/provider.js'
import { createUsageStore, USAGE_READINGS_SET } from '../../src/usage/store.js'

const MIN = 60_000
const DAY = 86_400_000
const T0 = Date.parse('2026-11-07T12:00:00.000Z')
const CSWAP = readFileSync(new URL('../fixtures/cswap-list.txt', import.meta.url), 'utf8')

const usage = (key: string, fiveHourUsedPct: number, over: Partial<AccountUsage> = {}): AccountUsage => ({
  key, label: 'Account 1', kind: 'claude-subscription',
  windows: [{ name: '5h', usedPct: fiveHourUsedPct, resetAt: new Date(T0 + 3 * 3_600_000).toISOString() }, { name: '7d', usedPct: 10, resetAt: new Date(T0 + 3 * DAY).toISOString() }],
  ...over,
})

/** The old hub's mapping of a `cswap list` reading to stored accounts, kept here to compare the derived pooled series against the series that mapping produced. */
const usageOfParsed = (accounts: ReturnType<typeof parseCswapList>): AccountUsage[] =>
  accounts.map((account) => ({
    key: `key${account.index}`,
    label: `Account ${account.index}`,
    kind: 'claude-subscription',
    windows: account.needsLogin || account.fiveHourUsedPct === null ? [] : [{ name: '5h', usedPct: account.fiveHourUsedPct, resetAt: account.resetAt }],
  }))

const pointsOf = async (records: ReturnType<typeof createMemoryStateStore>, key: string) => ((await records.getRecords(USAGE_READINGS_SET, [key]))[key] as { points: unknown[] }).points

describe('createUsageStore', () => {
  it('stores one point for two identical readings five minutes apart and a second point for a changed reading', async () => {
    const records = createMemoryStateStore()
    const store = createUsageStore(records)
    await store.record([usage('a', 40)], new Date(T0), new Date(T0))
    await store.record([usage('a', 40)], new Date(T0 + 5 * MIN), new Date(T0 + 5 * MIN))
    expect(await pointsOf(records, 'a')).toHaveLength(1)
    await store.record([usage('a', 55)], new Date(T0 + 10 * MIN), new Date(T0 + 10 * MIN))
    expect(await pointsOf(records, 'a')).toHaveLength(2)
  })

  it('stores the dollars left (#3452) and adds a point when a key stored without them is read with them, so an existing OpenRouter account gains its dollars on the next read', async () => {
    const records = createMemoryStateStore()
    const store = createUsageStore(records)
    const key = (over: Partial<AccountUsage>): AccountUsage => usage('or', 20, { kind: 'openrouter', windows: [{ name: 'week-allowance', usedPct: 20, resetAt: null }], spendUsd: 10, ...over })
    await store.record([key({})], new Date(T0), new Date(T0))
    await store.record([key({ remainingUsd: 40 })], new Date(T0 + MIN), new Date(T0 + MIN))
    expect(await pointsOf(records, 'or')).toMatchObject([{ spendUsd: 10 }, { spendUsd: 10, remainingUsd: 40 }])
    await store.record([key({ remainingUsd: 40 })], new Date(T0 + 2 * MIN), new Date(T0 + 2 * MIN))
    expect(await pointsOf(records, 'or')).toHaveLength(2)
  })

  it('counts a resetAt that moved under an hour as unchanged, and a 5h window that rolled over as changed', async () => {
    const records = createMemoryStateStore()
    const store = createUsageStore(records)
    const at = (min: number) => new Date(T0 + min * MIN)
    const withReset = (min: number, used: number) => usage('a', used, { windows: [{ name: '5h', usedPct: used, resetAt: at(min).toISOString() }] })
    await store.record([withReset(180, 40)], at(0), at(0))
    await store.record([withReset(170, 40)], at(10), at(10))
    expect(await pointsOf(records, 'a')).toHaveLength(1)
    await store.record([withReset(470, 40)], at(20), at(20))
    expect(await pointsOf(records, 'a')).toHaveLength(2)
  })

  it('trims a point older than 7 days on the next write, for the written account and for one that is not written again', async () => {
    const records = createMemoryStateStore()
    const store = createUsageStore(records)
    await store.record([usage('a', 10), usage('b', 10)], new Date(T0), new Date(T0))
    await store.record([usage('a', 20)], new Date(T0 + 1 * DAY), new Date(T0 + 1 * DAY))
    const later = new Date(T0 + 8 * DAY + MIN)
    await store.record([usage('a', 30)], later, later)
    expect(await pointsOf(records, 'a')).toEqual([expect.objectContaining({ at: later.getTime() })])
    expect(await records.getRecords(USAGE_READINGS_SET, ['b'])).toEqual({})
  })

  it('reads every account with its label, kind and points oldest first', async () => {
    const store = createUsageStore(createMemoryStateStore())
    await store.record([usage('b', 10, { label: 'Account 2' }), usage('a', 20)], new Date(T0), new Date(T0))
    await store.record([usage('a', 25, { label: 'Work' })], new Date(T0 + 10 * MIN), new Date(T0 + 10 * MIN))
    const read = await store.read()
    expect(read.map((r) => r.key)).toEqual(['a', 'b'])
    expect(read[0]).toMatchObject({ key: 'a', label: 'Work', kind: 'claude-subscription' })
    expect(read[0]?.points.map((p) => p.at)).toEqual([T0, T0 + 10 * MIN])
  })
})

describe('sources and the legacy drop (#3448)', () => {
  const sources = [{ machineId: 'machine-a', instanceId: 'claudeAgent' }]

  it('stores an account\'s sources and reads them back, replacing them on each write', async () => {
    const store = createUsageStore(createMemoryStateStore())
    await store.record([usage('a', 10, { sources })], new Date(T0), new Date(T0))
    await store.record([usage('a', 10, { sources: [{ machineId: 'machine-b', instanceId: 'claudeAgent_2' }, ...sources] })], new Date(T0 + MIN), new Date(T0 + MIN))
    expect((await store.read())[0]?.sources).toEqual([{ machineId: 'machine-b', instanceId: 'claudeAgent_2' }, ...sources])
  })

  it('dropLegacy deletes each Claude account stored with no sources (an instance-id or cswap key), keeps the T3 and OpenRouter accounts, and says how many went and how many remain', async () => {
    const records = createMemoryStateStore()
    const store = createUsageStore(records)
    await store.record([usage('claudeAgent_2', 10), usage('cswapkey', 10), usage('t3key', 10, { sources }), usage('or', 10, { kind: 'openrouter' })], new Date(T0), new Date(T0))
    expect(await store.dropLegacy()).toEqual({ dropped: 2, remaining: 2 })
    expect((await store.read()).map((a) => a.key)).toEqual(['or', 't3key'])
    expect(await store.dropLegacy()).toEqual({ dropped: 0, remaining: 2 })
  })

  it('prunes superseded Claude account keys when another key claims all of their (machineId, instanceId) sources, while keeping unclaimed offline accounts', async () => {
    const records = createMemoryStateStore()
    const store = createUsageStore(records)
    const laptopMain = { machineId: 'laptop.local', instanceId: 'claudeAgent' }
    const laptopSecond = { machineId: 'laptop.local', instanceId: 'claudeAgent_second' }
    const desktopMain = { machineId: 'desktop.local', instanceId: 'claudeAgent' }
    const offlineSource = { machineId: 'offline.local', instanceId: 'claudeAgent' }
    await store.record([
      usage('real-team', 49, { sources: [desktopMain] }),
      usage('stale-laptop-team', 49, { sources: [laptopMain] }),
      usage('shared-partial', 49, { sources: [laptopSecond, offlineSource] }),
    ], new Date(T0), new Date(T0))

    // The laptop now resolves the real workspace UUID and claims laptopMain under real-team and laptopSecond under real-ultra.
    await store.record([
      usage('real-team', 49, { sources: [desktopMain, laptopMain] }),
      usage('real-ultra', 2, { sources: [laptopSecond] }),
    ], new Date(T0 + MIN), new Date(T0 + MIN))

    const stored = await store.read()
    expect(stored.map((a) => a.key)).toEqual(['real-team', 'real-ultra', 'shared-partial'])
    expect(stored.find((a) => a.key === 'shared-partial')?.sources).toEqual([offlineSource])
  })
})

describe('collectUsage', () => {
  it('with no provider logs one line, however many times it runs, and stores nothing', async () => {
    const records = createMemoryStateStore()
    const lines: string[] = []
    const collect = collectUsage({ providers: [], store: createUsageStore(records), now: () => new Date(T0), log: (line) => lines.push(line) })
    await collect()
    await collect()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/no usage provider/)
    expect(await records.getAllRecords(USAGE_READINGS_SET)).toEqual({})
  })

  it('records what each provider samples, and logs again after a provider that reported goes quiet and returns', async () => {
    const records = createMemoryStateStore()
    let accounts: AccountUsage[] = [usage('a', 10)]
    const provider: UsageProvider = { sample: async () => accounts }
    const lines: string[] = []
    const collect = collectUsage({ providers: [provider], store: createUsageStore(records), now: () => new Date(T0), log: (line) => lines.push(line) })
    await collect()
    expect(Object.keys(await records.getAllRecords(USAGE_READINGS_SET))).toEqual(['a'])
    expect(lines).toEqual([])
    accounts = []
    await collect()
    await collect()
    expect(lines).toHaveLength(1)
  })
})

describe('pooledSeries against the old pooled computation', () => {
  // The old series: one `{ at, pooled }` sample per report, `pooled` the headroom over the merged accounts. The new series is derived from the stored points.
  const reports: Array<{ min: number; accounts: ReturnType<typeof parseCswapList> }> = []
  const base = parseCswapList(CSWAP, new Date(T0))
  for (const [min, used2] of [[0, 45], [10, 45], [20, 50], [30, 55], [40, 55], [50, 55]] as const) reports.push({ min, accounts: base.map((a) => (a.index === 2 ? { ...a, fiveHourUsedPct: used2 } : a)) })

  it('gives the frame the same burnPctPerH as the pooled samples the hub wrote before', async () => {
    const store = createUsageStore(createMemoryStateStore())
    const old: TokenSample[] = []
    for (const { min, accounts } of reports) {
      const at = new Date(T0 + min * MIN)
      await store.record(usageOfParsed(accounts), at, at)
      old.push({ at: at.toISOString(), pooled: pooledHeadroomOf(accounts) })
    }
    const now = new Date(T0 + 50 * MIN)
    const last = reports[reports.length - 1]!.accounts
    const derived = pooledSeries(await store.read(), now, SAMPLE_WINDOW_MS)
    expect(tokenOutlook(derived, last, now).burnPctPerH).toBe(tokenOutlook(old, last, now).burnPctPerH)
    expect(tokenOutlook(derived, last, now).burnPctPerH).toBe(12)
    expect(derived.map((s) => s.pooled)).toEqual([155, 150, 145, 145])
  })

  it('leaves a point that fell out of the 3 hour window out of the series', async () => {
    const store = createUsageStore(createMemoryStateStore())
    await store.record([usage('a', 0)], new Date(T0), new Date(T0))
    await store.record([usage('a', 50)], new Date(T0 + 4 * 3_600_000), new Date(T0 + 4 * 3_600_000))
    expect(pooledSeries(await store.read(), new Date(T0 + 4 * 3_600_000), SAMPLE_WINDOW_MS).map((s) => s.pooled)).toEqual([50])
  })
})
