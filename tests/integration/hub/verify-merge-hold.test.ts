// docketship#4823: the merge lane holds a green auto-merge PR while the newest verify gate of a story it closes has not passed.
// The rows come from `deriveRows`, the merge from `due()`, and the hub test reads the PR row over HTTP. No test spawns `gh` or reaches T3.
import type { Server } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { createHubApp, createHubGithub } from '../../../packages/hub/src/index.ts'
import { createIncrementalDerive } from '../../../packages/hub/src/incremental-derive.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
import type { MirrorMeta, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { attemptSubject } from '../../../src/core/attempt-launch.js'
import { due } from '../../../src/core/automation.js'
import { createRowCache, deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_BUDGETS, DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type PolicySnapshot, type PrSnapshot, type Row, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { issue, iso, message, MIN, pr, REPO, run, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { listenHub } from '../../helpers/hub-listen.js'

const SHA = 'a'.repeat(40)
const VERIFY = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN }
const POLICY: PolicySnapshot = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, verify: VERIFY, autoMerge: true, risk: 'low', autoMergeWindowMs: 0 } } }
const FIX_THREAD = threadIdFor(`pr:${REPO}#7`, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')

const greenPr = (over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ checks: 'success', closes: [STORY], ...over })
const built = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ branch: 'story/5-x', settledAt: iso(-MIN), messages: [message('m1', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.')], ...over })
const launch = (threadId = THREAD, subjectKey = STORY, kind = 'start'): LaunchRecord =>
  ({ threadId, subjectKey, kind, commandId: 'c1', branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null, attempts: 1 }) as unknown as LaunchRecord
const gate = (value: string, over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId: THREAD, rule: 'verify-gate', key: 'm1', value, at: iso(-2 * MIN), status: 'sent', ...over })
const FAILED = `failed:${SHA}\nerror TS2345: bad`
const PASSED = `passed:${SHA}`

interface World { automation: readonly AutomationRecord[]; threads?: ThreadFacts[]; launches?: LaunchRecord[]; prs?: PrSnapshot[]; policy?: PolicySnapshot }

function sourcesOf(world: World): Sources {
  return {
    github: { issues: [issue({ closingPrs: [{ repo: REPO, number: 7, url: greenPr().url }] })], prs: world.prs ?? [greenPr()], envs: [], problem: null },
    t3: { threads: world.threads ?? [built()], problem: null },
    ledger: { launches: world.launches ?? [launch()], adopted: {}, snoozes: [], automation: [...world.automation] },
    policy: world.policy ?? POLICY,
  }
}

/** The PR row, and the merges and verify runs `due()` plans over the same sources. */
function lane(world: World): { row: Row; merges: string[]; gates: string[] } {
  const sources = sourcesOf(world)
  const { rows } = deriveRows(sources, new Date(T0))
  const row = rows.find((r) => r.key === greenPr().key)
  if (row === undefined) throw new Error('no PR row')
  const threads = sources.t3.threads
  const actions = due({ rows, bound: new Map([[STORY, threads]]), allThreads: new Map(threads.map((t) => [t.threadId, t])), launches: sources.ledger.launches, automation: world.automation, prs: sources.github.prs, policy: sources.policy, issues: sources.github.issues, budgets: DEFAULT_BUDGETS, now: new Date(T0) })
  return { row, merges: actions.flatMap((a) => (a.rule === 'auto-merge' ? [a.subject] : [])), gates: actions.flatMap((a) => (a.rule === 'verify-gate' ? [`${a.threadId} ${a.claim}`] : [])) }
}

describe('docketship#4823: the merge lane and a story whose verify gate has not passed', () => {
  it('gets no auto-merge while the newest gate is failed, and the PR row says the verify command did not pass', () => {
    const { row, merges } = lane({ automation: [gate(FAILED)] })
    expect(merges).toEqual([])
    expect(row.state.facts).toMatchObject({ kind: 'auto', verifyUnpassed: true })
    expect(row.presentation.label).toBe('Held: the verify command did not pass')
  })

  it('gets the auto-merge once the gate reads passed', () => {
    const { row, merges } = lane({ automation: [gate(FAILED), gate(PASSED, { at: iso(-MIN) })] })
    expect(merges).toEqual([greenPr().key])
    expect(row.presentation.label).toMatch(/^Auto-merges at /)
  })

  it.each([
    ['not-run', 'not-run:agent-offline'],
    ['a first failure waiting for the thread\'s fix', `sent-back:${SHA}:2:0\nerror`],
    ['a run still in flight', `running:1:${iso(5 * MIN)}`],
  ])('holds the PR when the gate reads %s', (_name, value) => {
    expect(lane({ automation: [gate(value)] }).merges).toEqual([])
  })

  it('holds the PR when T3 no longer lists the thread, since the launch record still names it', () => {
    expect(lane({ automation: [gate(FAILED)], threads: [] }).merges).toEqual([])
  })

  it('holds the PR when the repo policy no longer sets verify', () => {
    const policy: PolicySnapshot = { repos: { [REPO]: { ...POLICY.repos[REPO]!, verify: undefined } } }
    expect(lane({ automation: [gate(FAILED)], policy }).merges).toEqual([])
  })

  it('lets a later passed gate of a Fix thread on the PR row lift the story\'s failed gate', () => {
    const fix = built({ threadId: FIX_THREAD, createdAt: iso(-20 * MIN) })
    const { merges } = lane({ automation: [gate(FAILED), gate(PASSED, { threadId: FIX_THREAD, at: iso(-MIN) })], threads: [built(), fix], launches: [launch(), launch(FIX_THREAD, greenPr().key, 'fix')] })
    expect(merges).toEqual([greenPr().key])
  })

  it('merges another PR of the repo while the held one waits, and gives the held row no merge turn', () => {
    const other = greenPr({ key: `pr:${REPO}#8`, number: 8, closes: [], headRef: 'chore/eight', headSha: 'b'.repeat(40), createdAt: iso(-MIN) })
    expect(lane({ automation: [gate(FAILED)], prs: [greenPr(), other] }).merges).toEqual([other.key])
  })

  it('re-derives the PR row on the hub\'s incremental pass when the story thread\'s gate record changes', async () => {
    const store = openHubStore({ path: ':memory:' })
    // No done line yet: a claim with no gate record holds the PR on its own (docketship#4844).
    const unclaimed = built({ messages: [message('m1', 'Working on it.')] })
    let world: World = { automation: [], threads: [unclaimed] }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => new Date(T0), random: () => 0.5, schedule: () => () => undefined, log: () => {} })
    const label = (): string | undefined => driver.rows().find((r) => r.key === greenPr().key)?.presentation.label
    try {
      const record = gate(FAILED)
      store.transaction((tx) => {
        tx.upsert('issues', [{ repo: REPO, number: 5, data: sourcesOf(world).github.issues[0]!, edges: [] }])
        tx.upsert('prs', [{ repo: REPO, number: 7, data: greenPr(), edges: [{ kind: 'closes', to: `${REPO}#5` }] }])
        tx.upsert('threads', [{ machine: 'm1', threadId: THREAD, data: unclaimed }])
      })
      await driver.start()
      expect(label()).toMatch(/^Auto-merges at /)
      world = { ...world, automation: [record] }
      store.transaction((tx) => tx.upsert('ledger', [{ id: 'automation:verify-1', threadId: record.threadId, subject: STORY, rule: record.rule, status: 'sent', data: record, edges: [] }]))
      await driver.settle()
      expect(driver.lastPass().kind).toBe('incremental')
      expect(label()).toBe('Held: the verify command did not pass')
      const full = deriveRows(sourcesOf(world), new Date(T0), createRowCache()).rows
      expect(label()).toBe(full.find((r) => r.key === greenPr().key)?.presentation.label)
    } finally {
      driver.stop()
      store.close()
    }
  })
})

