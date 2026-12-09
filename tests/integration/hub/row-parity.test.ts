import { readSharedLedger } from '../../../packages/hub/src/index.ts'
import { launchOptionsOf, registryProjects } from '../../../packages/hub/src/serve-live.ts'
import { createStoryBudget } from '../../../src/budget/story-budget.js'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { LOG_FROM_START } from '../../../src/state/state-store.js'
import { testConfig } from '../../helpers/config.js'
import { iso, issue, keyOf, post, REPO, rig, type Rig, type Selection, SONNET, stopRigs, threadOf, verb } from '../../helpers/hub-rig.js'
import { tmpDir } from '../../helpers/tmp.js'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

// ===== row-parity-stop.test.ts =====
{
// docketship#2292: Stop on a row whose launch thread is still starting interrupts that thread, as the bridge's route does (row-actions-effects.test.ts 'Stop').

describe('Stop on a row that is still starting', () => {
  it('interrupts the launch thread once its first run is queued', async () => {
    const r = await rig({ betaThreads: [], venusThreads: [] })
    r.machines.beta!.answer = async (command) => {
      r.machines.beta!.push([threadOf(7, 'p-beta', { threadId: command.threadId, runs: [{ status: 'queued', ordinal: 1, requestedAt: iso('2026-11-06T11:59:59Z'), runId: 'run-q' }], messages: [] })])
      return { threadId: command.threadId ?? 'thr-new' }
    }
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const res = await verb(r, 7, 'stop')
    expect(res.status, await res.clone().text()).toBe(200)
    const interrupts = (r.machines.beta?.inbox ?? []).filter((m) => m.kind === 'interrupt')
    expect(interrupts).toHaveLength(1)
    expect(interrupts[0]?.threadId).toBe(r.machines.beta?.launches[0]?.threadId)
  })
})
}

// ===== row-parity-rejected.test.ts =====
{
// docketship#2292: a launch T3 refuses is recorded `t3-rejected`, as the bridge does (start-worktree.test.ts 'keeps the worktree and branch it created, and records t3-rejected').
// The agent's error reply carries T3's outcome; the worktree-kept half is tests/integration/agent/launch-live-thread.test.ts.

describe('a launch T3 rejects', () => {
  it('answers 500 with the error text and records errorCode t3-rejected on the launch', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => ({ error: { code: 'internal', message: 'T3 RPC call failed: 500 boom', outcome: 'rejected' } })
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(500)
    expect(await res.text()).toContain('boom')
    const record = (await readSharedLedger(r.raw, () => undefined)).launches.find((l) => l.subjectKey === keyOf(7))
    expect(record).toMatchObject({ kind: 'start', errorCode: 't3-rejected', dismissedAt: null })
    expect(record?.errorText).toContain('boom')
  })

  it('records internal for an internal error that carries no T3 outcome', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => ({ error: { code: 'internal', message: 'boom' } })
    expect((await verb(r, 7, 'start')).status).toBe(500)
    expect((await readSharedLedger(r.raw, () => undefined)).launches.find((l) => l.subjectKey === keyOf(7))?.errorCode).toBe('internal')
  })
})
}

