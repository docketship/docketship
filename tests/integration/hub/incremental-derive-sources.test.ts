// docketship#2941: a pass that one change started reads the issues, PRs, launch records, snoozes and foreign launches that change names, and no others.
// docketship#2990: the same for the automation records (nudge, retry, restore and auto-merge).
// docketship#3032: the same for the rows a read of the hub's `rows` service serves, and for the pass after a new automation record.
// docketship#3042: the same for a rows read with the fix path on and an agent connected.
// Each read hands the driver new copies of those records (as the hub's source reads do), wrapped so a read of any field is counted per record.
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentLink, createHubApp, createHubGithub, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createRowCache, deriveRows } from '../../../src/core/derive.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type LaunchRecord, type PrSnapshot, type SnoozeRecord, type Sources, type ThreadFacts } from '../../../src/core/model.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import { createIncrementalDerive } from '../../../packages/hub/src/incremental-derive.ts'

const NOW = new Date('2026-11-10T12:00:00.000Z')
const REPO = 'acme/app'
const MIN = 60_000
const DAY = 24 * 60 * MIN
const iso = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()
const storyKey = (n: number): string => `story:${REPO}#${n}`
const prNumberOf = (story: number): number => 1000 + story
const shaOf = (story: number): string => String(story).padStart(40, '0')

const issue = (number: number): IssueFacts => ({
  key: storyKey(number), repo: REPO, number, kind: 'story', title: `Story ${number}`, url: `https://github.com/${REPO}/issues/${number}`, state: 'open', stateReason: null,
  createdAt: iso(-10 * DAY), updatedAt: iso(-DAY), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [], hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [],
  children: [], epic: null, dataFindings: [], closingPrs: [],
})

const pr = (story: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  key: `pr:${REPO}#${prNumberOf(story)}`, repo: REPO, number: prNumberOf(story), title: `PR for ${story}`, url: `https://github.com/${REPO}/pull/${prNumberOf(story)}`, isDraft: false, checks: 'success',
  mergeable: 'MERGEABLE', reviewDecision: null, headRef: `story/${story}`, baseRef: 'develop', headSha: shaOf(story), labels: [], createdAt: iso(-2 * 60 * MIN), body: '', files: [], filesTruncated: false,
  closes: [storyKey(story)], reviewedSha: null, ...over,
})

const thread = (threadId: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  threadId, createdAt: iso(-20 * MIN), updatedAt: iso(-MIN), settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null,
  pullRequests: [], runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }],
  messages: [{ id: 'm1', role: 'assistant', createdAt: iso(-2 * MIN), text: 'working\nGOAL: the tests pass', streaming: false, createdBy: null }], openUserInput: null, subagents: [], ...over,
})

const launch = (subjectKey: string, over: Partial<LaunchRecord> = {}): LaunchRecord => ({
  threadId: threadIdFor(subjectKey, 'u1'), subjectKey, kind: 'start', commandId: 'c1', attempts: 1, branch: null, createdAt: iso(-20 * MIN), attemptedAt: iso(-20 * MIN), sentAt: null, step: 'worktree',
  errorCode: null, errorText: null, dismissedAt: null, ...over,
})

/** One record of each kind a row reads: a nudge and a failed restore on the story's thread, a retry of the story, and a refused merge at its PR's head sha. */
const automationOf = (story: number): Array<{ label: string; record: AutomationRecord }> => {
  const threadId = threadIdFor(storyKey(story), 'u1')
  const at = iso(-30 * MIN)
  return [
    { label: `automation:${story}:nudge`, record: { threadId, rule: 'nudge', key: `m${story}`, value: null, at, status: 'sent' } },
    { label: `automation:${story}:retry`, record: { threadId, rule: 'retry', key: storyKey(story), value: null, at } },
    { label: `automation:${story}:restore`, record: { threadId, rule: 'restore', key: storyKey(story), value: 'failed: worktree gone', at } },
    { label: `automation:${story}:merge`, record: { threadId: `pr:${REPO}#${prNumberOf(story)}`, rule: 'auto-merge', key: shaOf(story), value: 'merge refused: not mergeable', at } },
  ]
}
const storeAutomation = (id: string, record: AutomationRecord) => ({ id: `automation:${id}`, threadId: record.threadId, subject: '', rule: record.rule, status: record.status ?? 'sent', data: record, edges: [] })