describe('docketship#4844: the merge lane and a done claim the verify command has not checked', () => {
  const DONE = 'done.\nYOU CAN SETTLE THIS ISSUE NOW.'
  const settle = (over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId: THREAD, rule: 'settle-on-done', key: null, value: null, at: iso(-MIN), status: 'sent', ...over })
  const NOT_RUN = { kind: 'auto', verifyUnpassed: true, verifyNotRun: true }

  it('gets no auto-merge for a claim with no gate record, and the run due() plans for it is what releases the PR', () => {
    const { row, merges, gates } = lane({ automation: [], threads: [built({ settledAt: null })] })
    expect(merges).toEqual([])
    expect(gates).toEqual([`${THREAD} m1`])
    expect(row.state.facts).toMatchObject(NOT_RUN)
    expect(lane({ automation: [gate(PASSED)], threads: [built({ settledAt: null })] }).merges).toEqual([greenPr().key])
  })

  // docketship#4863: a held PR the hub will never release asks the owner; a held PR `due()` plans a run for keeps waiting.
  it('reads in Needs you with a Merge action when the claim\'s thread is settled and due() plans no verify-gate for it', () => {
    const { row, gates, merges } = lane({ automation: [] })
    expect(gates).toEqual([])
    expect(merges).toEqual([])
    expect(row.presentation).toMatchObject({ section: 'needs-you', need: 'merge', primary: 'merge', label: 'Held: the verify command has not run' })
    expect(row.presentation.actions.map((a) => a.op)).toContain('merge')
    expect(row.presentation.actions.find((a) => a.op === 'merge')?.confirm).toMatch(/the verify command has not run/)
    expect(row.presentation.actions.map((a) => a.op)).not.toContain('merge-now')
  })

  // A live thread makes the PR row busy, so its own card ("Says done", with Settle) leads; the hold adds no Merge card on top of it.
  it('adds no Merge card while due() plans a verify-gate for its claim, and the live thread\'s card stays', () => {
    const { row, gates } = lane({ automation: [], threads: [built({ settledAt: null })] })
    expect(gates).toEqual([`${THREAD} m1`])
    expect(row.state.facts).toMatchObject(NOT_RUN)
    expect(row.state.facts).not.toHaveProperty('verifyUnreleased')
    expect(row.presentation.label).toBe('Says done')
    expect(row.presentation.actions.map((a) => a.op)).not.toContain('merge')
  })

  it('reads in Needs you for a claim whose thread was archived, since no run starts for it', () => {
    expect(lane({ automation: [], threads: [built({ settledAt: null, archivedAt: iso(-MIN) })] }).row.presentation.section).toBe('needs-you')
  })

  it('keeps the hold waiting for the run due() plans when a newer live thread also claims done', () => {
    const fix = built({ threadId: FIX_THREAD, createdAt: iso(-3 * MIN), settledAt: null })
    const { row, gates } = lane({ automation: [], threads: [built(), fix], launches: [launch(), launch(FIX_THREAD, greenPr().key, 'fix')] })
    expect(gates).toEqual([`${FIX_THREAD} m1`])
    expect(row.state.facts).not.toHaveProperty('verifyUnreleased')
  })

  it('keeps a failed gate\'s hold in Waiting: only the no-run hold asks the owner', () => {
    expect(lane({ automation: [gate(FAILED)] }).row.presentation).toMatchObject({ section: 'waiting', primary: 'open-pr' })
  })

  it('gets no auto-merge for a claim whose thread was settled in T3 before the hub recorded a run, and the row says why', () => {
    const { row, merges } = lane({ automation: [] })
    expect(merges).toEqual([])
    expect(row.state.facts).toMatchObject(NOT_RUN)
    expect(row.presentation.label).toBe('Held: the verify command has not run')
  })

  it('gets no auto-merge while the only passed record is for an earlier claim', () => {
    const again = built({ settledAt: null, messages: [message('m1', DONE), message('m2', DONE)] })
    const { merges, gates } = lane({ automation: [gate(PASSED)], threads: [again] })
    expect(merges).toEqual([])
    expect(gates).toEqual([`${THREAD} m2`])
  })

  it('gets no auto-merge while a Fix thread on the PR row has an unchecked claim, whatever the build thread passed', () => {
    const fix = built({ threadId: FIX_THREAD, createdAt: iso(-20 * MIN), settledAt: null, messages: [message('f1', DONE)] })
    expect(lane({ automation: [gate(PASSED)], threads: [built(), fix], launches: [launch(), launch(FIX_THREAD, greenPr().key, 'fix')] }).merges).toEqual([])
  })

  it('lets a newer thread\'s passed gate lift an older thread\'s unchecked claim', () => {
    const fix = built({ threadId: FIX_THREAD, createdAt: iso(-3 * MIN), messages: [message('f1', DONE)] })
    const passed = gate(PASSED, { threadId: FIX_THREAD, key: 'f1', at: iso(-MIN) })
    expect(lane({ automation: [passed], threads: [built(), fix], launches: [launch(), launch(FIX_THREAD, greenPr().key, 'fix')] }).merges).toEqual([greenPr().key])
  })

  it('merges a green PR that no thread worked on', () => {
    expect(lane({ automation: [], threads: [], launches: [] }).merges).toEqual([greenPr().key])
  })

  it('merges when a settle-on-done record already covers the claim and no gate record exists, since no run will come for it', () => {
    expect(lane({ automation: [settle()] }).merges).toEqual([greenPr().key])
  })

  it('gets no auto-merge for a claim written after the settle-on-done record', () => {
    const later = built({ settledAt: null, messages: [message('m1', DONE), message('m2', DONE, { createdAt: iso(-MIN / 2) })] })
    expect(lane({ automation: [settle({ at: iso(-2 * MIN) })], threads: [later] }).merges).toEqual([])
  })

  it('merges in a repo that sets no verify', () => {
    const policy: PolicySnapshot = { repos: { [REPO]: { ...POLICY.repos[REPO]!, verify: undefined } } }
    expect(lane({ automation: [], policy }).merges).toEqual([greenPr().key])
  })

  it('merges while the build thread has made no done claim', () => {
    expect(lane({ automation: [], threads: [built({ settledAt: null, messages: [message('m1', 'The PR is open; I am writing the handoff.')] })] }).merges).toEqual([greenPr().key])
  })

  it.each([
    ['a thread that builds nothing: a discussion on its own branch', [built({ branch: 'discuss/5' })], [launch(THREAD, STORY, 'discuss')]],
    ['a thread no launch record or dk id ties to the story, which gets no verify run', [built({ threadId: 'hand-started' })], []],
  ])('merges past the done line of %s', (_name, threads, launches) => {
    expect(lane({ automation: [], threads, launches }).merges).toEqual([greenPr().key])
  })

  it('gets no auto-merge for a thread launched to answer that built the PR branch', () => {
    expect(lane({ automation: [], threads: [built({ branch: 'story/5' })], launches: [launch(THREAD, STORY, 'answer')] }).merges).toEqual([])
  })

  it('reads only the attempt that built the PR branch among a story\'s attempts', () => {
    const attempt = (branch: string): LaunchRecord => ({ ...launch(THREAD, attemptSubject(STORY, 2)), branch, covers: [STORY] }) as LaunchRecord
    expect(lane({ automation: [], launches: [attempt('story/5-other')] }).merges).toEqual([greenPr().key])
    expect(lane({ automation: [], launches: [attempt('story/5')] }).merges).toEqual([])
  })

  it('re-derives the PR row on the hub\'s incremental pass when the claim arrives and when a settle-on-done record covers it', async () => {
    const store = openHubStore({ path: ':memory:' })
    // Settled threads, so the row's label is the PR's own and not the thread's.
    const working = built({ messages: [message('m0', 'Working on it.')] })
    let world: World = { automation: [], threads: [working] }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => new Date(T0), random: () => 0.5, schedule: () => () => undefined, log: () => {} })
    const label = (): string | undefined => driver.rows().find((r) => r.key === greenPr().key)?.presentation.label
    try {
      store.transaction((tx) => {
        tx.upsert('issues', [{ repo: REPO, number: 5, data: sourcesOf(world).github.issues[0]!, edges: [] }])
        tx.upsert('prs', [{ repo: REPO, number: 7, data: greenPr(), edges: [{ kind: 'closes', to: `${REPO}#5` }] }])
        tx.upsert('threads', [{ machine: 'm1', threadId: THREAD, data: working }])
      })
      await driver.start()
      expect(label()).toMatch(/^Auto-merges at /)
      const claimed = built()
      world = { ...world, threads: [claimed] }
      store.transaction((tx) => tx.upsert('threads', [{ machine: 'm1', threadId: THREAD, data: claimed }]))
      await driver.settle()
      expect(driver.lastPass().kind).toBe('incremental')
      expect(label()).toBe('Held: the verify command has not run')
      const record = settle()
      world = { ...world, automation: [record] }
      store.transaction((tx) => tx.upsert('ledger', [{ id: 'automation:settle-1', threadId: THREAD, subject: STORY, rule: record.rule, status: 'sent', data: record, edges: [] }]))
      await driver.settle()
      expect(driver.lastPass().kind).toBe('incremental')
      expect(label()).toMatch(/^Auto-merges at /)
    } finally {
      driver.stop()
      store.close()
    }
  })
})

