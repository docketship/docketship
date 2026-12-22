// docketship#318: the nightly status review's newest report raises one needs-you card, `env:status-review`. The card lists the owner steps of the report oldest first, each with its age and a link to
// its row, then a count of the repairs the report names per kind. The next report replaces the card; a report with no owner step and no repair holds none; Dismiss keeps the card away until the next report.
// The card is a row of `GET /api/rows`; Dismiss is `POST /api/rows/{key}:dismiss`. No test touches Redis, `gh` or T3.
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createRowWrites } from '../../../packages/hub/src/row-writes.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'

const TOKEN = 'test-token'
const NOW = new Date('2026-12-22T12:00:00.000Z')
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
const DAY = 24 * 60 * 60_000
const DUE_ONE = '2026-12-21T09:00:00.000Z'
const DUE_TWO = '2026-12-22T09:00:00.000Z'
const DUE_THREE = '2026-12-23T09:00:00.000Z'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Rig {
  base: string
  automation: AutomationRecord[]
}

async function rig(): Promise<Rig> {
  const shared = createMemoryStateStore()
  const automation: AutomationRecord[] = []
  const github = createHubGithub({ store: createMemoryStateStore(), repos: ['acme/app'] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const app = createHubApp({
    token: TOKEN,
    version: '1',
    stateStore: shared,
    github,
    link,
    allowCommands: true,
    statusReview: { sync: async () => undefined, records: () => automation.filter((r) => r.threadId === 'status-review'), record: async (record) => void automation.push(record) },
    rows: { now: () => NOW, projects: () => [], writes: createRowWrites({ store: shared, now: () => NOW, warn: () => undefined, host: 'hub-test' }), ledgerVersion: () => automation.length },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(async () => {
    await app.teardown()
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); (server as Server).closeAllConnections() })
  })
  return { base, automation }
}

interface Card { key: string; title: string; url: string; presentation: { section: string; primary?: string; decision?: { question: string; why: string; options: Array<{ op: string; label: string }> } } }
const needs = async (r: Rig): Promise<Card[]> => ((await (await fetch(`${r.base}/api/rows?section=needs-you&$limit=500`, { headers: auth })).json()) as { data: Card[] }).data
const dismiss = (r: Rig): Promise<Response> => fetch(`${r.base}/api/rows/${encodeURIComponent('env:status-review')}:dismiss`, { method: 'POST', headers: auth, body: '{}' })

const ownerStep = (n: number, daysBefore: number, dueAt: string) => ({
  kind: 'owner-step-waiting',
  subject: `story:acme/app#${n}`,
  since: new Date(Date.parse(dueAt) - daysBefore * DAY).toISOString(),
  detail: `acme/app#${n} has waited ${daysBefore} days on the owner`,
  clears: `the owner step on https://github.com/acme/app/issues/${n}`,
})
const repair = (kind: string, n: number, result = 'repaired') => ({ repair: kind, subject: `story:acme/app#${n}`, threadId: `t-${n}`, result, detail: `${kind} on #${n}` })
const report = (r: Rig, dueAt: string, value: object): void => void r.automation.push({ threadId: 'status-review', rule: 'status-review', key: dueAt, value: JSON.stringify(value), at: dueAt })

describe('the Needs you card of the nightly status review (docketship#318)', () => {
  it('holds exactly one card for a report with an owner step, and the next report replaces it', async () => {
    const r = await rig()
    expect(await needs(r)).toEqual([])
    report(r, DUE_ONE, { kind: 'report', stalls: [ownerStep(7, 4, DUE_ONE)] })
    const first = await needs(r)
    expect(first.map((c) => c.key)).toEqual(['env:status-review'])
    expect(first[0]?.presentation.decision?.why).toContain('acme/app#7')
    report(r, DUE_TWO, { kind: 'report', stalls: [ownerStep(9, 6, DUE_TWO)] })
    const second = await needs(r)
    expect(second.map((c) => c.key)).toEqual(['env:status-review'])
    expect(second[0]?.presentation.decision?.why).toContain('acme/app#9')
    expect(second[0]?.presentation.decision?.why).not.toContain('acme/app#7')
  })

  it('lists the owner steps oldest first, each with its age and a link to its row, then the repairs made per kind', async () => {
    const r = await rig()
    report(r, DUE_TWO, {
      kind: 'report',
      stalls: [ownerStep(8, 2, DUE_TWO), ownerStep(3, 9, DUE_TWO), ownerStep(5, 4, DUE_TWO), { kind: 'ready-no-thread', subject: 'story:acme/app#11', detail: 'ready with no thread', clears: 'press Start' }],
      repairs: [repair('settleFinished', 1), repair('settleReplaced', 2), repair('settleFinished', 4), repair('settleFinished', 6, 'failed'), repair('restartReview', 7, 'left')],
    })
    const [card] = await needs(r)
    const lines = (card?.presentation.decision?.why ?? '').split('\n')
    const stepLines = lines.filter((l) => l.startsWith('- '))
    expect(stepLines).toHaveLength(3)
    expect(stepLines[0]).toContain('9 days')
    expect(stepLines[0]).toContain('https://github.com/acme/app/issues/3')
    expect(stepLines[1]).toContain('4 days')
    expect(stepLines[1]).toContain('https://github.com/acme/app/issues/5')
    expect(stepLines[2]).toContain('2 days')
    expect(stepLines[2]).toContain('https://github.com/acme/app/issues/8')
    expect(lines.at(-1)).toBe('Repairs made: 2 settleFinished, 1 settleReplaced')
    expect(card?.title).toBe('Nightly review: 3 owner steps, 3 repairs made')
    expect(card?.presentation).toMatchObject({ section: 'needs-you', primary: 'dismiss', decision: { options: [{ op: 'dismiss', label: 'Dismiss' }] } })
  })

  it('holds a card for a report that made repairs and left no owner step, and none for a report with neither', async () => {
    const r = await rig()
    report(r, DUE_ONE, { kind: 'report', stalls: [], repairs: [repair('settleReplaced', 2)] })
    const [card] = await needs(r)
    expect(card?.title).toBe('Nightly review: 0 owner steps, 1 repair made')
    report(r, DUE_TWO, { kind: 'report', stalls: [{ kind: 'ready-no-thread', subject: 'story:acme/app#11', detail: 'ready with no thread', clears: 'press Start' }] })
    expect(await needs(r)).toEqual([])
    report(r, DUE_THREE, { kind: 'report', stalls: [], repairs: [repair('settleFinished', 3, 'failed'), repair('settleReplaced', 5, 'capped')] })
    expect(await needs(r)).toEqual([])
  })

  it('holds no card for a skipped report or an empty one', async () => {
    const r = await rig()
    report(r, DUE_ONE, { kind: 'skipped', error: 'gh: HTTP 502' })
    expect(await needs(r)).toEqual([])
    report(r, DUE_TWO, { kind: 'report', stalls: [], repairs: [] })
    expect(await needs(r)).toEqual([])
  })

  it('keeps a dismissed card away until the next report', async () => {
    const r = await rig()
    report(r, DUE_ONE, { kind: 'report', stalls: [ownerStep(7, 4, DUE_ONE)] })
    expect(await needs(r)).toHaveLength(1)
    const res = await dismiss(r)
    expect(res.status).toBe(200)
    expect(await needs(r)).toEqual([])
    // the dismissal is its own record, not a report
    expect(r.automation.map((a) => a.rule)).toEqual(['status-review', 'status-review-dismissed'])
    expect(await needs(r)).toEqual([])
    report(r, DUE_TWO, { kind: 'report', stalls: [ownerStep(9, 6, DUE_TWO)] })
    expect((await needs(r)).map((c) => c.key)).toEqual(['env:status-review'])
  })
})
