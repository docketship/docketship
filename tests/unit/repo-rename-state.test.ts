// docketship#3339: `renameStateStore` moves the old slug to the new one in the shared state store's keys, record sets and record ids, counts each family, writes nothing on a dry run,
// leaves leases and logs (history) as they are, and a second run changes nothing.
import { describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../src/state/memory-state-store.ts'
import { LOG_FROM_START, type StateStore } from '../../src/state/state-store.ts'
import { renameStateStore } from '../../src/state/repo-rename.ts'

const pair = { from: 'docketship/docketship', to: 'docketship/docketship-dev' }
const OLD = 'docketship/docketship'
const NEW = 'docketship/docketship-dev'

async function fixture(): Promise<StateStore> {
  const store = createMemoryStateStore()
  await store.set(`gh:${OLD}:mirror-meta`, { repo: OLD, syncedAt: '2026-11-18T00:00:00Z' })
  await store.set('prefs:theme', 'ocean')
  await store.setIfAbsent(`verify:${OLD}#9@abc`, { done: false }, 60_000)
  await store.putRecords(`gh:${OLD}:issues`, { '1': { repo: OLD, number: 1, url: `https://github.com/${OLD}/issues/1` }, '2': { repo: OLD, number: 2, url: `https://github.com/${OLD}/issues/2` } })
  await store.putRecords(`gh:${OLD}:prs`, { '7': { repo: OLD, number: 7 } })
  await store.putRecords('gh:repos', { [OLD]: OLD, 'other/x': 'other/x' })
  await store.putRecords('launch', { a: { subjectKey: `story:${OLD}#5`, threadId: 't1' }, b: { subjectKey: 'story:other/x#1', threadId: 't2' } })
  await store.putRecords('rowlog-subjects', { [`${OLD}#5`]: '2026-11-01T00:00:00Z', 'other/x#1': '2026-11-01T00:00:00Z', [`pr:${OLD}#7`]: '2026-11-02T00:00:00Z' })
  await store.putRecords('rowlog-snapshots', { [`${OLD}#5`]: { state: 'active' } })
  await store.append(`rowlog:core:${OLD}#5`, { at: '2026-11-01T00:00:00Z', note: 'ready -> active' })
  await store.append('journal:global', { subject: `story:${OLD}#5`, kind: 'rule.nudge' })
  await store.append('journal:global', { subject: 'story:other/x#1', kind: 'rule.nudge' })
  await store.append(`story-budget:${OLD}#5`, { turn: 1 })
  return store
}

async function snapshot(store: StateStore): Promise<unknown> {
  const inventory = await store.inventory()
  const keys = Object.fromEntries(await Promise.all(inventory.keys.map(async ({ key }) => [key, await store.get(key)])))
  const sets = Object.fromEntries(await Promise.all(inventory.sets.map(async (set) => [set, await store.getAllRecords(set)])))
  const logs = Object.fromEntries(await Promise.all(inventory.logs.map(async (log) => [log, (await store.readAfter(log, LOG_FROM_START, { count: 100 })).map((item) => item.entry)])))
  return { keys, sets, logs }
}

describe('renameStateStore', () => {
  it('a dry run counts each family and writes nothing', async () => {
    const store = await fixture()
    const before = await snapshot(store)
    const report = await renameStateStore(store, pair, { apply: false })
    expect(report.families).toEqual({
      'key gh:<repo>:mirror-meta': 1,
      'set gh:<repo>:issues': 2,
      'set gh:<repo>:prs': 1,
      'set gh:repos': 1,
      'set launch': 1,
      'set rowlog-snapshots': 1,
      'row log subjects': 2,
    })
    expect(await snapshot(store)).toEqual(before)
  })

  it('names the lease and the logs it leaves as written', async () => {
    const store = await fixture()
    const report = await renameStateStore(store, pair, { apply: false })
    expect(report.history).toEqual({ 'lease verify:<repo>#N@abc': 1, 'log journal:global': 1, 'log story-budget:<repo>#N': 1, 'log rowlog:core:<repo>#N': 1 })
  })

  it('an apply moves keys, record sets and record ids, and keeps what holds no slug', async () => {
    const store = await fixture()
    await renameStateStore(store, pair, { apply: true })
    expect(await store.get(`gh:${NEW}:mirror-meta`)).toEqual({ repo: NEW, syncedAt: '2026-11-18T00:00:00Z' })
    expect(await store.get(`gh:${OLD}:mirror-meta`)).toBeUndefined()
    expect(await store.get('prefs:theme')).toBe('ocean')
    expect(await store.getAllRecords(`gh:${NEW}:issues`)).toEqual({
      '1': { repo: NEW, number: 1, url: `https://github.com/${NEW}/issues/1` },
      '2': { repo: NEW, number: 2, url: `https://github.com/${NEW}/issues/2` },
    })
    expect(await store.getAllRecords(`gh:${OLD}:issues`)).toEqual({})
    expect(await store.getAllRecords(`gh:${OLD}:prs`)).toEqual({})
    expect(await store.getAllRecords('gh:repos')).toEqual({ [NEW]: NEW, 'other/x': 'other/x' })
    expect(await store.getAllRecords('launch')).toEqual({ a: { subjectKey: `story:${NEW}#5`, threadId: 't1' }, b: { subjectKey: 'story:other/x#1', threadId: 't2' } })
    expect(await store.getAllRecords('rowlog-snapshots')).toEqual({ [`${NEW}#5`]: { state: 'active' } })
    expect(await store.getAllRecords('rowlog-subjects')).toEqual({ [`${NEW}#5`]: '2026-11-01T00:00:00Z', 'other/x#1': '2026-11-01T00:00:00Z', [`pr:${NEW}#7`]: '2026-11-02T00:00:00Z' })
    expect((await store.readAfter(`rowlog:core:${NEW}#5`, LOG_FROM_START)).map((item) => item.entry)).toEqual([{ at: '2026-11-01T00:00:00Z', note: 'ready -> active' }])
  })

  it('an apply leaves the logs and the lease as written', async () => {
    const store = await fixture()
    await renameStateStore(store, pair, { apply: true })
    expect((await store.readAfter('journal:global', LOG_FROM_START)).map((item) => item.entry)).toEqual([
      { subject: `story:${OLD}#5`, kind: 'rule.nudge' },
      { subject: 'story:other/x#1', kind: 'rule.nudge' },
    ])
    expect(await store.get(`verify:${OLD}#9@abc`)).toEqual({ done: false })
  })

  it('a second apply changes nothing', async () => {
    const store = await fixture()
    await renameStateStore(store, pair, { apply: true })
    const after = await snapshot(store)
    const second = await renameStateStore(store, pair, { apply: true })
    expect(second.families).toEqual({})
    expect(await snapshot(store)).toEqual(after)
  })
})
