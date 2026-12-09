// docketship#2258 (reqts/hub-automation.md, story 6): the hub runs the budget class (budget-stop, provider guard) while it holds `automation:owner:budget`.
// The agent is a raw WebSocket client that records every command the hub sends; the budget store is the bridge's own over a shared memory store. No test reaches `gh` or T3.
import type { Server } from 'node:http'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createAutomationWriter, createHubApp, createHubGithub, createMemoryThreadStore, readSharedLedger, writableAutomationStore } from '../../../packages/hub/src/index.ts'
import { createBudgetRunner, type BudgetRunnerOptions } from '../../../packages/hub/src/automation-budget.ts'
import { BARE_PROFILE } from '../../../src/core/provider-profile.js'
import { readSharedSentModel } from '../../../src/launch/shared-ledger.js'
import { createHash } from 'node:crypto'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createStoryBudget } from '../../../src/budget/story-budget.js'
import { type AutomationRecord, type LedgerSnapshot } from '../../../src/core/model.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createHubOwnerLeases } from '../../../packages/core/src/automation-owner.js'
import { issue, STORY, THREAD } from '../../helpers/runtime-fixtures.js'
import { listenHub } from '../../helpers/hub-listen.js'
import { testRowFeed } from '../../helpers/hub-row-feed.js'
import { threadFactsOf } from '../../../packages/hub/src/rows-service.ts'

const TOKEN = 'test-token'
const HOURS = 72
const NOW = new Date('2026-10-09T12:00:00.000Z')
const iso = (text: string): string => new Date(text).toISOString()

