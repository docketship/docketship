// docketship#2292: a launch verb answers what the bridge's route answers (`opened`, `existing`, `runner`, `reason`) and brings the thread forward as it does
// (launch-focus-rule.test.ts, answer-review-unblock-focus-new-thread.test.ts, existing-thread-focus.test.ts, fix-button.test.ts). The verb's answer is the row plus a `launch` field.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FOCUS_WAIT, REPO, issue, iso, keyOf, post, rig, stopRigs, threadOf, verb, type Rig, type RigOptions } from '../../helpers/hub-rig.js'
import type { MirrorPr } from '../../../src/github-mirror/types.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { openHubStore } from '../../../src/adapters/hub-store.ts'

vi.setConfig({ testTimeout: 30_000 })
afterEach(stopRigs)

const PARKED = '## Done when\n- [ ] it works\n\n## Parked\n\n- Which retry cap does Login retry use?\n'
interface Answered { launch?: { threadId: string; existing?: true; opened?: true; runner?: string; reason?: string; model?: Record<string, unknown> } }
const launchOf = async (res: Response): Promise<Answered['launch']> => ((await res.json()) as Answered).launch
const answerRig = (options: RigOptions = {}): Promise<Rig> => rig({ issues: [issue(1001, { title: 'Answer row', body: PARKED }), issue(7)], betaThreads: [], venusThreads: [], focusWait: FOCUS_WAIT, ...options })
const opens = (r: Rig) => (r.machines.beta?.inbox ?? []).filter((m) => m.kind === 'open')
/** The agent lists the new thread to the hub (a `changes` batch) before it replies, as T3 lists a thread it launched. */
const listsThread = (r: Rig, delayMs = 0) => {
  r.machines.beta!.answer = async (command) => {
    const threadId = command.threadId ?? 'thr-new'
    const push = (): void => r.machines.beta!.push([threadOf(1001, 'p-beta', { threadId })])
    if (delayMs === 0) push()
    else setTimeout(push, delayMs)
    return { threadId }
  }
}
interface LogEntry { layer: string; entry: { op: string; outcome: string; error?: string; args?: { threadId?: string } } }
const focusEntries = async (r: Rig, key: string): Promise<LogEntry['entry'][]> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const body = (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(key)}/log`, { headers: { Authorization: 'Bearer test-token' } })).json()) as { entries: LogEntry[] }
    const found = body.entries.filter((e) => e.layer === 'action' && e.entry.op === 'focus').map((e) => e.entry)
    if (found.length > 0) return found
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return []
}

describe('Answer and Thread on this bring the thread they launched forward', () => {
  it('opens the new thread once the hub lists it, answers opened: true, and logs the focus', async () => {
    const r = await answerRig()
    listsThread(r)
    const res = await verb(r, 1001, 'answer')
    expect(res.status).toBe(200)
    const launch = await launchOf(res)
    expect(launch).toEqual({ threadId: r.machines.beta?.launches[0]?.threadId, opened: true })
    expect(opens(r)).toHaveLength(1)
    expect(opens(r)[0]?.threadId).toBe(launch?.threadId)
    expect(await focusEntries(r, keyOf(1001))).toEqual([expect.objectContaining({ op: 'focus', outcome: 'accepted', args: { threadId: launch?.threadId } })])
  })

  it('waits for the thread to be listed before it focuses', async () => {
    const r = await answerRig()
    listsThread(r, 120)
    const launch = await launchOf(await verb(r, 1001, 'answer'))
    expect(launch?.opened).toBe(true)
    expect(opens(r)).toHaveLength(1)
  })

  it('answers the launch without opened, and logs the failure, when the open fails', async () => {
    const r = await answerRig()
    listsThread(r)
    r.machines.beta!.failCommand = (command) => (command.kind === 'open' ? { code: 'internal', message: 'cdp down' } : undefined)
    const res = await verb(r, 1001, 'answer')
    expect(res.status).toBe(200)
    const launch = await launchOf(res)
    expect(launch).toEqual({ threadId: r.machines.beta?.launches[0]?.threadId })
    expect(launch).not.toHaveProperty('opened')
    expect(await focusEntries(r, keyOf(1001))).toEqual([expect.objectContaining({ op: 'focus', outcome: 'failed', error: expect.stringContaining('cdp down') })])
  })

  it('opens nothing, and answers the launch alone, when the thread is never listed', async () => {
    const r = await answerRig()
    const launch = await launchOf(await verb(r, 1001, 'answer'))
    expect(launch).toEqual({ threadId: r.machines.beta?.launches[0]?.threadId })
    expect(opens(r)).toEqual([])
  })

  // docketship#5552: a rig that sets no focusWait left every launch of a thread the fake agent never lists waiting the hub's 5 s `FOCUS_WAIT`, about 4.5 s per Answer, Review, Unblock and Fix
  // test across 29 files. The rig's own default is the 400 ms this file uses; the hub's log names the wait it gave up after.
  it('gives up on a thread the fake agent never lists after the rig\'s short default wait, not the hub\'s 5 s', async () => {
    const r = await rig({ issues: [issue(1001, { title: 'Answer row', body: PARKED }), issue(7)], betaThreads: [], venusThreads: [] })
    await verb(r, 1001, 'answer')
    expect(r.logs.filter((line) => line.includes('did not list thread'))).toEqual([expect.stringContaining('within 400 ms')])
  })

  it('brings the thread of Thread on this forward too', async () => {
    const r = await answerRig()
    r.machines.beta!.answer = async (command) => {
      r.machines.beta!.push([threadOf(7, 'p-beta', { threadId: command.threadId })])
      return { threadId: command.threadId ?? 'thr-new' }
    }
    const launch = await launchOf(await verb(r, 7, 'thread-on-this'))
    expect(launch?.opened).toBe(true)
  })

  it('does not focus the thread of a Review, an Unblock or a Start, new or existing', async () => {
    const label = (name: string) => ({ name, color: 'd93f0b' })
    const r = await answerRig({ issues: [issue(1002, { labels: [{ name: 'story' }, { name: 'approved' }, label('needs-review')] }), issue(1003, { labels: [{ name: 'story' }, { name: 'approved' }, label('on-hold')] }), issue(7)] })
    for (const [story, op] of [[1002, 'review'], [1003, 'unblock'], [7, 'start']] as const) {
      const launch = await launchOf(await verb(r, story, op))
      expect(launch, op).not.toHaveProperty('opened')
    }
    expect(opens(r)).toEqual([])
    const live = await answerRig({ issues: [issue(1002, { labels: [{ name: 'story' }, { name: 'approved' }, label('needs-review')] })], betaThreads: [threadOf(1002, 'p-beta', { threadId: 'thr-live', branch: 'review/E1-1002-story-1002' })], venusThreads: [] })
    expect(await launchOf(await verb(live, 1002, 'review'))).toEqual({ threadId: 'thr-live', existing: true })
    expect(opens(live)).toEqual([])
  })
})

describe('a press that finds a live thread on the branch it would launch', () => {
  const live = (branch: string) => threadOf(1001, 'p-beta', { threadId: 'thr-live', branch, worktreePath: '/tmp/wt-live', settledAt: null, archivedAt: null })

  it('answers the live thread with existing: true, focuses it, and launches nothing', async () => {
    const r = await answerRig({ betaThreads: [live('answer/E1-1001-answer-row')], venusThreads: [] })
    const res = await verb(r, 1001, 'answer')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await launchOf(res)).toEqual({ threadId: 'thr-live', existing: true, opened: true })
    expect(r.machines.beta?.launches).toEqual([])
    expect(opens(r)[0]?.threadId).toBe('thr-live')
  })

  it('answers existing without opened when the open fails', async () => {
    const r = await answerRig({ betaThreads: [live('answer/E1-1001-answer-row')], venusThreads: [] })
    r.machines.beta!.failCommand = (command) => (command.kind === 'open' ? { code: 'internal', message: 'cdp down' } : undefined)
    const launch = await launchOf(await verb(r, 1001, 'answer'))
    expect(launch).toEqual({ threadId: 'thr-live', existing: true })
  })

  it('answers the live thread of a second Fix press instead of 409', async () => {
    const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }
    const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }
    const r = await answerRig({ prs: [redPr], gh: ghFake, betaThreads: [threadOf(1001, 'p-beta', { threadId: 'thr-fix', branch: 'feature/widgets', worktreePath: '/tmp/wt-fix', runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-11-06T11:58:30Z'), runId: 'run-fix' }] })], venusThreads: [] })
    const res = await post(r, `pr:${REPO}#91`, 'fix')
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await launchOf(res)).toEqual({ threadId: 'thr-fix', existing: true })
    expect(r.machines.beta?.launches).toEqual([])
  })
})