// ===== row-parity-names.test.ts =====
{
// docketship#2292: a launch on the hub's verbs names its branch and worktree by the row's ladder id, as the bridge's route does (row-start-names.test.ts, start-epic-prefix.git.test.ts).
// The epic prefix is the one the rows read from the develop commit's docs/goals (`rows.epicPrefixes`); the hub sends it to the agent as `prepare.ladderId`.

const rows = { epicPrefixes: (repo: string) => (repo === REPO ? new Map([[1, 'WID']]) : undefined) }

describe('the branch of a Start on a story of an epic that has a prefix', () => {
  it('names the branch and worktree by the ladder id and hands the ladder id to the agent', async () => {
    const r = await rig({ rows, issues: [issue(5, { title: 'Login retry' })] })
    const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(5))}`, { headers: { Authorization: 'Bearer test-token' } })).json()) as { ladderId: string | null }
    expect(row.ladderId).toMatch(/^WID-/)
    expect((await verb(r, 5, 'start')).status).toBe(200)
    const sent = r.machines.beta?.launches[0]
    expect(sent?.worktree?.branch).toBe(`story/${row.ladderId}-login-retry`)
    expect(sent?.worktree?.prepare?.ladderId).toBe(row.ladderId)
  })

  it('names the branch from the GitHub-side epic prefix (E1) when the develop commit names none, as the bridge does', async () => {
    const r = await rig({ issues: [issue(5, { title: 'Login retry' })] })
    expect((await verb(r, 5, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.worktree?.branch).toBe('story/E1-5-login-retry')
  })

  it('names an answer, review and thread branch by the ladder id too', async () => {
    const r = await rig({ rows, issues: [issue(5, { title: 'Login retry' })] })
    expect((await verb(r, 5, 'thread-on-this')).status).toBe(200)
    expect(r.machines.beta?.launches[0]?.worktree?.branch).toMatch(/^thread\/WID-/)
  })
})
}

// ===== row-parity-log-fields.test.ts =====
{
// docketship#2273: replaces the bridge test 'writes requestId, actor, rowAtClick and durationMs on every action entry, with or without a request id (#1333)' (tests/integration/row-action-route.test.ts).
// hub/row-parity-log.test.ts covers the op, actor, a posted request id and rowAtClick.actions. This file covers the fields it leaves out: a generated requestId, a numeric durationMs and the section and label of rowAtClick
// (packages/hub/src/row-action-log.ts). Snooze, a refused start and a post with no request id each leave one entry.

interface Entry { op: string; requestId: string; actor: string; durationMs: number; rowAtClick?: { section: string; label: string; actions: string[] } }
const actionsOf = async (r: Rig, key: string, count: number): Promise<Entry[]> => {
  let entries: Entry[] = []
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}/log`, { headers: { Authorization: 'Bearer test-token' } })
    const body = (await res.json()) as { entries: Array<{ layer: string; entry: Entry }> }
    entries = body.entries.filter((e) => e.layer === 'action').map((e) => e.entry)
    if (entries.length >= count) return entries
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return entries
}

describe('the action entry of a press with no request id in the body', () => {
  it('carries a generated request id, a numeric durationMs, and the section and label of the row at the press', async () => {
    const r = await rig()
    expect((await verb(r, 7, 'snooze')).status).toBe(200)
    expect((await post(r, keyOf(7), 'unsnooze', { requestId: 'req-posted' })).status).toBe(200)
    const [first, second, ...rest] = await actionsOf(r, keyOf(7), 2)
    expect(rest).toEqual([])
    expect(first?.op).toBe('snooze')
    expect(typeof first?.requestId).toBe('string')
    expect(first?.requestId).not.toBe('')
    expect(first?.requestId).not.toBe('req-posted')
    expect(typeof first?.durationMs).toBe('number')
    expect(first?.rowAtClick).toMatchObject({ section: expect.any(String), label: expect.any(String) })
    expect(second).toMatchObject({ op: 'unsnooze', requestId: 'req-posted', actor: 'james' })
    expect(typeof second?.durationMs).toBe('number')
  })
})
}