const snooze = (story: number): SnoozeRecord => ({ subjectKey: storyKey(story), until: iso(5 * DAY), fingerprint: 'ready' })
const storeLaunch = (record: LaunchRecord) => ({ id: `launch:${record.subjectKey}`, threadId: record.threadId, subject: record.subjectKey, rule: 'launch', status: 'launched', data: record, edges: [{ kind: 'launched', to: record.subjectKey.replace(/^[a-z]+:/, '').toLowerCase() }] })

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** `count` stories, each with a PR that closes it, a running thread, a launch record and a snooze; `count / 2` foreign launches on stories past the first `count`. */
function rig(count: number) {
  const store = openHubStore({ path: ':memory:' })
  cleanups.push(() => store.close())
  const world = {
    issues: Array.from({ length: count * 2 }, (_, index) => issue(index + 1)),
    prs: Array.from({ length: count }, (_, index) => pr(index + 1)),
    threads: Array.from({ length: count }, (_, index) => thread(threadIdFor(storyKey(index + 1), 'u1'))),
    launches: Array.from({ length: count }, (_, index) => launch(storyKey(index + 1))),
    snoozes: Array.from({ length: count }, (_, index) => snooze(index + 1)),
    automation: Array.from({ length: count }, (_, index) => automationOf(index + 1)).flat(),
    foreign: Array.from({ length: count / 2 }, (_, index) => launch(storyKey(count + index + 1), { threadId: `dk.foreign-${index + 1}`, kind: 'start' })),
  }
  const visits = new Map<string, number>()
  const counted = <T extends object>(label: string, value: T): T => new Proxy({ ...value }, {
    get: (target, key, receiver) => {
      if (typeof key === 'string') visits.set(label, (visits.get(label) ?? 0) + 1)
      return Reflect.get(target, key, receiver) as unknown
    },
  })
  const sourcesOf = (wrap: boolean): Sources => ({
    github: {
      issues: world.issues.map((i) => (wrap ? counted(`issue:${i.number}`, i) : i)),
      prs: world.prs.map((p) => (wrap ? counted(`pr:${p.number}`, p) : p)),
      envs: [], problem: null,
    },
    t3: { threads: [...world.threads], problem: null },
    ledger: {
      launches: world.launches.map((l) => (wrap ? counted(`launch:${l.subjectKey}`, l) : l)),
      adopted: {},
      snoozes: world.snoozes.map((s) => (wrap ? counted(`snooze:${s.subjectKey}`, s) : s)),
      automation: world.automation.map((a) => (wrap ? counted(a.label, a.record) : a.record)),
      foreign: world.foreign.map((l) => (wrap ? counted(`foreign:${l.threadId}`, l) : l)),
    },
    policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } },
  })
  const gate = { value: '' }
  const ledgerGate = { value: '' }
  const driver = createIncrementalDerive({
    store,
    read: () => sourcesOf(true),
    gate: () => gate.value,
    ledgerGate: () => ledgerGate.value,
    now: () => NOW,
    random: () => 0.5,
    schedule: () => () => {},
    log: () => {},
  })
  cleanups.push(() => driver.stop())
  const mirror = (what: { issues?: number[]; prs?: number[]; threads?: string[]; launches?: string[]; automation?: string[] } | undefined): void => {
    store.transaction((tx) => {
      tx.upsert('issues', world.issues.filter((i) => what === undefined || what.issues?.includes(i.number)).map((i) => ({ repo: REPO, number: i.number, data: i, edges: [] })))
      tx.upsert('prs', world.prs.filter((p) => what === undefined || what.prs?.includes(p.number)).map((p) => ({ repo: REPO, number: p.number, data: p, edges: p.closes.map((k) => ({ kind: 'closes', to: k.replace(/^[a-z]+:/, '').toLowerCase() })) })))
      tx.upsert('threads', world.threads.filter((t) => what === undefined || what.threads?.includes(t.threadId)).map((t) => ({ machine: 'm1', threadId: t.threadId, data: t })))
      tx.upsert('ledger', world.launches.filter((l) => what === undefined || what.launches?.includes(l.subjectKey)).map(storeLaunch))
      tx.upsert('ledger', world.automation.filter((a) => what === undefined || what.automation?.includes(a.label)).map((a) => storeAutomation(a.label, a.record)))
    })
  }
  /** The rows a full derive over the plain sources gives. */
  const fullRows = (): unknown => plain(deriveRows(sourcesOf(false), NOW, createRowCache()).rows)
  const readLabels = (): string[] => [...visits.keys()].sort()
  return { world, driver, mirror, visits, fullRows, readLabels, store, gate, ledgerGate, sourcesOf }
}

