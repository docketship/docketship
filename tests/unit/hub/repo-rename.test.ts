// docketship#3339: `renameHubStore` moves the old slug to the new one in the hub store's issues, PRs, threads, ledger records, rows and edges, keeps a row's deadline, counts each family, writes
// nothing on a dry run, and a second run changes nothing.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { renameHubStore } from '../../../packages/hub/src/repo-rename.ts'

const pair = { from: 'docketship/docketship', to: 'docketship/docketship-dev' }
const OLD = 'docketship/docketship'
const NEW = 'docketship/docketship-dev'
const DEADLINE = 1_900_000_000_000

const launch = (subjectKey: string) => ({ threadId: 't1', subjectKey, kind: 'start', commandId: null, attempts: 1, branch: null, createdAt: '2026-11-18T00:00:00Z', attemptedAt: '2026-11-18T00:00:00Z', sentAt: null, step: 'thread', errorCode: null, errorText: null, dismissedAt: null, owner: 'machine-b' })

function fixture(): HubStore {
  const store = openHubStore({ path: ':memory:' })
  store.upsert('issues', [
    { repo: OLD, number: 1, data: { repo: OLD, number: 1, url: `https://github.com/${OLD}/issues/1` }, edges: [{ kind: 'refs', to: 'other/x#1' }, { kind: 'closes', to: `${OLD}#2` }] },
    { repo: OLD, number: 2, data: { repo: OLD, number: 2 } },
    { repo: 'other/x', number: 1, data: { repo: 'other/x', number: 1, body: `blocked by ${OLD}#1` }, edges: [{ kind: 'blocked-by', to: `${OLD}#1` }] },
    { repo: 'other/x', number: 2, data: { repo: 'other/x', number: 2, body: 'no slug here' } },
  ])
  store.upsert('prs', [{ repo: OLD, number: 7, data: { repo: OLD, number: 7, title: 'fix' }, edges: [{ kind: 'closes', to: `${OLD}#1` }] }])
  store.upsert('threads', [
    { machine: 'machine-b', threadId: 't1', data: { threadId: 't1', title: `Work story ${OLD}#1` } },
    { machine: 'machine-b', threadId: 't2', data: { threadId: 't2', title: 'other' } },
  ])
  store.upsert('ledger', [
    { id: `launch:a`, threadId: 't1', subject: `story:${OLD}#1`, rule: 'launch', status: 'launched', data: launch(`story:${OLD}#1`), edges: [{ kind: 'launched', to: `${OLD}#1` }] },
    { id: `launch:story:${OLD}#3`, threadId: 't3', subject: `story:${OLD}#3`, rule: 'launch', status: 'launched', data: launch(`story:${OLD}#3`), edges: [{ kind: 'launched', to: `${OLD}#3` }] },
    { id: `launch:b`, threadId: 't9', subject: 'story:other/x#1', rule: 'launch', status: 'launched', data: launch('story:other/x#1'), edges: [{ kind: 'launched', to: 'other/x#1' }] },
  ])
  store.upsert('rows', [
    { key: `story:${OLD}#1`, deadlineAt: DEADLINE, data: { kind: 'story', title: 'one', repo: OLD } },
    { key: `pr:${OLD}#7`, deadlineAt: null, data: { kind: 'pr', repo: OLD } },
    { key: 'story:other/x#1', deadlineAt: null, data: { kind: 'story', repo: 'other/x' } },
  ])
  return store
}

const liveKeys = (store: HubStore, kind: 'issues' | 'prs' | 'threads' | 'ledger' | 'rows'): string[] =>
  store.changedSince(kind, 0, 1000).items.filter((item) => !item.deleted).map((item) => item.key).sort()