describe('docketship#4864: the merge lane and a build thread that still works', () => {
  const DONE = 'done.\nYOU CAN SETTLE THIS ISSUE NOW.'
  const working = (over: Partial<ThreadFacts> = {}): ThreadFacts =>
    built({ settledAt: null, runs: [run('running')], messages: [message('m1', 'The PR is open; I am writing the handoff.')], ...over })
  const NOT_RUN = { kind: 'auto', verifyUnpassed: true, verifyNotRun: true }

  it('gets no auto-merge while the build thread has a run in flight and no done claim, and the row facts say the verify command has not run', () => {
    const { row, merges } = lane({ automation: [], threads: [working()] })
    expect(merges).toEqual([])
    expect(row.state.facts).toMatchObject(NOT_RUN)
  })

  it.each(['preparing', 'queued', 'starting'] as const)('holds the PR while the build thread\'s run is %s', (status) => {
    expect(lane({ automation: [], threads: [working({ runs: [run(status)] })] }).merges).toEqual([])
  })

  it('plans the auto-merge once a passed gate is recorded for the thread\'s later done claim', () => {
    const claimed = working({ runs: [run('completed')], messages: [message('m1', 'Working.'), message('m2', DONE)] })
    expect(lane({ automation: [], threads: [claimed] }).merges).toEqual([])
    expect(lane({ automation: [gate(PASSED, { key: 'm2' })], threads: [claimed] }).merges).toEqual([greenPr().key])
  })

  it('plans the auto-merge when a passed gate covers the newest message of a thread whose run is still in flight', () => {
    const claimed = working({ messages: [message('m1', 'Working.'), message('m2', DONE)] })
    expect(lane({ automation: [gate(PASSED, { key: 'm2' })], threads: [claimed] }).merges).toEqual([greenPr().key])
  })

  it('releases a thread that has been quiet for the stall limit, with no owner action', () => {
    const quiet = working({ messages: [message('m1', 'Working.', { createdAt: iso(-31 * MIN) })] })
    expect(lane({ automation: [], threads: [quiet] }).merges).toEqual([greenPr().key])
  })

  it('holds a thread quiet for less than the stall limit', () => {
    const recent = working({ messages: [message('m1', 'Working.', { createdAt: iso(-29 * MIN) })] })
    expect(lane({ automation: [], threads: [recent] }).merges).toEqual([])
  })

  it.each(['completed', 'failed', 'interrupted', 'cancelled'] as const)('merges a green PR whose build thread ended silent with a %s run', (status) => {
    expect(lane({ automation: [], threads: [working({ runs: [run(status)] })] }).merges).toEqual([greenPr().key])
  })

  it('merges a green PR whose build thread is waiting on the owner or on checks, not working', () => {
    expect(lane({ automation: [], threads: [working({ runs: [run('waiting')] })] }).merges).toEqual([greenPr().key])
  })

  it('merges a green PR whose build thread was settled, archived or deleted while its run reads running', () => {
    for (const over of [{ settledAt: iso(-MIN) }, { archivedAt: iso(-MIN) }, { deletedAt: iso(-MIN) }]) {
      expect(lane({ automation: [], threads: [working(over)] }).merges).toEqual([greenPr().key])
    }
  })

  it('merges in a repo that sets no verify, whatever the thread does', () => {
    const policy: PolicySnapshot = { repos: { [REPO]: { ...POLICY.repos[REPO]!, verify: undefined } } }
    expect(lane({ automation: [], threads: [working()], policy }).merges).toEqual([greenPr().key])
  })

  it('merges past a running thread that builds nothing: a discussion on its own branch', () => {
    expect(lane({ automation: [], threads: [working({ branch: 'discuss/5' })], launches: [launch(THREAD, STORY, 'discuss')] }).merges).toEqual([greenPr().key])
  })

  it('holds the PR while a Fix thread on the PR row has a run in flight', () => {
    const fix = working({ threadId: FIX_THREAD, createdAt: iso(-20 * MIN) })
    const settled = built({ messages: [message('m0', 'Working.')] })
    expect(lane({ automation: [], threads: [settled, fix], launches: [launch(), launch(FIX_THREAD, greenPr().key, 'fix')] }).merges).toEqual([])
  })

  it('wakes the derive at the stall time, so the row releases itself with no other event', () => {
    const recent = working({ messages: [message('m1', 'Working.', { createdAt: iso(-10 * MIN) })] })
    const { nextChangeAt } = deriveRows(sourcesOf({ automation: [], threads: [recent] }), new Date(T0))
    expect(nextChangeAt).toBe(iso(20 * MIN))
  })

  it('re-derives the PR row on the hub\'s incremental pass when the thread\'s run ends', async () => {
    const store = openHubStore({ path: ':memory:' })
    const running = working()
    let world: World = { automation: [], threads: [running] }
    const driver = createIncrementalDerive({ store, read: () => sourcesOf(world), now: () => new Date(T0), random: () => 0.5, schedule: () => () => undefined, log: () => {} })
    const facts = (): unknown => driver.rows().find((r) => r.key === greenPr().key)?.state.facts
    try {
      store.transaction((tx) => {
        tx.upsert('issues', [{ repo: REPO, number: 5, data: sourcesOf(world).github.issues[0]!, edges: [] }])
        tx.upsert('prs', [{ repo: REPO, number: 7, data: greenPr(), edges: [{ kind: 'closes', to: `${REPO}#5` }] }])
        tx.upsert('threads', [{ machine: 'm1', threadId: THREAD, data: running }])
      })
      await driver.start()
      expect(facts()).toMatchObject(NOT_RUN)
      const ended = working({ runs: [run('completed')] })
      world = { ...world, threads: [ended] }
      store.transaction((tx) => tx.upsert('threads', [{ machine: 'm1', threadId: THREAD, data: ended }]))
      await driver.settle()
      expect(driver.lastPass().kind).toBe('incremental')
      expect(facts()).toMatchObject({ kind: 'auto' })
      expect(facts()).not.toHaveProperty('verifyUnpassed')
    } finally {
      driver.stop()
      store.close()
    }
  })
})