// docketship#3866: the Fix pick on a row whose thread ended and was never settled. That thread cannot answer the launch: it gets no message and no run starts.
describe('an automatic Fix on a PR whose unsettled thread has ended its run', () => {
  const redPr: MirrorPr = { number: 91, title: 'feat: widgets', state: 'open', draft: false, headSha: 'a'.repeat(40), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-04T09:00:00Z', labels: [], checks: 'failure' }
  const ghFake = { run: async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => ({ stdout: args.join(' ').includes('/check-runs') ? JSON.stringify({ check_runs: [] }) : JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }) }
  const oldThread = `dk.${Buffer.from(`pr:${REPO}#91`).toString('base64url')}.0001`
  const asked = threadOf(1001, 'p-beta', {
    threadId: oldThread, branch: 'feature/widgets', worktreePath: '/tmp/wt-fix',
    runs: [{ status: 'completed', ordinal: 1, requestedAt: iso('2026-11-06T11:00:30Z'), runId: 'run-old' }],
    messages: [{ id: 'm2', role: 'assistant', createdAt: iso('2026-11-06T11:10:00Z'), text: 'WAITING ON JAMES: merge hold touches infra/**', streaming: false, createdBy: null }],
  })

  it('launches a new thread', async () => {
    const policy = () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: ['approved'] } } } })
    const r = await answerRig({ prs: [redPr], gh: ghFake, rows: { policy }, hubOver: { automationOwner: { holds: async () => true }, automationTickMs: 3_600_000, hubStore: openHubStore({ path: ':memory:' }) }, betaThreads: [asked], venusThreads: [] })
    const runner = (r.hub as unknown as { launchRunner: { pass(): Promise<{ launched: string[] }> } }).launchRunner
    expect((await runner.pass()).launched, r.logs.join('\n')).toContain(`pr:${REPO}#91`)
    const sent = (r.machines.beta?.launches ?? []).filter((l) => (l as unknown as { launch?: { subjectKey: string } }).launch?.subjectKey === `pr:${REPO}#91`)
    expect(sent, r.logs.join('\n')).toHaveLength(1)
    expect(sent[0]?.threadId).not.toBe(oldThread)
  })
})