// ===== row-parity-loading.test.ts =====
{
// docketship#2292: a row route answers 503 "rows still loading" while the hub has read nothing of the row's repo, as the bridge's route does (bridge-reads.git.test.ts, PICKER-70),
// and 404 once the repo is read and the row is not in it.

const messageOf = async (res: Response): Promise<string> => ((await res.json()) as { message?: string }).message ?? ''

describe('a hub that has read nothing of its repo yet', () => {
  it('answers 503 "rows still loading" to a launch verb on any row id, and launches nothing', async () => {
    const r = await rig({ unfilled: true })
    for (const key of [keyOf(7), `pr:${REPO}#91`, `epic:${REPO}#1`]) {
      const res = await post(r, key, 'start')
      expect(res.status, key).toBe(503)
      expect(await messageOf(res)).toContain('rows still loading')
    }
    expect(r.machines.beta?.launches).toEqual([])
  })

  // docketship#2273: replaces options-api.test.ts 'every id-addressed route answers 503 before the first read' (PICKER-70).
  it.each(['snooze', 'unsnooze', 'open', 'settle', 'close', 'approve', 'start', 'answer', 'review', 'unblock'])('answers 503 to %s before the first read', async (op) => {
    const calls: string[][] = []
    const gh = { run: async (args: readonly string[]) => { calls.push([...args]); return { stdout: '', stderr: '' } } }
    const r = await rig({ unfilled: true, gh })
    const res = await post(r, keyOf(7), op)
    expect(res.status).toBe(503)
    expect(await messageOf(res)).toContain('rows still loading')
    expect(r.machines.beta?.launches).toEqual([])
    expect(calls).toEqual([])
  })

  it('answers 503 to a row read too', async () => {
    const r = await rig({ unfilled: true })
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(7))}`, { headers: { Authorization: 'Bearer test-token' } })
    expect(res.status).toBe(503)
  })

  it('answers 404 for a row the read repo does not hold', async () => {
    const r = await rig()
    expect((await verb(r, 999, 'start')).status).toBe(404)
  })
})
}

// ===== row-parity-refresh.test.ts =====
{
// docketship#2292: a launch tells the hub to read the story's repo again, as the bridge's `launched` calls `events.storyChanged(repo)` (src/app/launch.ts).

describe('the story-refresh event of a launch', () => {
  it('names the repo once for a launch that went out', async () => {
    const storyChanged = vi.fn()
    const r = await rig({ storyChanged })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(storyChanged).toHaveBeenCalledExactlyOnceWith(REPO)
  })

  it('names the repo for a press that found a live thread, and not for a press that queued or was refused', async () => {
    const storyChanged = vi.fn()
    const live = await rig({ storyChanged, issues: [issue(1001, { title: 'Thread row' })], betaThreads: [threadOf(1001, 'p-beta', { threadId: 'thr-live', branch: 'thread/E1-1001-thread-row' })], venusThreads: [] })
    expect((await verb(live, 1001, 'thread-on-this')).status).toBe(200)
    expect(storyChanged).toHaveBeenCalledTimes(1)
    storyChanged.mockClear()
    const full = await rig({ storyChanged, maxThreads: 1 })
    expect((await verb(full, 7, 'start')).status).toBe(200)
    expect(storyChanged).not.toHaveBeenCalled()
    expect((await verb(full, 8, 'start')).status).toBe(409)
    expect(storyChanged).not.toHaveBeenCalled()
  })

  // docketship#2273: replaces events-routes.test.ts 'Answer refreshes the story repo'.
  it('names the repo once for an answer press that went out', async () => {
    const storyChanged = vi.fn()
    const r = await rig({ storyChanged, issues: [issue(20, { body: '## Done when\n- [ ] it works\n\n## Parked\n- is X done?\n' })] })
    expect((await verb(r, 20, 'answer')).status).toBe(200)
    expect(storyChanged).toHaveBeenCalledExactlyOnceWith(REPO)
  })

  // docketship#2273: replaces events-routes.test.ts 'a Start that fails sends no event'.
  it('names no repo for a Start the agent answers with an error', async () => {
    const storyChanged = vi.fn()
    const r = await rig({ storyChanged })
    r.machines.beta!.answer = () => ({ error: { code: 't3-unreachable', message: 'T3 is not answering' } })
    expect((await verb(r, 7, 'start')).status).toBe(503)
    expect(storyChanged).not.toHaveBeenCalled()
  })
})
}

// ===== row-parity-wiring.test.ts =====
{
// docketship#2292: the live hub's launch settings (`launchOptionsOf`, the function `hub serve` builds `launch` with) carry the repo policy model and the story budget; nothing is injected.

const providers = [{ instanceId: 'claudeAgent', label: 'Claude', models: ['claude-sonnet-5-5', 'claude-fable-5-1'].map((model) => ({ model, label: model })) }]

function liveLaunch(over: { providers?: typeof providers; t3CacheDir?: string } = {}) {
  const dir = tmpDir('hub-wiring-')
  const checkout = join(dir, 'app')
  mkdirSync(checkout, { recursive: true })
  const registryPath = join(dir, 'projects.json')
  writeFileSync(registryPath, JSON.stringify([{ name: 'app', dir: checkout, tracker: `github ${REPO}`, parent: 'fable' }]))
  const config = testConfig({ registryPath, providers: over.providers ?? providers, ...(over.t3CacheDir === undefined ? {} : { t3CacheDir: over.t3CacheDir }), default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }, runtimeMode: 'full-access', interactionMode: 'default' }, localConfigPath: join(dir, 'local.json') })
  return launchOptionsOf(config, registryProjects(config, () => undefined), 'beta')
}

describe('the live hub wiring of the launch verbs', () => {
  it('launches the registry\'s policy model for a Start with an empty body', async () => {
    const r = await rig({ launch: liveLaunch().launch })
    const res = await verb(r, 7, 'start')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ instanceId: 'claudeAgent', model: 'claude-fable-5-1' })
  })

  it('opens a story-budget window in the shared store for a press, and counts the launch in it', async () => {
    const r = await rig({ launch: liveLaunch().launch })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    const log = await r.raw.readAfter(`story-budget:${keyOf(7).toLowerCase()}`, LOG_FROM_START, { count: 50 })
    expect(log.map((e) => (e.entry as { kind: string }).kind)).toEqual(['grant', 'launch'])
  })

  // The bridge validates a pick against `resolveProviders(config)`: T3's cache when it lists a ready instance, else the config's list.
  it('validates a posted model against the T3 provider cache when config.providers is empty', async () => {
    const cache = tmpDir('hub-t3-cache-')
    writeFileSync(join(cache, 'claudeAgent.json'), JSON.stringify({ instanceId: 'claudeAgent', displayName: 'Claude', enabled: true, status: 'ready', models: [{ slug: 'claude-sonnet-5-5', name: 'Sonnet' }, { slug: 'claude-opus-5-5', name: 'Opus' }] }))
    const r = await rig({ launch: liveLaunch({ providers: [], t3CacheDir: cache }).launch })
    const res = await verb(r, 7, 'start', { modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ model: 'claude-opus-5-5' })
    const unknown = await verb(r, 9, 'start', { modelSelection: { instanceId: 'claudeAgent', model: 'claude-nope-1' } })
    expect(unknown.status).toBe(400)
  })
})
}

// ===== row-parity-budget.test.ts =====
{
// docketship#2292: the story budget and the quota rerun on the hub's launch verbs, as the bridge's route has them (story-budget.test.ts, quota-relaunch.test.ts).

const NOW = new Date('2026-11-06T12:00:00.000Z')
const budgetOf = (launches: number) => {
  const parks: string[] = []
  const budget = createStoryBudget({ store: createMemoryStateStore(), limits: { launches, turns: 50, hours: 72 }, now: () => NOW, park: async (story) => void parks.push(story), holder: 'test-hub', warn: () => undefined })
  return { budget, parks }
}

describe('the story budget (story-budget.test.ts)', () => {
  it('refuses an autostart press at the launch budget with a 409 and parks the story once', async () => {
    const { budget, parks } = budgetOf(1)
    await budget.recordLaunch(keyOf(7), 'thread-spent')
    const r = await rig({ storyBudget: budget })
    const res = await verb(r, 7, 'start', { autostart: true })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { message: string }).message).toContain('the story is parked for James')
    expect(r.machines.beta?.launches).toEqual([])
    expect(parks).toEqual([keyOf(7)])
  })

  it('opens a new budget window when James presses Start, so the press launches and counts once', async () => {
    const { budget } = budgetOf(1)
    await budget.recordLaunch(keyOf(7), 'thread-spent')
    const r = await rig({ storyBudget: budget })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.machines.beta?.launches).toHaveLength(1)
    expect((await budget.spend(keyOf(7))).launches).toBe(1)
  })
})

describe('Start new on a quota-ended row (quota-relaunch.test.ts)', () => {
  const CREDIT = 'This request requires more credits, or fewer max_tokens. You requested up to 131072 tokens, but can only afford 5854.'
  const quotaThread = () => threadOf(9, 'p-beta', { settledAt: null, runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: null, error: CREDIT }] })
  const GLM = { instanceId: 'claudeAgent_example-org', model: 'claude-sonnet-5-5' }
  const pick = (_input: { repo: string; number: number; title: string; tier?: 'daily'; rerun?: true }): Promise<Selection> => Promise.resolve({ modelSelection: GLM, tier: 'daily', tierSource: 'rule', lane: 'claude', percents: [10], notes: [] })

  it('asks the selector for a rerun pick and drops the saved model', async () => {
    const modelSelect = vi.fn(pick)
    const r = await rig({ modelSelect, betaThreads: [quotaThread()], venusThreads: [] })
    const res = await verb(r, 9, 'start-new', { modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(modelSelect).toHaveBeenCalledOnce()
    expect(modelSelect.mock.calls[0]?.[0]).toMatchObject({ number: 9, rerun: true })
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject(GLM)
  })

  it('keeps the posted model on a row that did not run out of quota', async () => {
    const modelSelect = vi.fn(pick)
    const r = await rig({ modelSelect, betaThreads: [threadOf(9, 'p-beta', { runs: [{ status: 'failed', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: null, error: 'boom' }] })], venusThreads: [] })
    const res = await verb(r, 9, 'start-new', { modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(modelSelect).not.toHaveBeenCalled()
    expect(r.machines.beta?.launches[0]?.modelSelection).toMatchObject({ model: 'claude-opus-5-5' })
  })
})
void SONNET
}

// ===== row-parity-nofocus.test.ts =====
{
// docketship#2292: only Answer and Thread on this bring their thread forward; define, verify, fix, start-new, retry and answer-with-text run in the background (the deleted bridge
// launch-focus-rule.test.ts cases, reqts/row-actions-ux.md §2). Each press answers its launch without `opened` and sends the agent no `open`.

const PARKED = '## Done when\n- [ ] it works\n\n## Parked\n\n- Which retry cap does Login retry use?\n'
const epic = (n: number): MirrorIssue => ({ ...issue(n), title: `Epic ${n}`, labels: [{ name: 'epic' }], parent: null, subIssues: [21, 22].map((c) => ({ number: c, title: `Story ${c}`, state: 'closed' as const, body: '', labels: ['story'] })) })
const closedStory = (n: number): MirrorIssue => ({ ...issue(n), state: 'closed', stateReason: 'completed', closedAt: '2026-11-05T08:00:00Z', parent: { number: 20, state: 'open', labels: ['epic'] } })
const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }
const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }
const failedRun = { status: 'failed' as const, ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: 'run-9' }
const opens = (r: Rig) => (r.machines.beta?.inbox ?? []).filter((m) => m.kind === 'open')
const settled = async (res: Response, r: Rig): Promise<void> => {
  expect(res.status, await res.clone().text()).toBe(200)
  expect(((await res.json()) as { launch?: object }).launch).not.toHaveProperty('opened')
  expect(r.machines.beta?.launches.length).toBeGreaterThan(0)
  expect(opens(r)).toEqual([])
}
/** The agent lists every thread it launches, so a press that focused would have a thread to open. */
const listing = (r: Rig): void => {
  r.machines.beta!.answer = async (command) => {
    r.machines.beta!.push([threadOf(7, 'p-beta', { threadId: command.threadId })])
    return { threadId: command.threadId ?? 'thr-new' }
  }
}

describe('launches that run in the background', () => {
  it('define does not focus', async () => {
    const r = await rig({ issues: [{ ...issue(2001), body: '## Why\n\nlogin retries\n' }], betaThreads: [], venusThreads: [] })
    listing(r)
    await settled(await verb(r, 2001, 'define'), r)
  })

  it('verify does not focus', async () => {
    const r = await rig({ issues: [epic(20), closedStory(21), closedStory(22)], betaThreads: [], venusThreads: [] })
    listing(r)
    await settled(await post(r, `epic:${REPO}#20`, 'verify'), r)
  })

  it('fix does not focus', async () => {
    const r = await rig({ issues: [issue(7)], prs: [redPr], gh: ghFake, betaThreads: [], venusThreads: [] })
    listing(r)
    await settled(await post(r, `pr:${REPO}#91`, 'fix'), r)
  })

  it('start-new does not focus', async () => {
    const r = await rig({ issues: [issue(9)], betaThreads: [threadOf(9, 'p-beta', { runs: [failedRun] })], venusThreads: [] })
    listing(r)
    await settled(await verb(r, 9, 'start-new'), r)
  })

  it('retry does not focus', async () => {
    const r = await rig({ issues: [issue(7)], betaThreads: [], venusThreads: [] })
    r.machines.beta!.answer = () => ({ error: { code: 't3-unreachable', message: 'T3 is not answering' } })
    expect((await verb(r, 7, 'start')).status).toBe(503)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(`story:${REPO}#7`)}`, { headers: { Authorization: 'Bearer test-token' } })).json()) as { presentation: { actions: Array<{ op: string }> } }
      if (row.presentation.actions.some((a) => a.op === 'retry')) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    listing(r)
    await settled(await verb(r, 7, 'retry'), r)
  })

  it('answer-with-text does not focus', async () => {
    const r = await rig({ issues: [issue(1001, { body: PARKED })], betaThreads: [], venusThreads: [] })
    listing(r)
    await settled(await verb(r, 1001, 'answer-with-text', { text: 'use the second one' }), r)
  })
})
}

// ===== row-parity-starting.test.ts =====
{
// docketship#2292: a launch on the hub's verbs shows its row Starting, with the step it is on, before the agent replies, as the bridge's route does (start-step-labels.test.ts,
// start-slow-t3-read.test.ts, epic-launch-key.test.ts). The agent reports each step it reaches in a `launch-progress` message.

const gate = (): { wait: Promise<void>; open: () => void } => {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => (open = resolve))
  return { wait, open }
}
const labelOf = async (r: Rig, key: string): Promise<string | undefined> => {
  const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}`, { headers: { Authorization: 'Bearer test-token' } })
  return ((await res.json()) as { presentation?: { label: string } }).presentation?.label
}
const untilLabel = async (r: Rig, key: string, wanted: RegExp): Promise<string | undefined> => {
  let label = await labelOf(r, key)
  for (let attempt = 0; attempt < 150 && !(label !== undefined && wanted.test(label)); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    label = await labelOf(r, key)
  }
  return label
}