const servers: Server[] = []
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

describe('docketship#4823: the held PR row over HTTP', () => {
  it('GET /api/rows/{pr} reads the held label', async () => {
    const state = createMemoryStateStore()
    const mirror = createStateStoreMirrorStore({ store: state })
    const mirrored: MirrorPr = {
      number: 7, title: 'feat: five', state: 'open', draft: false, headRef: 'story/5-x', headSha: SHA, baseRef: 'develop', updatedAt: iso(-MIN), labels: [], checks: 'success', body: 'Closes #5',
      ext: { url: greenPr().url, mergeable: 'MERGEABLE', closingIssues: [5], body: 'Closes #5', reviewDecision: null, files: [], filesTruncated: false },
    }
    const meta: MirrorMeta = { repo: REPO, defaultBranch: 'develop', etag: null }
    await mirror.saveIssues(REPO, [], [], [])
    await mirror.savePrs(REPO, [mirrored], [7], [])
    await mirror.saveMeta(REPO, meta)
    const app = createHubApp({
      token: 'test-token', version: '1', github: createHubGithub({ store: state, repos: [REPO] }),
      rows: { now: () => new Date(T0), policy: () => POLICY, ledger: () => ({ launches: [launch()], adopted: {}, snoozes: [], automation: [gate(FAILED)] }), ledgerVersion: () => 0 },
    })
    const { server, base } = await listenHub(app)
    servers.push(server)
    const res = await fetch(`${base}/api/rows/${encodeURIComponent(greenPr().key)}`, { headers: { Authorization: 'Bearer test-token' } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as Row).presentation.label).toBe('Held: the verify command did not pass')
  })
})