describe('a Start answers the runner and the model it launched on', () => {
  it('answers runner local with the router reason and the model source', async () => {
    const r = await answerRig({ route: async () => ({ runner: 'local', reason: 'cap 4 free' }) })
    const launch = await launchOf(await verb(r, 7, 'start'))
    expect(launch).toMatchObject({ runner: 'local', reason: 'cap 4 free', model: { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', source: 'config' } })
  })

  it('answers runner local with "no router configured" when the hub has no router', async () => {
    const r = await answerRig()
    expect(await launchOf(await verb(r, 7, 'start'))).toMatchObject({ runner: 'local', reason: 'no router configured' })
  })

  it('answers the policy miss on the model', async () => {
    const r = await answerRig({ modelPolicy: async () => ({ reason: 'no registry entry' }) })
    expect(await launchOf(await verb(r, 7, 'start'))).toMatchObject({ model: { source: 'config', policyMiss: 'no registry entry' } })
  })

  it('logs one line naming the runner and reason, and one naming the model and its source (SPEND-8, #96)', async () => {
    const r = await answerRig({ route: async () => ({ runner: 'local', reason: 'cap 4 free' }), modelPolicy: async () => ({ reason: 'no registry entry' }) })
    expect((await verb(r, 7, 'start')).status).toBe(200)
    expect(r.logs).toContain(`start ${REPO}#7: runner=local reason=cap 4 free`)
    expect(r.logs).toContain(`start ${REPO}#7: model=claude-sonnet-5-5 instance=claudeAgent source=config policy=no registry entry`)
  })

  it('answers the selector pick as source auto with its tier and lane, and an autostart as source config', async () => {
    const providers = [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }, { model: 'claude-opus-5-5', label: 'Opus' }] }]
    const modelSelect = async () => ({ modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, tier: 'deep' as const, tierSource: 'rule' as const, lane: 'claude' as const, percents: [10], notes: [] })
    const auto = await answerRig({ providers, modelSelect })
    expect(await launchOf(await verb(auto, 7, 'start', { modelMode: 'auto' }))).toMatchObject({ model: { source: 'auto', tier: 'deep', lane: 'claude', model: 'claude-opus-5-5' } })
    const autostart = await answerRig({ providers, modelSelect })
    expect(await launchOf(await verb(autostart, 7, 'start', { autostart: true }))).toMatchObject({ model: { source: 'config', model: 'claude-opus-5-5' } })
  })

  it('answers no runner for an Answer', async () => {
    const r = await answerRig()
    const launch = await launchOf(await verb(r, 1001, 'answer'))
    expect(launch).not.toHaveProperty('runner')
  })
})