describe('renameHubStore', () => {
  it('a dry run counts each family and writes nothing', () => {
    const store = fixture()
    const seq = store.changedSince('issues', 0, 1000).cursor
    const report = renameHubStore(store, pair, { apply: false })
    expect(report.families).toEqual({ 'hub issues': 3, 'hub prs': 1, 'hub threads': 1, 'hub ledger': 2, 'hub rows': 2, 'hub edges': 2 })
    expect(liveKeys(store, 'issues')).toEqual([`${OLD}#1`, `${OLD}#2`, 'other/x#1', 'other/x#2'])
    expect(store.changedSince('issues', 0, 1000).cursor).toBe(seq)
  })

  it('an apply moves each key and rewrites each value, and leaves what holds no slug', () => {
    const store = fixture()
    renameHubStore(store, pair, { apply: true })
    expect(liveKeys(store, 'issues')).toEqual([`${NEW}#1`, `${NEW}#2`, 'other/x#1', 'other/x#2'])
    expect(store.repoItem('issues', NEW, 1)?.data).toEqual({ repo: NEW, number: 1, url: `https://github.com/${NEW}/issues/1` })
    expect(store.repoItem('issues', 'other/x', 1)?.data).toEqual({ repo: 'other/x', number: 1, body: `blocked by ${NEW}#1` })
    expect(store.repoItem('issues', 'other/x', 2)?.data).toEqual({ repo: 'other/x', number: 2, body: 'no slug here' })
    expect(store.repoItem('prs', NEW, 7)?.data).toEqual({ repo: NEW, number: 7, title: 'fix' })
    expect(liveKeys(store, 'prs')).toEqual([`${NEW}#7`])
    expect(store.machineThread('machine-b', 't1')?.data).toEqual({ threadId: 't1', title: `Work story ${NEW}#1` })
    expect(store.machineThread('machine-b', 't2')?.data).toEqual({ threadId: 't2', title: 'other' })
    expect(liveKeys(store, 'ledger')).toEqual(['launch:a', 'launch:b', `launch:story:${NEW}#3`])
    expect(store.ledgerRecord('launch:a')?.data).toMatchObject({ subjectKey: `story:${NEW}#1` })
    expect(liveKeys(store, 'rows')).toEqual([`pr:${NEW}#7`, `story:${NEW}#1`, 'story:other/x#1'])
  })

  it('moves the scorecard day rows, seen keys and facts, counts them on a dry run, and adds a day both names hold (docketship#4095)', () => {
    const store = openHubStore({ path: ':memory:' })
    const delta = (repo: string, eventKey: string) => ({ eventKey, repo, day: '2026-11-20', metric: 'hands-off-merge' as const, hits: 1, total: 1, sumMs: 0 })
    store.scorecard.add(delta(OLD, `hands-off:${OLD}#7`))
    store.scorecard.add(delta(NEW, `hands-off:${NEW}#8`))
    store.scorecard.add(delta(`x${OLD}`, `answer:pr:x${OLD}#1:t`))
    store.scorecard.putFact(`${OLD}#7`, 'merged-day', '2026-11-20')
    store.scorecard.putFact(`pr:${OLD}#7`, 'answer-since', 't')
    store.scorecard.putFact(`title:${OLD}`, 'fix', '7')

    expect(renameHubStore(store, pair, { apply: false }).families).toEqual({ 'hub scorecard': 5 })
    expect(store.scorecard.facts(`${OLD}#7`)).toHaveLength(1)

    expect(renameHubStore(store, pair, { apply: true }).families).toEqual({ 'hub scorecard': 5 })
    expect(store.scorecard.days().map((d) => [d.repo, d.total])).toEqual([[NEW, 2], [`x${OLD}`, 1]])
    expect(store.scorecard.counted(`hands-off:${NEW}#7`)).toBe(true)
    expect(store.scorecard.counted(`answer:pr:x${OLD}#1:t`)).toBe(true)
    expect([`${NEW}#7`, `pr:${NEW}#7`, `title:${NEW}`].map((subject) => store.scorecard.facts(subject).length)).toEqual([1, 1, 1])
    expect(renameHubStore(store, pair, { apply: true }).families).toEqual({})
  })

  it('a dry run over a store from before the scorecard tables counts none (docketship#4095)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repo-rename-v2-'))
    const path = join(dir, 'hub.sqlite')
    openHubStore({ path }).close()
    const raw = new DatabaseSync(path)
    raw.exec('DROP TABLE scorecard_day; DROP TABLE scorecard_seen; DROP TABLE scorecard_fact; DELETE FROM schema_version WHERE version = 3')
    raw.close()
    const store = openHubStore({ path, readOnly: true })
    expect(renameHubStore(store, pair, { apply: false }).families).toEqual({})
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps a row deadline and moves the edges with their keys', () => {
    const store = fixture()
    renameHubStore(store, pair, { apply: true })
    expect(store.rowsDueBy(Number.MAX_SAFE_INTEGER).map((row) => [row.key, row.deadlineAt])).toEqual([[`story:${NEW}#1`, DEADLINE]])
    expect(store.edgesFrom(`${NEW}#1`).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([{ kind: 'closes', to: `${NEW}#2` }, { kind: 'refs', to: 'other/x#1' }])
    expect(store.edgesFrom('other/x#1')).toEqual([{ kind: 'blocked-by', to: `${NEW}#1` }])
    expect(store.edgesFrom(`${NEW}#7`)).toEqual([{ kind: 'closes', to: `${NEW}#1` }])
    expect(store.edgesFrom(`${OLD}#1`)).toEqual([])
    expect(store.edgesFrom('launch:a')).toEqual([{ kind: 'launched', to: `${NEW}#1` }])
    expect(store.edgesFrom(`launch:story:${NEW}#3`)).toEqual([{ kind: 'launched', to: `${NEW}#3` }])
    expect(store.edgesFrom(`launch:story:${OLD}#3`)).toEqual([])
  })

  it('a second apply changes nothing', () => {
    const store = fixture()
    renameHubStore(store, pair, { apply: true })
    const after = ['issues', 'prs', 'threads', 'ledger', 'rows'].map((kind) => store.changedSince(kind as 'issues', 0, 1000).cursor)
    const second = renameHubStore(store, pair, { apply: true })
    expect(second.families).toEqual({})
    expect(['issues', 'prs', 'threads', 'ledger', 'rows'].map((kind) => store.changedSince(kind as 'issues', 0, 1000).cursor)).toEqual(after)
  })

  it('reports a ledger record that does not parse and leaves it as written', () => {
    const store = openHubStore({ path: ':memory:' })
    store.upsert('ledger', [{ id: 'launch:bad', threadId: 't', subject: `story:${OLD}#1`, rule: 'launch', status: 'launched', data: { oops: `story:${OLD}#1` } }])
    const report = renameHubStore(store, pair, { apply: true })
    expect(report.families).toEqual({})
    expect(report.history).toEqual({ 'hub ledger records that do not parse': 1 })
    expect(store.ledgerRecord('launch:bad')?.data).toEqual({ oops: `story:${OLD}#1` })
  })
})