type AgentThread = z.infer<typeof ThreadSchema>
const RUNNING: AgentThread = {
  threadId: THREAD, title: 'Work story 5', projectId: 'p1', createdAt: iso('2026-10-09T11:00:00Z'), updatedAt: iso('2026-10-09T11:55:00Z'), settledAt: null, archivedAt: null, deletedAt: null,
  branch: 'story/5-x', worktreePath: '/tmp/wt', parentThreadId: null, runs: [{ status: 'running', ordinal: 1, requestedAt: iso('2026-10-09T11:00:30Z'), runId: 'run-1' }],
  messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
}
const EMPTY: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** A hub over a fake agent that holds `RUNNING`, a budget store whose window opened `openedHoursAgo` hours ago, and a runner for the budget class. */
async function rig(options: { openedHoursAgo: number; lease: boolean; onBudgetStop?: BudgetRunnerOptions['onBudgetStop']; thread?: AgentThread; limits?: { launches: number; turns: number; hours: number }; providerOf?: BudgetRunnerOptions['providerOf']; sentModel?: BudgetRunnerOptions['sentModel']; holds?: () => Promise<boolean>; failFirst?: string; failAs?: { code: string; message: string }; serveKinds?: string[]; stopNotes?: string[] }) {
  const state = createMemoryStateStore()
  const clock = { at: NOW.getTime() - options.openedHoursAgo * 3_600_000 }
  const parks: string[] = []
  const budget = createStoryBudget({ store: state, limits: options.limits ?? { launches: 8, turns: 50, hours: HOURS }, now: () => new Date(clock.at), park: async (story) => { parks.push(story) }, holder: 'hub', warn: () => undefined })
  // The window opened with a run that is still going (docketship#3186: hours are the hours a thread runs).
  await budget.recordRuns(STORY, [{ threadId: (options.thread ?? RUNNING).threadId, ordinal: 1, since: new Date(clock.at).toISOString() }])
  clock.at = NOW.getTime()
  const github = createHubGithub({ store: state, repos: [] })
  const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })() })
  const app = createHubApp({ token: TOKEN, version: '1', github, link, allowCommands: true })
  const { server, port } = await listenHub(app)
  servers.push(server)
  const inbox: Array<{ kind: string; threadId: string; rule?: string }> = []
  const socket = new WebSocket(`ws://127.0.0.1:${port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as { kind: string; threadId: string; rule?: string; requestId?: string }
    inbox.push(message)
    if (typeof message.requestId !== 'string') return
    // The first command of kind `failFirst` is answered with an error, as an agent whose T3 call failed.
    const failing = message.kind === options.failFirst && inbox.filter((m) => m.kind === message.kind).length === 1
    socket.send(JSON.stringify(failing ? { v: 1, kind: 'reply', requestId: message.requestId, ok: false, error: options.failAs ?? { code: 'internal', message: 'T3 unreachable' } } : { v: 1, kind: 'reply', requestId: message.requestId, ok: true, result: message.kind === 'stop-wakes' && options.stopNotes !== undefined ? { notes: options.stopNotes } : {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0, ...(options.serveKinds === undefined ? {} : { commandKinds: options.serveKinds }) }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [options.thread ?? RUNNING] }))
  for (let attempt = 0; attempt < 100 && (await link.list()).length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  const owner = createHubOwnerLeases({ store: state, holder: 'hub', classes: options.lease ? ['budget'] : [], runners: new Set(['budget']) })
  await owner.tick()
  const calls: string[][] = []
  const gh = { run: async (args: string[]) => { calls.push(args); return { stdout: args.some((a) => a.endsWith('/issues/5')) ? '{"body":"","state":"open","state_reason":null}' : '', stderr: '' } } }
  const automation = createAutomationWriter(writableAutomationStore(state))
  /** A runner over the shared store: a second one stands for a restarted hub. */
  const clock2 = { at: NOW.getTime() }
  const logs: string[] = []
  const warns: string[] = []
  const claims = createEffectClaims({ store: state, holder: 'hub', warn: () => undefined, now: () => new Date(clock2.at) })
  const makeRunner = () => createBudgetRunner({
    claims,
    serves: async (threadId, kind) => {
      const held = await link.get(threadId)
      return held !== undefined && link.serves(held.machineId, kind)
    },
    threads: link,
    github: () => ({ issues: [issue()], prs: [], envs: [], problem: null }),
    ledger: () => ({ ...EMPTY, automation: records }),
    ...(options.onBudgetStop === undefined ? {} : { onBudgetStop: options.onBudgetStop }),
    rowFeed: testRowFeed({ github: () => ({ issues: [issue()], prs: [], envs: [], problem: null }), threads: async () => (await link.list()).map(threadFactsOf), ledger: () => ({ ...EMPTY, automation: records }), policy: () => ({ repos: {} }) }, () => new Date(clock2.at)),
    budget,
    automation,
    holds: options.holds ?? (() => owner.holds('budget')),
    sentModel: options.sentModel ?? (() => undefined),
    gh,
    ...(options.providerOf === undefined ? {} : { providerOf: options.providerOf }),
    now: () => new Date(clock2.at),
    newId: (() => { let n = 0; return () => `cmd-${++n}-${Math.random()}` })(),
    warn: (line: string) => void warns.push(line),
    log: (message) => { logs.push(message) },
  })
  /** The `automation` set as the shared store holds it, read the way a bridge or a restarted hub reads it. */
  const stored = async (): Promise<AutomationRecord[]> => (await readSharedLedger(state, () => undefined)).automation.map(([, record]) => record)
  const records: AutomationRecord[] = []
  const refresh = async (): Promise<void> => { records.splice(0, records.length, ...(await stored())) }
  const runner = makeRunner()
  const commands = (): string[] => inbox.filter((m) => m.kind === 'interrupt' || m.kind === 'settle' || m.kind === 'message' || m.kind === 'stop-wakes').map((m) => `${m.kind}:${m.threadId}`)
  return { logs, warns, inbox, state, advance: (ms: number) => { clock2.at += ms }, runner, makeRunner, commands, records, stored, refresh, parks, calls }
}

describe('the hub runs the budget class (docketship#2258)', () => {
  it('stops a run whose story hours are spent once while the hub holds the budget lease', async () => {
    const r = await rig({ openedHoursAgo: HOURS + 8, lease: true })
    await r.runner.pass()
    expect(r.commands()).toEqual([`interrupt:${THREAD}`])
    expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'budget-stop', threadId: THREAD, key: 'run-1', value: STORY })])
    expect(r.parks).toEqual([STORY])
    await r.runner.pass()
    expect(r.commands()).toHaveLength(1)
    expect(r.parks).toHaveLength(1)
  })

  it('leaves a run inside its hour budget running', async () => {
    const r = await rig({ openedHoursAgo: HOURS - 8, lease: true })
    await r.runner.pass()
    expect(r.commands()).toEqual([])
    expect(r.parks).toEqual([])
  })

  it('does nothing while the hub does not hold the budget lease', async () => {
    const r = await rig({ openedHoursAgo: HOURS + 8, lease: false })
    await r.runner.pass()
    expect(r.commands()).toEqual([])
    expect(await r.stored()).toEqual([])
    expect(r.parks).toEqual([])
  })

  it('parks nothing and stops nothing when the lease is lost before the park', async () => {
    let calls = 0
    const r = await rig({ openedHoursAgo: HOURS + 8, lease: true, holds: async () => ++calls <= 1 })
    await r.runner.pass()
    expect(r.parks).toEqual([])
    expect(r.commands()).toEqual([])
  })

  it('parks but does not stop the run when the lease is lost between the park and the interrupt', async () => {
    let calls = 0
    const r = await rig({ openedHoursAgo: HOURS + 8, lease: true, holds: async () => ++calls <= 2 })
    await r.runner.pass()
    expect(r.parks).toEqual([STORY])
    expect(r.commands()).toEqual([])
  })

  it('keeps a failed interrupt pending, not dropped, and sends it again once its backoff has passed', async () => {
    const r = await rig({ openedHoursAgo: HOURS + 8, lease: true, failFirst: 'interrupt' })
    await r.runner.pass()
    expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'budget-stop', status: 'pending' })])
    await r.refresh()
    await r.runner.pass()
    expect(r.commands()).toHaveLength(1)
    r.advance(10 * 60_000)
    await r.refresh()
    await r.runner.pass()
    expect(r.commands()).toHaveLength(2)
    expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'budget-stop', status: 'sent' })])
  })

  it('stops a run once across a hub restart: a second runner over the same store reads the budget-stop record', async () => {
    const r = await rig({ openedHoursAgo: HOURS + 8, lease: true })
    await r.runner.pass()
    await r.refresh()
    await r.makeRunner().pass()
    expect(r.commands()).toEqual([`interrupt:${THREAD}`])
  })

  describe('the provider guard', () => {
    const OPENCODE: AgentThread = { ...RUNNING, modelSelection: { instanceId: 'opencode', model: 'x' } }
    /** The model docketship sent the thread: the bridge guards only a thread it sent a model to. */
    const SENT = (): { instanceId: string; model: string } => ({ instanceId: 'opencode', model: 'x' })
    const TURNS_SPENT = { launches: 8, turns: 1, hours: HOURS }
    const ASKING: AgentThread = { ...OPENCODE, openUserInput: { text: 'Should Claude proceed?', askedAt: iso('2026-10-09T11:50:00Z') } }

    it('parks the story and settles a no-hook thread whose story turn budget is spent, once', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT })
      await r.runner.pass()
      expect(r.commands()).toEqual([`settle:${THREAD}`])
      expect(r.calls.some((args) => args.join(' ').includes('needs-input'))).toBe(true)
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-guard', threadId: THREAD, key: 'budget' })])
      await r.refresh()
      await r.makeRunner().pass()
      expect(r.commands()).toHaveLength(1)
    })

    it('reports the budget stop of that settle while the thread still runs, before the park and the settle (docketship#4213)', async () => {
      const seen: Array<{ story: string; calls: number; commands: number }> = []
      const r: Awaited<ReturnType<typeof rig>> = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT, onBudgetStop: async (story) => { seen.push({ story, calls: r.calls.length, commands: r.commands().length }) } })
      await r.runner.pass()
      expect(seen).toEqual([{ story: STORY, calls: 0, commands: 0 }])
      expect(r.commands()).toEqual([`settle:${THREAD}`])
    })

    it('leaves a hand-started thread alone: docketship sent it no model, whatever model the agent reports', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, limits: TURNS_SPENT })
      await r.runner.pass()
      expect(r.commands()).toEqual([])
      expect(r.calls).toEqual([])
    })

    it('guards a thread a bridge launched: the shared store holds its sent model, and the hub reads it from there', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, limits: TURNS_SPENT, sentModel: (threadId) => readSharedSentModel(r.state, threadId) })
      await r.state.putRecords('sent-model', { [THREAD]: SENT() })
      await r.runner.pass()
      expect(r.commands()).toEqual([`settle:${THREAD}`])
    })

    it('settles nothing when the lease is lost after the story is parked, before the settle', async () => {
      let calls = 0
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT, holds: async () => ++calls <= 2 })
      await r.runner.pass()
      expect(r.calls.some((args) => args.join(' ').includes('needs-input'))).toBe(true)
      expect(r.commands()).toEqual([])
    })

    it('logs no settle when the lease lapses after the record is written, before the send', async () => {
      // The lease lapses after each successive holds() check in turn; whenever no settle went out, none is logged.
      for (let allowed = 1; allowed <= 6; allowed += 1) {
        let calls = 0
        const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT, holds: async () => ++calls <= allowed })
        await r.runner.pass()
        if (r.commands().length === 0) expect(r.logs.filter((m) => m.includes('settled thread'))).toEqual([])
      }
    })

    it('sends the settle with rule settle-guard, so the agent applies that archive rule', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT })
      await r.runner.pass()
      expect(r.inbox.filter((m) => m.kind === 'settle')).toEqual([expect.objectContaining({ rule: 'settle-guard' })])
    })

    it('sends no stop-wakes to an agent that does not serve it', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT })
      await r.runner.pass()
      expect(r.commands()).toEqual([`settle:${THREAD}`])
    })

    it('sends stop-wakes after the settle to an agent that serves it', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT, serveKinds: ['stop-wakes'] })
      await r.runner.pass()
      expect(r.commands()).toEqual([`settle:${THREAD}`, `stop-wakes:${THREAD}`])
    })

    it('(#4457) logs the thread and the note when the stop-wakes after the settle reports a failed check-back delete, and keeps the settle', async () => {
      const note = 'check-back delete failed for "check PR 5" (task-1): T3 down'
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT, serveKinds: ['stop-wakes'], stopNotes: [note] })
      await r.runner.pass()
      expect(r.warns.some((w) => w.includes(THREAD) && w.includes(note))).toBe(true)
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-guard', status: 'sent' })])
    })

    it('keeps a failed settle pending with its claim, and a restarted hub sends it again after the backoff', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT, failFirst: 'settle' })
      await r.runner.pass()
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-guard', status: 'pending', payload: expect.objectContaining({ claim: expect.objectContaining({ key: expect.stringContaining('effect:story:acme/app#5:settle:') }) }) })])
      r.advance(10 * 60_000)
      await r.refresh()
      await r.makeRunner().pass()
      expect(r.commands()).toHaveLength(2)
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-guard', status: 'sent' })])
    })

    it('(#3232) drops a settle the agent refuses with a conflict naming a pin on the first attempt, and a restarted hub does not send it again', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT, failFirst: 'settle', failAs: { code: 'conflict', message: `thread ${THREAD} is pinned` } })
      await r.runner.pass()
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'settle-guard', status: 'dropped', attempts: 1 })])
      r.advance(10 * 60_000)
      await r.refresh()
      await r.makeRunner().pass()
      expect(r.commands()).toEqual([`settle:${THREAD}`])
    })

    it('sends no ask gate denial while a bridge holds the same effect claim', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: ASKING, sentModel: SENT, providerOf: () => ({ ...BARE_PROFILE, askTool: true }) })
      const key = createHash('sha256').update('Should Claude proceed?').digest('hex').slice(0, 12)
      const bridge = createEffectClaims({ store: r.state, holder: 'bridge', warn: () => undefined, now: () => NOW })
      expect((await bridge.claim({ subject: STORY, kind: 'wake', instance: `${THREAD}:guard-ask:${key}::` })).claimed).toBe(true)
      await r.runner.pass()
      expect(r.commands()).toEqual([])
      expect(await r.stored()).toEqual([])
    })

    it('settles nothing while the hub does not hold the budget lease', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: false, thread: OPENCODE, sentModel: SENT, limits: TURNS_SPENT })
      await r.runner.pass()
      expect(r.commands()).toEqual([])
      expect(r.calls).toEqual([])
    })

    it('sends the ask gate denial as a message once, and a restarted hub does not send it again', async () => {
      const r = await rig({ openedHoursAgo: 0, lease: true, thread: ASKING, sentModel: SENT, providerOf: () => ({ ...BARE_PROFILE, askTool: true }) })
      await r.runner.pass()
      expect(r.commands()).toEqual([`message:${THREAD}`])
      expect(await r.stored()).toEqual([expect.objectContaining({ rule: 'guard-ask', threadId: THREAD, status: 'sent' })])
      await r.refresh()
      await r.makeRunner().pass()
      expect(r.commands()).toHaveLength(1)
    })
  })
})