describe('a Start in flight', () => {
  it('labels the row for the worktree step, then the thread step, while the agent has not replied', async () => {
    const r = await rig()
    const held = gate()
    r.machines.beta!.answer = async (command) => {
      await held.wait
      return { threadId: command.threadId ?? 'thr-new' }
    }
    const pressed = verb(r, 7, 'start')
    try {
      const duringWorktree = await untilLabel(r, keyOf(7), /^Starting/)
      expect(duringWorktree).toMatch(/worktree/)
      expect(duringWorktree).not.toMatch(/thread/)
      r.machines.beta!.progress(r.machines.beta!.launches[0]!, 'thread')
      const duringThread = await untilLabel(r, keyOf(7), /thread/)
      expect(duringThread).toMatch(/thread/)
      expect(duringThread).not.toMatch(/worktree/)
    } finally {
      held.open()
    }
    expect((await pressed).status).toBe(200)
  })

  it('answers a Start with the row Starting', async () => {
    const r = await rig()
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { presentation: { label: string } }).presentation.label).toMatch(/^Starting/)
  })

  it('records a failed launch over the in-flight record, so the row reads failed and not Starting', async () => {
    const r = await rig()
    r.machines.beta!.answer = () => ({ error: { code: 'invalid', message: 'no checkout' } })
    expect((await verb(r, 7, 'start')).status).toBe(400)
    expect(await untilLabel(r, keyOf(7), /fail/i)).toMatch(/fail/i)
  })
})

describe('Thread on this on an epic row', () => {
  it('records the launch under the epic key and shows the epic row starting', async () => {
    const r = await rig({ issues: [issue(1, { title: 'Epic one', labels: [{ name: 'epic', color: '0e8a16' }], parent: null }), issue(7)] })
    const epic = `epic:${REPO}#1`
    const res = await post(r, epic, 'thread-on-this')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(r.machines.beta?.launches[0]?.launch).toEqual({ subjectKey: epic, kind: 'thread' })
    expect(await untilLabel(r, epic, /^Starting/)).toMatch(/^Starting/)
  })
})
}