describe('a pass after one change (docketship#2941)', () => {
  it('reads no issue, PR, launch record, snooze, foreign launch or automation record the change to one thread does not name, and leaves the rows equal to a full derive', async () => {
    const r = rig(200)
    r.mirror(undefined)
    await r.driver.start()
    expect(r.driver.rows().length).toBeGreaterThanOrEqual(400)

    const id = threadIdFor(storyKey(2), 'u1')
    r.world.threads = r.world.threads.map((t) => (t.threadId === id ? { ...t, openUserInput: 'which one?', version: 'v2' } : t))
    r.visits.clear()
    r.mirror({ threads: [id] })
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().recomputed).toContain(storyKey(2))
    const allowed = new Set([`issue:2`, `pr:${prNumberOf(2)}`, `launch:${storyKey(2)}`, `snooze:${storyKey(2)}`, ...automationOf(2).map((a) => a.label)])
    expect(r.readLabels().filter((label) => !allowed.has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('reads only the records a changed PR names: the PR, the story it closes, and that story\'s launch and snooze', async () => {
    const r = rig(200)
    r.mirror(undefined)
    await r.driver.start()

    const number = prNumberOf(5)
    r.world.prs = r.world.prs.map((p) => (p.number === number ? { ...p, isDraft: true } : p))
    r.visits.clear()
    r.mirror({ prs: [number] })
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().scope).toContain(`pr:${REPO}#${number}`)
    const allowed = new Set([`issue:5`, `pr:${number}`, `launch:${storyKey(5)}`, `snooze:${storyKey(5)}`, ...automationOf(5).map((a) => a.label)])
    expect(r.readLabels().filter((label) => !allowed.has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  // docketship#3983: the hub's `heal:queue-ejected` record names its PR row as its thread id, so the ledger change dirties that row and its facts turn red.
  it('turns the PR row red when a heal:queue-ejected record at its head sha arrives, and leaves the rows equal to a full derive', async () => {
    const r = rig(20)
    r.mirror(undefined)
    await r.driver.start()
    const prKey = `pr:${REPO}#${prNumberOf(3)}`
    const factsOf = (): unknown => r.driver.rows().find((row) => row.key === prKey)?.state.facts
    expect((factsOf() as { kind: string }).kind).not.toBe('red')

    r.world.automation = [...r.world.automation, { label: 'automation:3:ejected', record: { threadId: prKey, rule: 'heal:queue-ejected', key: shaOf(3), value: null, at: new Date(NOW.getTime() - 60_000).toISOString(), messageId: null, status: 'sent' } }]
    r.mirror({ automation: ['automation:3:ejected'] })
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(factsOf()).toMatchObject({ kind: 'red', why: ['queue-ejected'] })
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  // docketship#4824: a `verify-armed` record names a repo, so no thread or subject id in it points at the story row that reads it.
  it('holds a settled done claim when its repo\'s verify-armed record arrives, and leaves the rows equal to a full derive', async () => {
    const r = rig(20)
    const id = threadIdFor(storyKey(3), 'u1')
    r.world.threads = r.world.threads.map((t) => (t.threadId === id ? { ...t, settledAt: iso(-MIN), runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }], messages: [{ id: 'done', role: 'assistant', createdAt: iso(-2 * MIN), text: 'YOU CAN SETTLE THIS ISSUE NOW.', streaming: false, createdBy: null }] } : t))
    r.world.prs = r.world.prs.filter((p) => p.number !== prNumberOf(3))
    r.mirror(undefined)
    await r.driver.start()
    const factsOf = (): unknown => r.driver.rows().find((row) => row.key === storyKey(3))?.state.facts
    expect(factsOf()).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true })

    r.world.automation = [...r.world.automation, { label: 'automation:armed', record: { threadId: `verify-armed:${REPO}`, rule: 'verify-armed', key: null, value: 'on', at: iso(-30 * MIN), status: 'sent' } }]
    r.mirror({ automation: ['automation:armed'] })
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(factsOf()).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', detail: expect.stringContaining('the verify command has not run') })
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('reads only the records a changed launch record names, and moves the row to the launch it now holds', async () => {
    const r = rig(200)
    r.mirror(undefined)
    await r.driver.start()

    const key = storyKey(7)
    r.world.launches = r.world.launches.map((l) => (l.subjectKey === key ? { ...l, errorCode: 't3-unreachable', errorText: 'unreachable' } : l))
    r.visits.clear()
    r.mirror({ launches: [key] })
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().recomputed).toContain(key)
    const allowed = new Set([`issue:7`, `pr:${prNumberOf(7)}`, `launch:${key}`, `snooze:${key}`, ...automationOf(7).map((a) => a.label)])
    expect(r.readLabels().filter((label) => !allowed.has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('derives a story right when its PR is added and when its issue closes, each with only the named records read', async () => {
    const r = rig(100)
    r.mirror(undefined)
    await r.driver.start()

    // A new PR that closes story 180 (an issue with no PR, launch, snooze or foreign launch).
    const added = pr(180)
    r.world.prs = [...r.world.prs, added]
    r.visits.clear()
    r.mirror({ prs: [added.number] })
    await r.driver.settle()
    expect(r.driver.lastPass().scope).toContain(added.key)
    expect(r.readLabels().filter((label) => !new Set(['issue:180', `pr:${added.number}`]).has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())

    // Story 180 closes.
    r.world.issues = r.world.issues.map((i) => (i.number === 180 ? { ...i, state: 'closed', stateReason: 'completed', closedAt: iso(-MIN) } : i))
    r.visits.clear()
    r.mirror({ issues: [180] })
    await r.driver.settle()
    expect(r.readLabels().filter((label) => !new Set(['issue:180', `pr:${added.number}`]).has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('derives every row right after a PR left the middle of the list and the rest moved up', async () => {
    const r = rig(100)
    r.mirror(undefined)
    await r.driver.start()

    const gone = r.world.prs.find((p) => p.number === prNumberOf(10))!
    r.world.prs = r.world.prs.filter((p) => p !== gone)
    r.store.transaction((tx) => void tx.remove('prs', [{ repo: REPO, number: gone.number }]))
    await r.driver.settle()

    expect(r.driver.lastPass().scope).toContain(gone.key)
    expect(plain(r.driver.rows())).toEqual(r.fullRows())

    // A later PR in the shifted list still resolves to its own story.
    const number = prNumberOf(60)
    r.world.prs = r.world.prs.map((p) => (p.number === number ? { ...p, isDraft: true } : p))
    r.mirror({ prs: [number] })
    await r.driver.settle()
    expect(r.driver.lastPass().scope).toContain(storyKey(60))
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('looks for a changed snooze and a changed foreign launch when the gate moves, and derives the stories they name', async () => {
    const r = rig(100)
    r.mirror(undefined)
    await r.driver.start()

    r.world.snoozes = r.world.snoozes.map((s) => (s.subjectKey === storyKey(20) ? { ...s, until: null, fingerprint: 'blocked:x#1' } : s))
    r.world.foreign = r.world.foreign.map((l, index) => (index === 3 ? { ...l, subjectKey: storyKey(190) } : l))
    r.gate.value = 'ledger-v2'
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().scope).toEqual(expect.arrayContaining([storyKey(20), storyKey(190), storyKey(104)]))
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  // docketship#2989: the shared ledger's version moves for a snooze, an adopted binding or another bridge's launch. The snoozes and foreign launches are read to find the one that changed;
  // the issues, PRs and launch records are not, so those labels are the ones these passes are held to.
  const recordsRead = (r: ReturnType<typeof rig>): string[] => r.readLabels().filter((label) => !label.startsWith('snooze:') && !label.startsWith('foreign:'))

  it('reads no issue, PR or launch record a changed snooze does not name when only the ledger gate moved (docketship#2989)', async () => {
    const r = rig(200)
    r.mirror(undefined)
    await r.driver.start()

    r.world.snoozes = r.world.snoozes.map((s) => (s.subjectKey === storyKey(20) ? { ...s, until: null, fingerprint: 'blocked:x#1' } : s))
    r.visits.clear()
    r.ledgerGate.value = 'ledger-v2'
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().recomputed).toContain(storyKey(20))
    const allowed = new Set([`issue:20`, `pr:${prNumberOf(20)}`, `launch:${storyKey(20)}`, ...automationOf(20).map((a) => a.label)])
    expect(recordsRead(r).filter((label) => !allowed.has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('reads only the records a changed foreign launch names, the old subject and the new one, when only the ledger gate moved (docketship#2989)', async () => {
    const r = rig(200)
    r.mirror(undefined)
    await r.driver.start()

    // Foreign launch 4 sat on story 204 and now reports story 390 (an issue with no PR, launch or snooze).
    r.world.foreign = r.world.foreign.map((l, index) => (index === 3 ? { ...l, subjectKey: storyKey(390) } : l))
    r.visits.clear()
    r.ledgerGate.value = 'ledger-v2'
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    expect(r.driver.lastPass().scope).toEqual(expect.arrayContaining([storyKey(390), storyKey(204)]))
    expect(recordsRead(r).filter((label) => !new Set(['issue:390', 'issue:204']).has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('still loads every record when the gate moves with the ledger gate (docketship#2989)', async () => {
    const r = rig(100)
    r.mirror(undefined)
    await r.driver.start()

    r.world.snoozes = r.world.snoozes.map((s) => (s.subjectKey === storyKey(20) ? { ...s, until: null, fingerprint: 'blocked:x#1' } : s))
    r.visits.clear()
    r.gate.value = 'policy-v2'
    r.ledgerGate.value = 'ledger-v2'
    await r.driver.settle()

    expect(r.driver.lastPass().scope).toContain(storyKey(20))
    expect(r.readLabels().filter((label) => label.startsWith('issue:')).length).toBeGreaterThan(100)
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('derives the story an automation record names right when a record joins the list ahead of the others, and when one changes in place', async () => {
    const r = rig(100)
    r.mirror(undefined)
    await r.driver.start()

    // A failed restore of story 30 that sorts before every record the list holds: every later position moves.
    const joined = { label: 'automation:30:late-restore', record: { threadId: threadIdFor(storyKey(30), 'u1'), rule: 'restore', key: storyKey(30), value: 'failed: disk full', at: iso(-40 * MIN) } satisfies AutomationRecord }
    r.world.automation = [joined, ...r.world.automation]
    r.mirror({ automation: [joined.label] })
    await r.driver.settle()
    expect(r.driver.lastPass().scope).toContain(storyKey(30))
    expect(plain(r.driver.rows())).toEqual(r.fullRows())

    // The refused merge of story 40's PR is marked dropped in place.
    const merge = r.world.automation.find((a) => a.label === 'automation:40:merge')!
    r.world.automation = r.world.automation.map((a) => (a === merge ? { ...a, record: { ...a.record, value: null } } : a))
    r.mirror({ automation: [merge.label] })
    await r.driver.settle()
    expect(r.driver.lastPass().scope).toContain(`pr:${REPO}#${prNumberOf(40)}`)
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })

  it('derives the story a new automation record names reading only the records in that record\'s thread, subject and head-sha buckets (docketship#3032)', async () => {
    const r = rig(200)
    r.mirror(undefined)
    await r.driver.start()

    // A failed restore of story 30 that sorts before every record the list holds: every later position moves.
    const joined = { label: 'automation:30:late-restore', record: { threadId: threadIdFor(storyKey(30), 'u1'), rule: 'restore', key: storyKey(30), value: 'failed: disk full', at: iso(-40 * MIN) } satisfies AutomationRecord }
    r.world.automation = [joined, ...r.world.automation]
    r.visits.clear()
    r.mirror({ automation: [joined.label] })
    await r.driver.settle()

    expect(r.driver.lastPass().scope).toContain(storyKey(30))
    const allowed = new Set([`issue:30`, `pr:${prNumberOf(30)}`, `launch:${storyKey(30)}`, `snooze:${storyKey(30)}`, joined.label, ...automationOf(30).map((a) => a.label)])
    expect(r.readLabels().filter((label) => !allowed.has(label))).toEqual([])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })
})

/** The labels read from the automation records by a rows read that follows a change to one thread, for a hub with the fix path on (`allowCommands`, an agent connected, the repo policy held) or off. */
async function automationReadsOfRowsRead(fixPath: boolean): Promise<{ read: string[]; allowed: Set<string> }> {
  const r = rig(200)
  r.mirror(undefined)
  await r.driver.start()
  const github = createHubGithub({ store: createMemoryStateStore(), repos: [] })
  const baseLink = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
  const link = fixPath ? { ...baseLink, connected: () => ['m1'] } : baseLink
  const app = createHubApp({
    token: 'test-token', version: '1', github, link, ...(fixPath ? { allowCommands: true } : {}),
    rows: { now: () => NOW, ledger: () => r.sourcesOf(true).ledger, ledgerVersion: () => 'held', incremental: r.driver, ...(fixPath ? { policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }) } : {}) },
  })
  const { server, base } = await listenHub(app)
  cleanups.push(() => void server.close())
  const read = async (): Promise<{ total: number }> => {
    const res = await fetch(`${base}/api/rows?$limit=5000`, { headers: { Authorization: 'Bearer test-token' } })
    expect(res.status).toBe(200)
    return (await res.json()) as { total: number }
  }
  expect((await read()).total).toBeGreaterThanOrEqual(400)

  const id = threadIdFor(storyKey(2), 'u1')
  r.world.threads = r.world.threads.map((t) => (t.threadId === id ? { ...t, openUserInput: 'which one?', version: 'v2' } : t))
  r.visits.clear()
  r.mirror({ threads: [id] })
  await r.driver.settle()
  expect((await read()).total).toBeGreaterThanOrEqual(400)
  return { read: r.readLabels().filter((label) => label.startsWith('automation:')), allowed: new Set(automationOf(2).map((a) => a.label)) }
}

describe('a rows read after one change (docketship#3032)', () => {
  it('reads no automation record the change to one thread does not name, for the stale notes of the rows it serves', async () => {
    const { read, allowed } = await automationReadsOfRowsRead(false)
    expect(read.filter((label) => !allowed.has(label))).toEqual([])
  })

  it('reads no automation record the change to one thread does not name, with the fix path on and an agent connected (docketship#3042)', async () => {
    const { read, allowed } = await automationReadsOfRowsRead(true)
    expect(read.filter((label) => !allowed.has(label))).toEqual([])
  })

  it('reads no fix, fix-rerun or fix-base-retry record the change to one thread does not name, with the fix path on and an agent connected (docketship#3052)', async () => {
    const r = rig(200)
    // Story 2's PR reads red and its Fix ran on that head sha; every story's PR row holds a `fix`, a `fix-rerun` and a `fix-base-retry` record, as a ledger with a long Fix history does.
    r.world.prs = r.world.prs.map((p) => (p.number === prNumberOf(2) ? { ...p, checks: 'failure' } : p))
    const fixRecordsOf = (story: number): Array<{ label: string; record: AutomationRecord }> => {
      const threadId = `pr:${REPO}#${prNumberOf(story)}`
      const at = iso(-60 * MIN)
      return [
        { label: `fix:${story}`, record: { threadId, rule: 'fix', key: shaOf(story), value: null, at } },
        { label: `fix-rerun:${story}`, record: { threadId, rule: 'fix-rerun', key: shaOf(story), value: null, at } },
        { label: `fix-base-retry:${story}`, record: { threadId, rule: 'fix-base-retry', key: shaOf(story), value: null, at } },
      ]
    }
    r.world.automation = [...r.world.automation, ...Array.from({ length: 200 }, (_, index) => fixRecordsOf(index + 1)).flat()]
    r.mirror(undefined)
    await r.driver.start()
    // The hub's mirror holds the red PR, as the Fix notes read it from the mirror and not from the driver's sources.
    const state = createMemoryStateStore()
    const redPr = pr(2, { checks: 'failure' })
    await createPickerMirrorSource({ store: createStateStoreMirrorStore({ store: state }) }).saveWork(REPO, {
      work: { repo: REPO, defaultBranch: 'develop', branches: [], prs: [{ number: redPr.number, title: redPr.title, url: redPr.url, isDraft: false, mergeable: 'MERGEABLE', baseRef: 'develop', headRef: redPr.headRef, headSha: redPr.headSha ?? '', labels: [], closingIssues: [2], checks: 'failure', createdAt: redPr.createdAt, body: '', reviewDecision: null, files: [], filesTruncated: false }] },
      pullsEtag: null, checkEtags: {},
    })
    const github = createHubGithub({ store: state, repos: [REPO] })
    const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
    const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 1, labels: [] } } } }
    const app = createHubApp({
      // An agent is connected: the fix notes read none without one.
      token: 'test-token', version: '1', github, link: { ...link, connected: () => ['m1'] },
      rows: { now: () => NOW, ledger: () => r.sourcesOf(true).ledger, ledgerVersion: () => 'held', incremental: r.driver, fixPath: true, policy: () => policy },
    })
    const { server, base } = await listenHub(app)
    cleanups.push(() => void server.close())
    const read = async (): Promise<{ total: number; data: Array<{ key: string }> }> => {
      const res = await fetch(`${base}/api/rows?$limit=5000`, { headers: { Authorization: 'Bearer test-token' } })
      expect(res.status).toBe(200)
      return (await res.json()) as { total: number; data: Array<{ key: string }> }
    }
    expect((await read()).total).toBeGreaterThanOrEqual(400)

    // Story 2's thread settles, so its PR row is idle and red with a spent Fix: the row's note comes from the Fix endings.
    const id = threadIdFor(storyKey(2), 'u1')
    r.world.threads = r.world.threads.map((t) => (t.threadId === id ? { ...t, settledAt: iso(-MIN), runs: [{ status: 'completed', ordinal: 1, requestedAt: iso(-20 * MIN), runId: null }], version: 'v2' } : t))
    r.visits.clear()
    r.mirror({ threads: [id] })
    await r.driver.settle()
    const after = await read()
    // The Fix thread is not listed, so the row reads a lost Fix (`fixEndings(...).lost`) and a note: the path under test ran.
    expect((after.data.find((row) => row.key === `pr:${REPO}#${prNumberOf(2)}`) as { fixNote?: string | null } | undefined)?.fixNote).toEqual(expect.any(String))

    const allowed = new Set(fixRecordsOf(2).map((a) => a.label))
    expect(r.readLabels().filter((label) => label.startsWith('fix') && !allowed.has(label))).toEqual([])
  })
})

// #3710: a pass whose gate moved re-derives the PR whose `reviewedSha` changed in the snapshot, and no other row.
describe('a reviewed mark moves one PR row (#3710)', () => {
  it('re-derives the PR whose reviewedSha changed when the gate moved, and no other PR', async () => {
    const r = rig(10)
    r.mirror(undefined)
    await r.driver.start()

    r.world.prs = r.world.prs.map((p) => (p.number === prNumberOf(4) ? { ...p, reviewedSha: p.headSha } : p))
    r.gate.value = 'reviewed-v1'
    await r.driver.settle()

    expect(r.driver.lastPass().kind).toBe('incremental')
    const scope = r.driver.lastPass().scope
    expect(scope).toContain(`pr:${REPO}#${prNumberOf(4)}`)
    expect(scope.filter((key) => key.startsWith('pr:'))).toEqual([`pr:${REPO}#${prNumberOf(4)}`])
    expect(plain(r.driver.rows())).toEqual(r.fullRows())
  })
})
