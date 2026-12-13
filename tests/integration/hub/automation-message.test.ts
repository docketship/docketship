// docketship#2256 (reqts/hub-automation.md, story 4): the message class on the hub, at the agent-link boundary.
// A fake agent is a raw WebSocket client that records every command the hub sends and answers ok (or fails the first N messages). Facts come from the bridge's own fixtures; nothing starts T3, GitHub or a bridge.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createAgentLink, createMemoryThreadStore, pendingRequestThreads } from '../../../packages/hub/src/index.ts'
import { createMessageRunner, missingMessageInputs } from '../../../packages/hub/src/automation-message.ts'
import type { DeliveryAttempt } from '../../../packages/hub/src/automation-delivery.ts'
import { hubWorld } from '../../../packages/hub/src/automation-world.ts'
import { createRowCache, deriveRows } from '../../../src/core/derive.ts'
import { createStaleChecksRecovery, type PrChecksRead } from '../../../packages/hub/src/stale-checks-recovery.ts'
import { threadFactsOf } from '../../../packages/hub/src/rows-service.ts'
import { threadIdFor } from '../../../src/core/work.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type LaunchRecord, type PolicySnapshot, type PrSnapshot, type ThreadFacts } from '../../../src/core/model.js'
import { launchedByDocketship } from '../../helpers/launched-by-docketship.js'
import type { Brief } from '../../../src/core/brief.js'
import { ENDING_NUDGE } from '../../../src/t3/ending.js'
import { createWakeText } from '../../../src/t3/wake.js'
import { issue, iso, message, MIN, MIN as MINUTE, pr, PR_URL, REPO, run, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'

const TOKEN = 'test-token'
type AgentThread = z.infer<typeof ThreadSchema>

/** A fixture thread as the agent reports it. The link carries messages newest first. */
type Tasks = Array<{ id: string; title: string; threadId: string | null }>
/** `tasks` null leaves `scheduledTasks` out, as an agent whose T3 read failed does. */
const reported = (facts: ThreadFacts, pending: boolean | undefined, tasks: Tasks | null): AgentThread => ({
  ...facts, title: 'Work story 5', projectId: 'p1', worktreePath: null, ...(tasks === null ? {} : { scheduledTasks: tasks }), modelSelection: null, messages: [...facts.messages].reverse(), openUserInput: null,
  ...(pending === undefined ? {} : { pendingRequest: pending }),
} as unknown as AgentThread)
const launch = (threadId: string): LaunchRecord => ({ threadId, subjectKey: STORY, kind: 'start', commandId: 'c1', branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null }) as LaunchRecord

const goalThread = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ runs: [run('completed')], messages: [message('g1', 'Done-when written.\nGOAL: x\nWAITING ON CHECKS: review (a)')], ...over })
const silentThread = (): ThreadFacts => thread({ runs: [run('completed')], messages: [message('m1', 'I think that is all.')] })
const waitingThread = (): ThreadFacts => thread({ messages: [message('w1', `Pushed ${PR_URL}\nWAITING ON CHECKS: CI for #7 (watch_pull_request)`)] })
const handThread = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({
  threadId: 'hand-1', createdAt: iso(-240 * MIN), updatedAt: iso(-180 * MIN), runs: [{ ...run('completed'), requestedAt: iso(-240 * MIN) }], messages: [message('hand-message', 'Finished.', { createdAt: iso(-120 * MIN) })], ...over,
})

interface FakeClaims { claim(effect: { subject: string; kind: string; instance: string }): Promise<unknown>; confirm(claim: unknown, state: unknown): Promise<string>; release(claim: unknown): Promise<void> }
const claimsOf = (answer: 'claimed' | 'held', log: string[], confirm: 'ok' | 'stale' = 'ok', onClaim: () => void = () => undefined): FakeClaims => ({
  claim: async (effect) => { log.push(`claim:${effect.subject}:${effect.kind}:${effect.instance}`); onClaim(); return answer === 'claimed' ? { claimed: true, claim: { key: 'effect:k', epoch: 1 } } : { claimed: false, reason: 'held', detail: 'held' } },
  confirm: async (_claim, state) => { log.push(`confirm:${JSON.stringify(state)}`); return confirm },
  release: async () => void log.push('release'),
})

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Sent { kind: string; threadId: string; requestId?: string; text?: string; commandId?: string; messageId?: string; rule?: string; pr?: { repo: string; number: number }; modelSelection?: unknown }
interface RigOptions {
  threads: ThreadFacts[]
  prs?: PrSnapshot[]
  issues?: IssueFacts[]
  launches?: LaunchRecord[]
  /** Automation records the ledger already holds (a spent `fix` launch, for one). */
  automation?: AutomationRecord[]
  /** The threads T3 holds a pending runtime request for. */
  pending?: string[]
  /** Whether the agent names pending-requests in its hello (default true). */
  reports?: boolean
  /** Whether the agent serves stop-wakes (default true). */
  serves?: boolean
  /** docketship#4457: the `notes` the agent answers each `stop-wakes` with, one entry per command in order; the last entry answers every later one. Default: no notes. */
  stopNotes?: string[][]
  lease?: { on: boolean }
  /** docketship#4563: the `checks` key of the policy the hub reads for `REPO`. */
  checks?: { ready?: string[]; batch?: string[] }
  claims?: FakeClaims
  failMessages?: number
  failWith?: string
  /** Numbers each failure's message, so no two failed sends repeat an error (docketship#4273). */
  failVary?: boolean
  /** The follow-up model the hub picks for every message. */
  followUp?: { instanceId: string; model: string }
  /** docketship#3234: the agent answers every `settle` command with a `conflict` carrying this message. */
  refuseSettles?: string
  /** Collects the runner's warnings. */
  warns?: string[]
  /** docketship#4254: collects each delivery attempt the runner hands the journal hook. */
  journaled?: DeliveryAttempt[]
  receipt?: boolean
  endingNudges?: boolean
  prState?: 'OPEN' | 'MERGED' | 'CLOSED'
  budget?: { check(story: string, check: 'send'): Promise<unknown> }
  /** The scheduled tasks each reported thread holds; a thread named with undefined reports no `scheduledTasks` (unknown). Default: none. */
  tasks?: Record<string, Tasks | undefined>
  /** Launches another bridge made (the merged ledger's `foreign`). */
  foreign?: LaunchRecord[]
  /** Gives the sources a `version`, which moves with `state.v`. */
  versioned?: boolean
  /** Runs inside the story budget check, between the first derive and the send. */
  onBudget?: (state: { threads: ThreadFacts[] | undefined; v: number }, lease: { on: boolean }) => void
  /** Runs when the fake agent receives a command. */
  onCommand?: (lease: { on: boolean }) => void
  /** Makes the PR state read throw. */
  prStateThrows?: boolean
  onRecord?: () => void
  /** docketship#2977: the machine the hub runs on; the fake agent reports `beta`. Absent: the runner treats every thread as local. */
  hubMachine?: string
  /** Renders the wake through the real `createWakeText`, over a repo template that names this process's execPath in a picker command, instead of the `WAKE <event>` stub. */
  realWake?: boolean
  /** docketship#3686: the `cli.js` path the fake agent's hello names. */
  cliPath?: string
  /** docketship#5334: collects each hand hold the runner reports (thread id and reason). */
  handHolds?: Array<{ threadId: string; reason: string }>
}

async function rig(options: RigOptions) {
  const launches = options.launches ?? [launch(THREAD)]
  const clock = { at: T0 }
  const state: { prs: PrSnapshot[]; threads: ThreadFacts[] | undefined; v: number } = { prs: options.prs ?? [], threads: undefined, v: 0 }
  const reads = { n: 0 }
  const records = new Map<string, AutomationRecord>((options.automation ?? []).map((record, i) => [`seed-${i}`, { ...record, commandId: `seed-${i}` } as AutomationRecord]))
  const ready: string[] = []
  const lease = options.lease ?? { on: true }
  const link = createAgentLink({
    store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })(),
    parkedFor: async () => false, launchedFor: async (id) => launchedByDocketship(launches, id),
  })
  const server = createServer()
  link.attach(server, TOKEN)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const inbox: Sent[] = []
  const receipts = new Set<string>()
  let failed = 0
  let stops = 0
  socket.on('message', (data) => {
    const sent = JSON.parse(String(data)) as Sent
    inbox.push(sent)
    options.onCommand?.(lease)
    if (sent.kind === 'message' && failed < (options.failMessages ?? 0)) {
      failed += 1
      if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: false, error: { code: 'internal', message: `${options.failWith ?? 'T3 down'}${options.failVary === true ? ` (${failed})` : ''}` } }))
      return
    }
    if (sent.kind === 'settle' && options.refuseSettles !== undefined) {
      if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: false, error: { code: 'conflict', message: options.refuseSettles } }))
      return
    }
    if (sent.kind === 'message' && options.receipt !== false && sent.messageId !== undefined) receipts.add(sent.messageId)
    if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: true, result: sent.kind === 'stop-wakes' ? { notes: (options.stopNotes ?? [[]])[Math.min(stops++, (options.stopNotes ?? [[]]).length - 1)] } : {} }))
  })
  const kinds = [...(options.serves === false ? [] : ['stop-wakes']), ...(options.reports === false ? [] : ['pending-requests'])]
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0, ...(kinds.length === 0 ? {} : { commandKinds: kinds }), ...(options.cliPath === undefined ? {} : { cliPath: options.cliPath }) }))
  const pending = new Set(options.pending ?? [])
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: options.threads.map((t) => reported(t, options.reports === false ? undefined : pending.has(t.threadId), options.tasks !== undefined && t.threadId in options.tasks ? (options.tasks[t.threadId] ?? null) : [])) }))
  for (let attempt = 0; attempt < 100 && (await link.list()).length < options.threads.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  const sources = withRowFeed({
      github: () => ({ issues: options.issues ?? [issue()], prs: state.prs, envs: [], problem: null }),
      threads: async () => state.threads ?? (await link.list()).map(threadFactsOf),
      ledger: () => ({ launches, adopted: {}, snoozes: [], automation: [...records.values()], ...(options.foreign === undefined ? {} : { foreign: options.foreign as never }) }),
      ...(options.versioned === true ? { version: () => String(state.v) } : {}),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low', ...(options.checks === undefined ? {} : { checks: options.checks }) } } }),
  }, () => new Date(clock.at))
  // The runner's own reads of the threads are counted; the test feed reads them through the uncounted function above.
  const counted = { ...sources, threads: async () => { reads.n += 1; return sources.threads() } }
  const build = () => createMessageRunner({
    sources: counted,
    holds: async () => lease.on,
    threads: link,
    automation: { record: async (id, record) => { records.set(id, { ...record, commandId: id }); options.onRecord?.() }, mark: async (id, status) => void (records.has(id) && records.set(id, { ...records.get(id)!, status })) },
    claims: (options.claims ?? null) as never,
    ...(options.journaled === undefined ? {} : { journal: (attempt: DeliveryAttempt) => void options.journaled!.push(attempt) }),
    ...(options.handHolds === undefined ? {} : { onHandHold: (threadId: string, reason: string) => void options.handHolds!.push({ threadId, reason }) }),
    inputs: {
      pendingRequests: () => pendingRequestThreads(link),
      wakeText: options.realWake === true ? createWakeText({ optionFor: () => undefined, templates: async () => [{ source: 'repo', text: `Wake {{event}}: run ${process.execPath} ${fileURLToPath(new URL('../../../src/cli.js', import.meta.url))} policy a/b` }], warn: () => undefined }) : async ({ event }) => `WAKE ${event}`,
      wakeReceipt: async (_threadId, messageId) => (receipts.has(messageId) ? messageId : null),
      endingNudges: options.endingNudges ?? true,
    },
    serves: async (_threadId, kind) => link.serves('beta', kind),
    ...(options.hubMachine === undefined ? {} : { hubMachine: options.hubMachine }),
    prState: async () => { if (options.prStateThrows === true) { options.onCommand?.(lease); throw new Error('rate limited') } return options.prState ?? 'OPEN' },
    readyStory: async (subject) => void ready.push(subject),
    storyBudget: { check: async (story: string, check: 'send') => { options.onBudget?.(state, lease); return (options.budget === undefined ? null : await options.budget.check(story, check)) as never } },
    ...(options.followUp === undefined ? {} : { followUpModel: async () => options.followUp as never }),
    newId: (() => { let n = 0; return () => `rec-${++n}` })(),
    now: () => new Date(clock.at),
    ...(options.warns === undefined ? {} : { warn: (line: string) => void options.warns!.push(line) }),
  })
  /** A new runner over the same sources and records: a hub restart loses the runner's memory and nothing else. */
  return { runner: build(), restart: build, sources, clock, inbox, receipts, records, ready, state, reads, link, lease, now: (ms: number) => void (clock.at += ms) }
}

const sentOf = (r: Awaited<ReturnType<typeof rig>>): string[] => r.inbox.map((m) => m.kind)

describe('hub message class (docketship#2256)', () => {
  describe('goal, nudge and wake under the lease', () => {
    it('sends the /goal once while the lease is held, with its own command and message ids, and records the rule', async () => {
      const r = await rig({ threads: [goalThread()] })
      const first = await r.runner.pass()
      expect(first.sent).toEqual([{ rule: 'goal', threadId: THREAD }])
      expect(r.inbox).toMatchObject([{ kind: 'message', threadId: THREAD, text: '/goal x\nWAITING ON CHECKS: review (a)' }])
      expect(r.inbox[0]?.commandId).toBeTypeOf('string')
      expect(r.inbox[0]?.messageId).toBeTypeOf('string')
      expect(r.inbox[0]?.messageId).not.toBe(r.inbox[0]?.commandId)
      expect([...r.records.values()]).toMatchObject([{ threadId: THREAD, rule: 'goal', key: 'g1', status: 'sent', messageId: r.inbox[0]?.messageId }])
      await r.runner.pass()
      await r.restart().pass()
      expect(r.inbox).toHaveLength(1)
    })

    it('sends nothing while the hub does not hold the lease, and reads no record', async () => {
      const r = await rig({ threads: [goalThread()], lease: { on: false } })
      expect(await r.runner.pass()).toEqual({ sent: [], undelivered: [] })
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
    })

    it('sends a row-bound thread with no launch record no goal, row nudge or wake (a deliberate hub rule: the bridge nudges such a thread)', async () => {
      for (const facts of [goalThread(), silentThread(), waitingThread()]) {
        const r = await rig({ threads: [facts], launches: [], prs: [pr({ checks: 'pending' })] })
        await r.runner.pass()
        r.state.prs = [pr({ checks: 'success' })]
        await r.runner.pass()
        expect(r.inbox).toEqual([])
        expect([...r.records.values()].filter((rec) => rec.rule !== 'wake-observation')).toEqual([])
      }
    })

    it('sends the ending nudge to a launched thread whose reply has no ending, and records the reply it answers', async () => {
      const r = await rig({ threads: [silentThread()] })
      await r.runner.pass()
      expect(r.inbox).toMatchObject([{ kind: 'message', text: ENDING_NUDGE }])
      expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'm1', status: 'sent', messageId: r.inbox[0]?.messageId }])
    })

    // docketship#5334: prediction#1677, #1830, #2200 and epic futures-graph#190 read "Ended, nudging" for 8 to 28 days. A PR or epic row has no issue or closing PR to fingerprint, so the nudge's progress
    // fingerprint was one constant, and the first nudge's record blocked every later one while the ending stayed `silent`.
    it('nudges a PR row thread again after it replied with no ending, and stops at the nudge cap', async () => {
      const prKey = `pr:${REPO}#7`
      const prThread = threadIdFor(prKey, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
      const fixLaunch = { ...launch(prThread), subjectKey: prKey, kind: 'fix' } as LaunchRecord
      const silent = (id: string): ThreadFacts => thread({ threadId: prThread, runs: [run('completed')], messages: [message(id, 'I think that is all.')] })
      const r = await rig({ threads: [silent('s1')], prs: [pr({ checks: 'success', closes: [STORY] })], launches: [fixLaunch] })
      await r.runner.pass()
      expect(r.inbox.filter((m) => m.kind === 'message' && m.text === ENDING_NUDGE)).toHaveLength(1)
      r.state.threads = [silent('s2')]
      await r.runner.pass()
      expect(r.inbox.filter((m) => m.kind === 'message' && m.text === ENDING_NUDGE)).toHaveLength(2)
      r.state.threads = [silent('s3')]
      await r.runner.pass()
      expect(r.inbox.filter((m) => m.kind === 'message' && m.text === ENDING_NUDGE)).toHaveLength(2)
    })

    // docketship#3256: a WAITING ON JAMES question whose first sentence breaks the 1b limits gets one nudge that names the sentence and its length.
    it('nudges a thread whose WAITING ON JAMES first sentence is over 100 characters once, naming the sentence and its length, and nudges a short question not at all', async () => {
      const longSentence = 'Should Claude keep the new retry loop in the sync worker or move it into the shared client so that every caller gets the same backoff schedule?'
      expect(longSentence.length).toBeGreaterThan(100)
      const waitingOnJames = (id: string, question: string): ThreadFacts => thread({ runs: [run('completed')], messages: [message(id, `Parked the retry loop.\nWAITING ON JAMES: ${question} The loop is in sync.ts (Claude cannot pick the owner)`)] })
      const r = await rig({ threads: [waitingOnJames('w1', longSentence)] })
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
      expect(r.inbox[0]).toMatchObject({ kind: 'message', threadId: THREAD })
      expect(r.inbox[0]?.text).toContain(longSentence)
      expect(r.inbox[0]?.text).toContain(`the sentence is ${longSentence.length} characters (over 100)`)
      expect(r.inbox[0]?.text).not.toBe(ENDING_NUDGE)
      expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'w1', status: 'sent' }])
      await r.runner.pass()
      await r.restart().pass()
      expect(r.inbox).toHaveLength(1)
      r.state.threads = [waitingOnJames('w2', 'Should the retry loop move into the shared client?')]
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
    })

    // docketship#55: a WAITING ON JAMES ending with no `Recommendation:` line gets one nudge asking for it, once per assistant message; a thread that wrote the line gets none.
    it('nudges a thread whose WAITING ON JAMES message has no Recommendation line once, and nudges one that wrote the line not at all', async () => {
      const waiting = (id: string, body: string): ThreadFacts => thread({ runs: [run('completed')], messages: [message(id, `${body}\nWAITING ON JAMES: Should the retry loop move into the shared client? The loop is in sync.ts (Claude cannot pick the owner)`)] })
      const r = await rig({ threads: [waiting('n1', 'Parked the retry loop.')] })
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
      expect(r.inbox[0]).toMatchObject({ kind: 'message', threadId: THREAD })
      expect(r.inbox[0]?.text).toContain('Recommendation: <option>, because <one fact>.')
      expect(r.inbox[0]?.text).not.toBe(ENDING_NUDGE)
      expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'n1', status: 'sent' }])
      await r.runner.pass()
      await r.restart().pass()
      expect(r.inbox).toHaveLength(1)
      const written = await rig({ threads: [waiting('n2', 'Parked the retry loop.\nRecommendation: Move it, because the shared client already owns backoff.')] })
      await written.runner.pass()
      expect(written.inbox).toHaveLength(0)
    })

    // docketship#3457: a brief stored on the story's issue that breaks the Recommendation rule gets one nudge per assistant message, naming the failed rule.
    it('nudges a thread whose stored brief breaks the Recommendation rule once per assistant message, naming the rule, and nudges a passing brief not at all', async () => {
      const brief = (recommendation: string): Brief => ({ head: null, parts: { what: 'Retry loop placement.', why: 'Owner-only: architecture', evidence: 'CI green', recommendation, options: '- Keep it: stays in sync.ts\n- Move it (Recommended): moves into the shared client' } })
      const parked = (id: string): ThreadFacts => thread({ runs: [run('completed')], messages: [message(id, 'Parked the retry loop.\nRecommendation: Keep it, because the loop is small.\nWAITING ON JAMES: Should the retry loop move into the shared client? The loop is in sync.ts (Claude cannot pick the owner)')] })
      const r = await rig({ threads: [parked('b1')], issues: [issue({ brief: brief('Keep it, because the loop is small.') })] })
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
      expect(r.inbox[0]).toMatchObject({ kind: 'message', threadId: THREAD })
      expect(r.inbox[0]?.text).toContain('the Recommendation opens with "Keep it, because the loop is small." but the option marked (Recommended) is "Move it"')
      expect(r.inbox[0]?.text).toContain(`${REPO} 5 --file <path>`)
      expect(r.inbox[0]?.text).not.toBe(ENDING_NUDGE)
      expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'b1', status: 'sent' }])
      await r.runner.pass()
      await r.restart().pass()
      expect(r.inbox).toHaveLength(1)
      const passing = await rig({ threads: [parked('b2')], issues: [issue({ brief: brief('Move it, because the shared client already owns backoff.') })] })
      await passing.runner.pass()
      expect(passing.inbox).toHaveLength(0)
    })

    // reqts/conflict-rebase-launch.md: a conflicting PR whose thread ended waiting on a merge, a person or the owner gets one rebase nudge per head sha.
    describe('rebase nudge for a conflicting PR (reqts/conflict-rebase-launch.md)', () => {
      const PR_KEY = `pr:${REPO}#7`
      const PR_THREAD = threadIdFor(PR_KEY, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
      const fixLaunch = { ...launch(PR_THREAD), subjectKey: PR_KEY, kind: 'fix' } as LaunchRecord
      const waiting = (line: string, id = 'r1'): ThreadFacts => thread({ threadId: PR_THREAD, runs: [run('completed')], messages: [message(id, `Fixed the checks.\n${line}`)] })
      const conflicting = (sha: string): PrSnapshot => pr({ mergeable: 'CONFLICTING', checks: 'success', closes: [STORY], headSha: sha.repeat(40) })
      const nudges = (r: Awaited<ReturnType<typeof rig>>) => r.inbox.filter((m) => m.kind === 'message' && (m.text ?? '').includes('Rebase this branch onto origin/develop'))

      it.each([
        ['merge', 'WAITING ON MERGE #2184: the coverage-map story must close before this PR shows green'],
        ['person', 'WAITING ON PERSON @kiya-rah: the answers to Q1 to Q5 in the PR body'],
        ['james', 'WAITING ON JAMES: press the grant-budget button on this story (Claude cannot press it)'],
      ])('sends a thread that ended waiting on %s one rebase nudge, and no second one for the same head sha', async (_kind, line) => {
        const r = await rig({ threads: [waiting(line)], prs: [conflicting('a')], launches: [fixLaunch] })
        await r.runner.pass()
        expect(nudges(r)).toHaveLength(1)
        expect(nudges(r)[0]).toMatchObject({ kind: 'message', threadId: PR_THREAD })
        expect([...r.records.values()].filter((rec) => rec.rule === 'nudge')).toMatchObject([{ threadId: PR_THREAD, status: 'sent' }])
        await r.runner.pass()
        await r.restart().pass()
        expect(nudges(r)).toHaveLength(1)
      })

      it('nudges again for a new head sha that conflicts again, and stops at the nudge cap', async () => {
        const line = 'WAITING ON MERGE #2184: the coverage-map story'
        const r = await rig({ threads: [waiting(line, 'r1')], prs: [conflicting('a')], launches: [fixLaunch] })
        await r.runner.pass()
        // The thread rebased, pushed a new head and ended with a new reply; develop moved again and the PR conflicts again.
        r.state.threads = [waiting(line, 'r2')]
        r.state.prs = [conflicting('b')]
        await r.runner.pass()
        expect(nudges(r)).toHaveLength(2)
        r.state.threads = [waiting(line, 'r3')]
        r.state.prs = [conflicting('c')]
        await r.runner.pass()
        expect(nudges(r)).toHaveLength(2)
      })

      // docketship#5334: prediction#2339, #2531 and #2701 read "Rebasing" for days. Each had one rebase nudge on its head sha, the thread replied without pushing (or the base moved again under the same head), and the head-sha bound sent nothing more.
      it('sends a second rebase nudge for the same head sha once the thread replied to the first without pushing, and stops at the nudge cap', async () => {
        const line = 'WAITING ON JAMES: press the grant-budget button on this story (Claude cannot press it)'
        const r = await rig({ threads: [waiting(line, 'r1')], prs: [conflicting('a')], launches: [fixLaunch] })
        await r.runner.pass()
        expect(nudges(r)).toHaveLength(1)
        r.state.threads = [waiting(line, 'r2')]
        await r.runner.pass()
        expect(nudges(r)).toHaveLength(2)
        await r.runner.pass()
        await r.restart().pass()
        expect(nudges(r)).toHaveLength(2)
        r.state.threads = [waiting(line, 'r3')]
        await r.runner.pass()
        expect(nudges(r)).toHaveLength(2)
      })

      // docketship#4417: a limit or brief nudge sent before the conflict appeared already names the thread's newest reply; the rebase message still goes once for the head sha.
      it.each([
        ['merge', 'WAITING ON MERGE #2184: the coverage-map story must close before this PR shows green'],
        ['person', 'WAITING ON PERSON @kiya-rah: the answers to Q1 to Q5 in the PR body'],
        ['james', 'WAITING ON JAMES: press the grant-budget button on this story (Claude cannot press it)'],
      ])('sends a thread that ended waiting on %s and got an earlier nudge on its newest reply one rebase nudge for the head sha', async (_kind, line) => {
        const earlier = { threadId: PR_THREAD, rule: 'nudge', key: 'r1', value: '0123456789ab', status: 'sent', at: iso(-30 * MIN) } as AutomationRecord
        const r = await rig({ threads: [waiting(line, 'r1')], prs: [conflicting('a')], launches: [fixLaunch], automation: [earlier] })
        await r.runner.pass()
        expect(nudges(r)).toHaveLength(1)
        expect(nudges(r)[0]).toMatchObject({ kind: 'message', threadId: PR_THREAD })
        await r.runner.pass()
        await r.restart().pass()
        expect(nudges(r)).toHaveLength(1)
      })

      it('sends nothing to a thread whose PR does not conflict, or whose wait names CI', async () => {
        const clean = await rig({ threads: [waiting('WAITING ON MERGE #2184: the coverage-map story')], prs: [pr({ checks: 'success', closes: [STORY] })], launches: [fixLaunch] })
        await clean.runner.pass()
        expect(nudges(clean)).toHaveLength(0)
        const ci = await rig({ threads: [waiting('WAITING ON CHECKS: CI for #7 (watch_pull_request)')], prs: [conflicting('a')], launches: [fixLaunch] })
        await ci.runner.pass()
        expect(nudges(ci)).toHaveLength(0)
      })

      // reqts/conflict-rebase-launch.md, "A merge-hold ask": the Fix scan owns a merge-hold ask while it owes the head sha a Fix (docketship#4323); after that the thread gets the rebase nudge.
      describe('a thread that ended on a merge-hold ask', () => {
        const hold = 'WAITING ON JAMES: merge hold `.github/workflows/**` on PR #7 (the Merge button on the PR row is the approval)'
        // The conflict-only Fix of the head sha has run, so the Fix scan owes it nothing.
        const fixSpentOn = (sha: string): AutomationRecord => ({ threadId: PR_KEY, rule: 'fix', key: sha.repeat(40), value: 'conflict', at: iso(-30 * MIN) }) as AutomationRecord
        const checksFixOn = (sha: string): AutomationRecord => ({ ...fixSpentOn(sha), value: null }) as AutomationRecord

        it('gets one rebase nudge per head sha once its Fix is spent, and the text keeps the hold for the owner', async () => {
          const r = await rig({ threads: [waiting(hold)], prs: [conflicting('a')], launches: [fixLaunch], automation: [fixSpentOn('a')] })
          await r.runner.pass()
          expect(nudges(r)).toHaveLength(1)
          expect(nudges(r)[0]).toMatchObject({ kind: 'message', threadId: PR_THREAD })
          const text = nudges(r)[0]?.text ?? ''
          expect(text).toContain('git push --force-with-lease')
          expect(text).toContain("both sides' behavior survives")
          expect(text).toMatch(/merge hold stays/i)
          expect(text).toMatch(/do not merge/i)
          await r.runner.pass()
          await r.restart().pass()
          expect(nudges(r)).toHaveLength(1)
          expect(r.inbox.filter((m) => m.kind !== 'message')).toEqual([])
        })

        it('nudges again for a new head sha whose Fix is spent, and stops at the nudge cap', async () => {
          const r = await rig({ threads: [waiting(hold, 'r1')], prs: [conflicting('a')], launches: [fixLaunch], automation: [fixSpentOn('a'), fixSpentOn('b'), fixSpentOn('c')] })
          await r.runner.pass()
          r.state.threads = [waiting(hold, 'r2')]
          r.state.prs = [conflicting('b')]
          await r.runner.pass()
          expect(nudges(r)).toHaveLength(2)
          r.state.threads = [waiting(hold, 'r3')]
          r.state.prs = [conflicting('c')]
          await r.runner.pass()
          expect(nudges(r)).toHaveLength(2)
        })

        it('sends no message at all while the Fix scan owes a spent head sha its conflict-only Fix', async () => {
          const owed = await rig({ threads: [waiting(hold)], prs: [conflicting('a')], launches: [fixLaunch], automation: [checksFixOn('a')] })
          await owed.runner.pass()
          expect(owed.inbox).toEqual([])
        })

        it('sends the rebase message to a PR that has used its Fix threads, whatever the head is owed', async () => {
          const exhausted = { threadId: PR_KEY, rule: 'fix-exhausted', key: 'a'.repeat(40), value: null, at: iso(-20 * MIN) } as AutomationRecord
          const r = await rig({ threads: [waiting(hold)], prs: [conflicting('a')], launches: [fixLaunch], automation: [checksFixOn('a'), exhausted] })
          await r.runner.pass()
          expect(nudges(r)).toHaveLength(1)
        })

        it('sends the rebase message once a conflict beside a process-only check has had its conflict-only Fix', async () => {
          const processOnly = { ...conflicting('a'), checks: 'failure', failingChecks: [{ name: 'moscow-review', signature: 'FAILURE' }] } as PrSnapshot
          const r = await rig({ threads: [waiting(hold)], prs: [processOnly], launches: [fixLaunch], automation: [fixSpentOn('a')] })
          await r.runner.pass()
          expect(nudges(r)).toHaveLength(1)
        })

        it('sends nothing while the Fix scan still owes the head sha a Fix, or when the PR does not conflict', async () => {
          const unspent = await rig({ threads: [waiting(hold)], prs: [conflicting('b')], launches: [fixLaunch], automation: [fixSpentOn('a')] })
          await unspent.runner.pass()
          expect(nudges(unspent)).toHaveLength(0)
          const clean = await rig({ threads: [waiting(hold)], prs: [pr({ checks: 'success', closes: [STORY], headSha: 'a'.repeat(40) })], launches: [fixLaunch], automation: [fixSpentOn('a')] })
          await clean.runner.pass()
          expect(nudges(clean)).toHaveLength(0)
        })
      })
    })

    // docketship#4416: `hub serve` runs with endingNudges off, and a nudge it never sent read `sent`, so the thread was never woken and the reply counted as nudged.
    describe('a nudge is recorded sent only once it reached its thread (docketship#4416)', () => {
      it('sends no ending nudge while endingNudges is off, marks its record dropped, and does not decide it again', async () => {
        const r = await rig({ threads: [silentThread()], endingNudges: false })
        await r.runner.pass()
        expect(r.inbox).toEqual([])
        expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'm1', status: 'dropped' }])
        await r.runner.pass()
        await r.restart().pass()
        expect(r.inbox).toEqual([])
        expect(r.records.size).toBe(1)
      })

      it('sends a nudge that carries its own text while endingNudges is off, and marks it sent', async () => {
        const longSentence = 'Should Claude keep the new retry loop in the sync worker or move it into the shared client so that every caller gets the same backoff schedule?'
        const waitingOnJames = thread({ runs: [run('completed')], messages: [message('w1', `Parked the retry loop.\nWAITING ON JAMES: ${longSentence} The loop is in sync.ts (Claude cannot pick the owner)`)] })
        const r = await rig({ threads: [waitingOnJames], endingNudges: false })
        await r.runner.pass()
        expect(r.inbox).toHaveLength(1)
        expect(r.inbox[0]?.text).toContain(longSentence)
        expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'w1', status: 'sent', messageId: r.inbox[0]?.messageId }])
      })

      it('leaves a nudge pending when T3 reports no receipt for its message', async () => {
        const r = await rig({ threads: [silentThread()], receipt: false })
        await r.runner.pass()
        expect(r.inbox).toMatchObject([{ kind: 'message', text: ENDING_NUDGE }])
        expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'm1', status: 'pending', attempts: 1 }])
      })
    })

    it('records a PR first seen, then wakes the waiting thread once when its checks go pending to success', async () => {
      const r = await rig({ threads: [waitingThread()], prs: [pr({ checks: 'pending' })] })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect([...r.records.values()]).toMatchObject([{ rule: 'wake-observation', value: expect.stringMatching(/^pending\|MERGEABLE\|/) }])
      r.state.prs = [pr({ checks: 'success' })]
      expect((await r.runner.pass()).sent).toEqual([{ rule: 'wake', threadId: THREAD }])
      expect(r.inbox).toMatchObject([{ kind: 'message', text: 'WAKE checks finished: success' }])
      expect([...r.records.values()].find((rec) => rec.rule === 'wake')).toMatchObject({ status: 'sent', messageId: r.inbox[0]?.messageId })
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
    })

    // docketship#2977: the wake text names `node` for a thread on another machine, and the hub's own execPath for a thread on the hub's machine.
    describe('wake on another machine (docketship#2977)', () => {
      const cli = fileURLToPath(new URL('../../../src/cli.js', import.meta.url))
      const woken = async (hubMachine: string | undefined) => {
        const r = await rig({ threads: [waitingThread()], prs: [pr({ checks: 'pending' })], realWake: true, ...(hubMachine === undefined ? {} : { hubMachine }) })
        await r.runner.pass()
        r.state.prs = [pr({ checks: 'success' })]
        await r.runner.pass()
        // The first line is the template's; the runner appends a `Merge:` line below it (#818).
        return r.inbox.filter((m) => m.kind === 'message').map((m) => (m.text ?? '').split('\n')[0])
      }

      it('sends a wake for a thread whose agent machine is not the hub\'s through the remote form: `node` in each picker command, no hub execPath', async () => {
        const [text] = await woken('alpha')
        expect(text).toBe(`Wake checks finished: success: run node ${cli} policy a/b`)
      })

      // docketship#3686: the agent's hello names the `cli.js` its machine runs from; the wake names that path after `node`.
      it('names the cli.js the thread\'s agent reported in hello, after `node`', async () => {
        const r = await rig({ threads: [waitingThread()], prs: [pr({ checks: 'pending' })], realWake: true, hubMachine: 'alpha', cliPath: '/opt/example/live/dist/cli.js' })
        await r.runner.pass()
        r.state.prs = [pr({ checks: 'success' })]
        await r.runner.pass()
        const [text] = r.inbox.filter((m) => m.kind === 'message').map((m) => (m.text ?? '').split('\n')[0])
        expect(text).toBe('Wake checks finished: success: run node /opt/example/live/dist/cli.js policy a/b')
      })

      it('keeps the execPath form for a thread on the hub\'s own machine, compared without case', async () => {
        const [text] = await woken('BETA')
        expect(text).toBe(`Wake checks finished: success: run ${process.execPath} ${cli} policy a/b`)
      })

      it('keeps the execPath form when the runner is given no hub machine', async () => {
        const [text] = await woken(undefined)
        expect(text).toBe(`Wake checks finished: success: run ${process.execPath} ${cli} policy a/b`)
      })
    })

    it('leaves a wake pending when T3 reports no receipt for its message', async () => {
      const r = await rig({ threads: [waitingThread()], prs: [pr({ checks: 'pending' })], receipt: false })
      await r.runner.pass()
      r.state.prs = [pr({ checks: 'failure' })]
      await r.runner.pass()
      expect([...r.records.values()].find((rec) => rec.rule === 'wake')).toMatchObject({ status: 'pending', attempts: 1 })
    })

    // docketship#4482: the goal reads sent only when T3 holds a user message under the dispatched message id.
    it('leaves a /goal pending when T3 reports no receipt for its message', async () => {
      const r = await rig({ threads: [goalThread()], receipt: false })
      const pass = await r.runner.pass()
      expect(pass.sent).toEqual([])
      expect([...r.records.values()].find((rec) => rec.rule === 'goal')).toMatchObject({ status: 'pending', attempts: 1 })
    })

    it('marks a pending /goal sent without a second dispatch when its receipt appears before the retry', async () => {
      const r = await rig({ threads: [goalThread()], receipt: false })
      await r.runner.pass()
      r.receipts.add(r.inbox[0]!.messageId as string)
      r.now(10 * 60_000)
      await r.runner.pass()
      expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
      expect([...r.records.values()].find((rec) => rec.rule === 'goal')).toMatchObject({ status: 'sent' })
    })

    it('marks a /goal sent when T3 reports a receipt under the dispatched message id', async () => {
      const r = await rig({ threads: [goalThread()] })
      const pass = await r.runner.pass()
      expect(pass.sent).toEqual([{ rule: 'goal', threadId: THREAD }])
      expect([...r.records.values()].find((rec) => rec.rule === 'goal')).toMatchObject({ status: 'sent', messageId: r.inbox[0]?.messageId })
    })

    it('sends no goal while the story budget is spent', async () => {
      const r = await rig({ threads: [goalThread()], budget: { check: async () => ({ limit: 'turns', spent: 9, budget: 8 }) } })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
    })
  })

  describe('stop-wakes', () => {
    const stopThread = (): ThreadFacts => thread({ messages: [message('read-failed', `WAITING ON CHECKS: ${PR_URL} (watch_pull_request)`)] })

    it('stops the wake sources of a merged PR after recording the rule, naming the PR in the command', async () => {
      const r = await rig({ threads: [stopThread()], prState: 'MERGED' })
      await r.runner.pass()
      expect(r.inbox).toMatchObject([{ kind: 'stop-wakes', threadId: THREAD, pr: { repo: REPO, number: 7 } }])
      expect([...r.records.values()]).toMatchObject([{ rule: 'stop-wakes', key: `${REPO.toLowerCase()}#7`, status: 'sent' }])
    })

    it('leaves the wake sources alone while the PR is open', async () => {
      const r = await rig({ threads: [stopThread()], prState: 'OPEN' })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
    })

    it.each([
      ['a check-back delete', 'check-back delete failed for "check PR 7" (task-1): T3 down'],
      ['the check-back list', 'check-back list failed: Unknown request tag scheduledTasks.list'],
    ])('(#4457) keeps the record pending when %s failed, logs the thread and the note, and sends the command again after the backoff', async (_name, note) => {
      const warns: string[] = []
      const r = await rig({ threads: [stopThread()], prState: 'MERGED', warns, stopNotes: [[note], ['deleted check-back "check PR 7" (task-1)']] })
      await r.runner.pass()
      expect(sentOf(r)).toEqual(['stop-wakes'])
      expect([...r.records.values()]).toMatchObject([{ rule: 'stop-wakes', status: 'pending', attempts: 1 }])
      expect(warns.some((w) => w.includes(THREAD) && w.includes(note))).toBe(true)
      await r.restart().pass()
      expect(sentOf(r)).toEqual(['stop-wakes'])
      r.now(60_000)
      await r.restart().pass()
      expect(sentOf(r)).toEqual(['stop-wakes', 'stop-wakes'])
      expect([...r.records.values()]).toMatchObject([{ rule: 'stop-wakes', status: 'sent', attempts: 2 }])
    })

    it('(#4457) records a stop-wakes whose notes report only deletions and a stopped PR watch as sent on the first attempt', async () => {
      const r = await rig({ threads: [stopThread()], prState: 'MERGED', stopNotes: [['deleted check-back "check PR 7" (task-1)', `stopped PR watch on ${REPO}#7`]] })
      await r.runner.pass()
      expect([...r.records.values()]).toMatchObject([{ rule: 'stop-wakes', status: 'sent', attempts: 1 }])
    })

    it('does not send stop-wakes to an agent that does not serve it, and leaves the record pending', async () => {
      const r = await rig({ threads: [stopThread()], prState: 'MERGED', serves: false })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect([...r.records.values()]).toMatchObject([{ rule: 'stop-wakes', status: 'pending' }])
    })
  })

  describe('hand rules and the pending-request guard', () => {
    it('settles an idle hand thread the agent reports no pending request for, naming settle-hand as the rule', async () => {
      const r = await rig({ threads: [handThread()], launches: [], issues: [], pending: [] })
      await r.runner.pass()
      expect(r.inbox).toMatchObject([{ kind: 'settle', threadId: 'hand-1', rule: 'settle-hand' }])
      expect([...r.records.values()]).toMatchObject([{ rule: 'settle-hand', status: 'sent' }])
    })

    it.each([
      ['a pin', 'thread hand-1 is pinned; unpin it to settle it'],
      ['Do not settle', 'thread hand-1 is marked Do not settle (autoSettleDisabledAt is set)'],
    ])('(#3234) a settle-hand the agent refuses with a conflict naming %s is dropped on the first attempt, with one warning, and never resent', async (_name, refusal) => {
      const warns: string[] = []
      const r = await rig({ threads: [handThread()], launches: [], issues: [], pending: [], refuseSettles: refusal, warns })
      await r.runner.pass()
      expect(sentOf(r)).toEqual(['settle'])
      expect([...r.records.values()]).toMatchObject([{ rule: 'settle-hand', status: 'dropped' }])
      expect(warns.filter((w) => w.includes('settle-hand'))).toHaveLength(1)
      // Five minutes apart for 25 minutes: a pending record would be resent on its 1, 2, 4, 8 and 16 minute backoff. The hand rule's own single re-offer (docketship#1651) opens at 30 minutes and is a new record, not this one.
      for (let pass = 0; pass < 5; pass += 1) {
        r.now(5 * MINUTE)
        await r.restart().pass()
      }
      expect(sentOf(r)).toEqual(['settle'])
      expect(warns.filter((w) => w.includes('settle-hand'))).toHaveLength(1)
    })

    it('(#3234) a settle-hand refused with a conflict that names neither a pin nor Do not settle stays pending for a retry', async () => {
      const r = await rig({ threads: [handThread()], launches: [], issues: [], pending: [], refuseSettles: 'the thread has no active run' })
      await r.runner.pass()
      expect([...r.records.values()]).toMatchObject([{ rule: 'settle-hand', status: 'pending' }])
    })

    it('settles nothing while the agent reports a pending runtime request for the thread', async () => {
      const r = await rig({ threads: [handThread()], launches: [], issues: [], pending: ['hand-1'] })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
    })

    // docketship#5334: the hub kept no trace of why a hand thread stayed open, so `explain hand:<id>` read empty for every thread started after the bridges went (2026-11-08).
    it('reports why a hand thread is held, and reports no thread that a launch or a row carries', async () => {
      const handHolds: Array<{ threadId: string; reason: string }> = []
      const waitingHand = handThread({ messages: [message('hand-message', 'Done.\nWAITING ON OWNER: pick the branch name (Claude cannot choose it)', { createdAt: iso(-120 * MIN) })] })
      const r = await rig({ threads: [waitingHand, goalThread()], launches: [launch(THREAD)], issues: [], handHolds })
      await r.runner.pass()
      expect(handHolds).toEqual([{ threadId: 'hand-1', reason: 'the newest assistant message ends in a WAITING ON line' }])
    })

    const askThread = (): ThreadFacts => handThread({ messages: [message('hand-message', 'Should I file a separate issue? I can do that next.', { createdAt: iso(-120 * MIN) })] })

    it('sends the hand nudge to an idle hand thread whose last reply ends in a question, and nothing else, as the bridge does', async () => {
      const r = await rig({ threads: [askThread()], launches: [], issues: [], pending: [] })
      expect((await r.runner.pass()).sent).toEqual([{ rule: 'nudge', threadId: 'hand-1' }])
      expect(r.inbox).toMatchObject([{ kind: 'message', threadId: 'hand-1', text: ENDING_NUDGE }])
      expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', key: 'hand-message', status: 'sent', messageId: r.inbox[0]?.messageId, payload: { action: { subject: 'hand:hand-1' } } }])
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
    })

    it('sends no hand nudge while a runtime request is pending or the agent does not report', async () => {
      for (const over of [{ pending: ['hand-1'] }, { reports: false }]) {
        const r = await rig({ threads: [askThread()], launches: [], issues: [], ...over })
        await r.runner.pass()
        expect(r.inbox).toEqual([])
      }
    })

    it('acts on a hand thread only when its scheduled tasks are known and empty', async () => {
      const task = [{ id: 't1', title: 'check back', threadId: 'hand-1' }]
      const cases: Array<[Tasks | undefined, number]> = [[[], 1], [task, 0], [undefined, 0]]
      for (const [tasks, sent] of cases) {
        const r = await rig({ threads: [handThread()], launches: [], issues: [], tasks: { 'hand-1': tasks } })
        await r.runner.pass()
        expect(r.inbox).toHaveLength(sent)
      }
    })

    it('leaves a hand thread another bridge launched (the merged ledger\'s foreign launches) alone', async () => {
      for (const facts of [handThread(), askThread()]) {
        const r = await rig({ threads: [facts], launches: [], issues: [], foreign: [launch('hand-1')] })
        await r.runner.pass()
        expect(r.inbox).toEqual([])
        expect(r.records.size).toBe(0)
      }
    })

    it('fails closed for an agent that does not report requests: the hand thread is settled by nobody', async () => {
      const r = await rig({ threads: [handThread()], launches: [], issues: [], reports: false })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
    })

    it('treats a thread as pending unless a reporting agent flagged it false', async () => {
      const reporting = await rig({ threads: [handThread(), handThread({ threadId: 'hand-2' })], launches: [], issues: [], pending: ['hand-2'] })
      expect([...(await pendingRequestThreads(reporting.link))]).toEqual(['hand-2'])
      const silent = await rig({ threads: [handThread()], launches: [], issues: [], reports: false })
      expect([...(await pendingRequestThreads(silent.link))]).toEqual(['hand-1'])
    })

    it('reports each input a missing wiring leaves out, including the pending-request report', () => {
      expect(missingMessageInputs({ wakeText: async () => '', wakeReceipt: async () => null, endingNudges: true })).toEqual(['pendingRequests'])
      expect(missingMessageInputs({ pendingRequests: () => new Set<string>(), wakeReceipt: async () => null, endingNudges: false })).toEqual(['wakeText'])
      expect(missingMessageInputs({})).toEqual(['pendingRequests', 'wakeText', 'wakeReceipt', 'endingNudges'])
    })
  })

  describe('settle-undelivered', () => {
    const waitingFailure = async (failWith: string, failMessages: number, failVary = false) => {
      const r = await rig({ threads: [waitingThread()], prs: [pr({ checks: 'pending' })], failMessages, failWith, failVary })
      await r.runner.pass()
      r.state.prs = [pr({ checks: 'failure' })]
      await r.runner.pass()
      return r
    }

    it('returns the story to ready, settles the thread and stops its wake sources when a provider instance is disabled', async () => {
      const r = await waitingFailure('provider instance "codex" is disabled', 1)
      expect(r.ready).toEqual([STORY])
      expect(sentOf(r)).toEqual(['message', 'settle', 'stop-wakes'])
      expect(r.inbox[1]).toMatchObject({ rule: 'settle-undelivered' })
      const recs = [...r.records.values()]
      expect(recs.find((rec) => rec.rule === 'wake')).toMatchObject({ status: 'dropped' })
      expect(recs.find((rec) => rec.rule === 'settle-undelivered')).toMatchObject({ status: 'sent', key: recs.find((rec) => rec.rule === 'wake')?.commandId })
      await r.runner.pass()
      expect(r.ready).toHaveLength(1)
    })

    it.each([
      ['a pin', 'thread dk.x is pinned; unpin it to settle it'],
      ['Do not settle', 'thread dk.x is marked Do not settle (autoSettleDisabledAt is set)'],
    ])('(#3234) a settle-undelivered the agent refuses with a conflict naming %s is dropped on the first attempt, with one warning, and never resent', async (_name, refusal) => {
      const warns: string[] = []
      const r = await rig({ threads: [waitingThread()], prs: [pr({ checks: 'pending' })], failMessages: 1, failWith: 'provider instance "codex" is disabled', refuseSettles: refusal, warns })
      await r.runner.pass()
      r.state.prs = [pr({ checks: 'failure' })]
      await r.runner.pass()
      expect(sentOf(r)).toEqual(['message', 'settle'])
      expect([...r.records.values()].find((rec) => rec.rule === 'settle-undelivered')).toMatchObject({ status: 'dropped' })
      expect(warns.filter((w) => w.includes('settle-undelivered'))).toHaveLength(1)
      for (let pass = 0; pass < 6; pass += 1) {
        r.now(10 * MINUTE)
        await r.restart().pass()
      }
      expect(sentOf(r)).toEqual(['message', 'settle'])
      expect(warns.filter((w) => w.includes('settle-undelivered'))).toHaveLength(1)
    })

    it('sends the wake again on the thread\'s own model when T3 has the hub\'s picked provider disabled, and settles nothing (owner, 2026-11-15)', async () => {
      const pick = { instanceId: 'claudeAgent_2', model: 'claude-sonnet-5-5' }
      const r = await rig({ threads: [waitingThread()], prs: [pr({ checks: 'pending' })], failMessages: 1, failWith: 'Provider instance "claudeAgent_2" is disabled for project p1.', followUp: pick })
      await r.runner.pass()
      r.state.prs = [pr({ checks: 'failure' })]
      await r.runner.pass()
      expect(sentOf(r)).toEqual(['message', 'message'])
      expect(r.inbox.filter((m) => m.kind === 'message').map((m) => m.modelSelection)).toEqual([pick, undefined])
      expect(r.ready).toEqual([])
    })

    // docketship#4273: a wake whose second send fails with the first one's error is settled as undelivered, the recovery written before the wake is dropped.
    it('settles an undelivered wake after a second failed send with the same error, once', async () => {
      const r = await waitingFailure('T3 down', 5)
      r.now(MINUTE)
      await r.runner.pass()
      expect(r.ready).toEqual([STORY])
      expect(sentOf(r).filter((kind) => kind === 'message')).toHaveLength(2)
      expect(sentOf(r).filter((kind) => kind === 'settle')).toHaveLength(1)
      const recs = [...r.records.values()]
      expect(recs.find((rec) => rec.rule === 'wake')).toMatchObject({ status: 'dropped' })
      for (const minutes of [2, 4]) {
        r.now(minutes * MINUTE)
        await r.runner.pass()
      }
      expect(sentOf(r).filter((kind) => kind === 'message')).toHaveLength(2)
      expect(r.ready).toHaveLength(1)
    })

    it('settles an undelivered wake after five failed sends with different errors, once', async () => {
      const r = await waitingFailure('T3 down', 5, true)
      for (const minutes of [1, 2, 4, 8]) {
        r.now(minutes * MINUTE)
        await r.runner.pass()
      }
      expect(r.ready).toEqual([STORY])
      expect(sentOf(r).filter((kind) => kind === 'message')).toHaveLength(5)
      expect(sentOf(r).filter((kind) => kind === 'settle')).toHaveLength(1)
      await r.runner.pass()
      expect(r.ready).toHaveLength(1)
    })
  })

  describe('lease, claim and outbox', () => {
    it('takes the bridge\'s effect claim before the send and keeps {action, claim} in the pending payload of a failed send', async () => {
      const log: string[] = []
      const r = await rig({ threads: [goalThread()], claims: claimsOf('claimed', log), failMessages: 1 })
      await r.runner.pass()
      expect(log).toEqual([`claim:${STORY}:wake:${THREAD}:goal:g1::`])
      const record = [...r.records.values()][0]
      expect(record).toMatchObject({ rule: 'goal', status: 'pending', attempts: 1 })
      expect(record?.payload).toMatchObject({ action: { rule: 'goal', threadId: THREAD, condition: 'x\nWAITING ON CHECKS: review (a)' }, claim: { key: 'effect:k', epoch: 1 } })
    })

    it('sends nothing and writes no record when another process holds the claim', async () => {
      const r = await rig({ threads: [goalThread()], claims: claimsOf('held', []) })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
    })

    it('stops when the lease flips during the claim: no record, no command, and the claim is freed', async () => {
      const lease = { on: true }
      const log: string[] = []
      const r = await rig({ threads: [goalThread()], lease, claims: claimsOf('claimed', log, 'ok', () => { lease.on = false }) })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
      expect(log).toContain('release')
    })

    it('stops when the lease flips while the record is written: the command is not sent and the record stays pending for the next owner', async () => {
      const lease = { on: true }
      const r = await rig({ threads: [goalThread()], lease, onRecord: () => { lease.on = false } })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect([...r.records.values()]).toMatchObject([{ rule: 'goal', status: 'pending' }])
    })

    it('stops when the lease flips during the budget check (which can park through GitHub): nothing is claimed, recorded or sent', async () => {
      const log: string[] = []
      const r = await rig({ threads: [goalThread()], claims: claimsOf('claimed', log), onBudget: (_state, lease) => { lease.on = false } })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(r.records.size).toBe(0)
      expect(log).toEqual([])
    })

    it('does not ask the budget to check once the lease is gone', async () => {
      const r = await rig({ threads: [goalThread()], lease: { on: false } })
      await r.runner.pass()
      expect(r.records.size).toBe(0)
    })

    it('writes no stop-wakes failure note when the lease flips during the PR state read', async () => {
      const r = await rig({ threads: [thread({ messages: [message('read-failed', `WAITING ON CHECKS: ${PR_URL} (watch_pull_request)`)] })], prStateThrows: true, onCommand: (lease) => { lease.on = false } })
      await r.runner.pass()
      expect(r.records.size).toBe(0)
    })

    it('leaves the record pending, for the next owner to resend with the same ids, when the lease flips after the send', async () => {
      const r = await rig({ threads: [goalThread()], onCommand: (lease) => { lease.on = false } })
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
      expect([...r.records.values()]).toMatchObject([{ rule: 'goal', status: 'pending' }])
    })

    it.each([true, false])('skips a thread that stopped being due after the first derive, before any claim or record (versioned sources: %s)', async (versioned) => {
      const log: string[] = []
      const r = await rig({ threads: [goalThread()], claims: claimsOf('claimed', log), versioned, onBudget: (state) => { state.threads = [goalThread({ settledAt: iso(-MIN) })]; state.v += 1 } })
      await r.runner.pass()
      expect(r.inbox).toEqual([])
      expect(log).toEqual([])
      expect(r.records.size).toBe(0)
    })

    it('derives the inputs once for a pass with one action when the sources carry a version, and twice (the re-check) when they do not', async () => {
      const versioned = await rig({ threads: [goalThread()], versioned: true })
      await versioned.runner.pass()
      expect(versioned.inbox).toHaveLength(1)
      expect(versioned.reads.n).toBe(1)
      const plain = await rig({ threads: [goalThread()] })
      await plain.runner.pass()
      expect(plain.reads.n).toBe(2)
    })

    it('keeps a failed send pending, does not resend inside the backoff, and resends with the same command id after it', async () => {
      const r = await rig({ threads: [goalThread()], failMessages: 1 })
      await r.runner.pass()
      expect(r.inbox).toHaveLength(1)
      expect([...r.records.values()]).toMatchObject([{ rule: 'goal', status: 'pending', attempts: 1 }])
      await r.restart().pass()
      expect(r.inbox).toHaveLength(1)
      r.now(60_000)
      await r.restart().pass()
      expect(r.inbox).toHaveLength(2)
      expect(r.inbox[1]).toMatchObject({ commandId: r.inbox[0]?.commandId, messageId: r.inbox[0]?.messageId })
      expect([...r.records.values()]).toMatchObject([{ rule: 'goal', status: 'sent', attempts: 2 }])
    })

    const pendingGoal = (attempts: number): AutomationRecord => ({
      commandId: 'hub:old', threadId: THREAD, rule: 'goal', key: 'g1', value: null, at: iso(-60 * MIN), attemptedAt: iso(-45 * MIN), status: 'pending', attempts, messageId: 'old-message',
      payload: { action: { rule: 'goal', threadId: THREAD, subject: STORY, messageId: 'g1', condition: 'x' } },
    }) as AutomationRecord

    it('drops a goal record spent after five failed sends and sends nothing', async () => {
      const r = await rig({ threads: [goalThread()] })
      r.records.set('hub:old', pendingGoal(5))
      await r.restart().pass()
      expect(r.inbox).toEqual([])
      expect(r.records.get('hub:old')).toMatchObject({ status: 'dropped' })
    })

    it('drops a pending record whose thread is no longer due, without a send', async () => {
      const r = await rig({ threads: [goalThread({ settledAt: iso(-MIN) })] })
      r.records.set('hub:old', pendingGoal(1))
      await r.restart().pass()
      expect(r.inbox).toEqual([])
      expect(r.records.get('hub:old')).toMatchObject({ status: 'dropped' })
    })

    // docketship#4254: each drop path names itself in the journal attempt, so the `delivery.<rule>` event says why the record dropped.
    const droppedReasons = (attempts: DeliveryAttempt[]): unknown[] => attempts.filter((a) => a.outcome === 'dropped').map((a) => a.reason)

    it('(#4254) journals a record spent after five failed sends as dropped with reason spent', async () => {
      const journaled: DeliveryAttempt[] = []
      const r = await rig({ threads: [goalThread()], journaled })
      r.records.set('hub:old', pendingGoal(5))
      await r.restart().pass()
      expect(droppedReasons(journaled)).toEqual(['spent'])
    })

    it('(#4254) journals a record no longer due on the newest state as dropped with reason no-longer-due', async () => {
      const journaled: DeliveryAttempt[] = []
      const r = await rig({ threads: [goalThread({ settledAt: iso(-MIN) })], journaled })
      r.records.set('hub:old', pendingGoal(1))
      await r.restart().pass()
      expect(droppedReasons(journaled)).toEqual(['no-longer-due'])
    })

    it('(#4254) journals a record whose claim went stale as dropped with reason claim-lapsed', async () => {
      const journaled: DeliveryAttempt[] = []
      const r = await rig({ threads: [goalThread()], claims: claimsOf('claimed', [], 'stale'), journaled })
      r.records.set('hub:old', { ...pendingGoal(1), payload: { action: { rule: 'goal', threadId: THREAD, subject: STORY, messageId: 'g1', condition: 'x' }, claim: { key: 'effect:k', epoch: 1 } } } as AutomationRecord)
      await r.restart().pass()
      expect(droppedReasons(journaled)).toEqual(['claim-lapsed'])
    })

    it('(#4254) journals a goal record on a thread docketship never launched as dropped with reason not-launched-by-docketship', async () => {
      const journaled: DeliveryAttempt[] = []
      const r = await rig({ threads: [goalThread()], launches: [], journaled })
      r.records.set('hub:old', pendingGoal(1))
      await r.restart().pass()
      expect(r.records.get('hub:old')).toMatchObject({ status: 'dropped' })
      expect(droppedReasons(journaled)).toEqual(['not-launched-by-docketship'])
    })

    it('(#4254) journals a settle the agent refused for a pin as dropped with reason refused, a reason no other drop path uses', async () => {
      const journaled: DeliveryAttempt[] = []
      const r = await rig({ threads: [handThread()], launches: [], issues: [], pending: [], refuseSettles: 'thread hand-1 is pinned; unpin it to settle it', journaled })
      await r.runner.pass()
      expect(droppedReasons(journaled)).toEqual(['refused'])
    })

    it('confirms the held claim before a resend and sends nothing when the claim went stale', async () => {
      const log: string[] = []
      const r = await rig({ threads: [goalThread()], claims: claimsOf('claimed', log, 'stale') })
      r.records.set('hub:old', { ...pendingGoal(1), payload: { action: { rule: 'goal', threadId: THREAD, subject: STORY, messageId: 'g1', condition: 'x' }, claim: { key: 'effect:k', epoch: 1 } } } as AutomationRecord)
      await r.restart().pass()
      expect(log).toContain('confirm:{"resend":2}')
      expect(r.inbox).toEqual([])
    })

    it('does not resend a record that is another process\'s (a bridge command id)', async () => {
      const r = await rig({ threads: [goalThread()] })
      r.records.set('bridge-1', { ...pendingGoal(1), commandId: 'bridge-1' } as AutomationRecord)
      await r.runner.pass()
      expect(r.inbox).toEqual([])
    })
  })

  // docketship#2257: the github runner's `recoverStaleChecks` input. A thread that ended on WAITING ON CHECKS gets one wake once its PR's checks finished 30 minutes ago; the wake sends through this runner.
  describe('stale-checks recovery (docketship#2257)', () => {
    const HEAD = 'a'.repeat(40)
    const failing = () => pr({ checks: 'failure', mergeable: 'CONFLICTING', headSha: HEAD })
    const finished = (minutesAgo: number): PrChecksRead => ({ headSha: HEAD, checks: 'failure', mergeable: 'CONFLICTING', completedAt: iso(-minutesAgo * MIN) })

    async function recovery(r: Awaited<ReturnType<typeof rig>>, check: PrChecksRead) {
      const warns: string[] = []
      const prChecks = vi.fn(async (_pr: { repo: string; number: number; url: string }) => check)
      let ids = 0
      const recover = createStaleChecksRecovery({
        threads: async () => (await r.link.list()).map(threadFactsOf),
        prChecks,
        wake: (action, event, value) => r.runner.recoveryWake(action, event, value),
        automation: { record: async (id, record) => void r.records.set(id, { ...record, commandId: id }) },
        holds: async () => r.lease.on,
        now: () => new Date(r.clock.at),
        newId: () => `probe-${++ids}`,
        warn: (message) => void warns.push(message),
      })
      const run = async (policy?: PolicySnapshot): Promise<void> => {
        const w = await hubWorld(r.sources, new Date(r.clock.at))
        const rows = deriveRows({ github: w.github, t3: w.t3, ledger: w.ledger, policy: w.policy }, w.at, createRowCache()).rows
        await recover({ rows, github: w.github, ledger: w.ledger, actions: [], ...(policy === undefined ? {} : { policy }) })
      }
      return { run, prChecks, warns }
    }

    it('wakes the waiting thread once with the fresh read\'s checks and merge state, and records the wake under checks:<head>', async () => {
      const r = await rig({ threads: [waitingThread()], prs: [failing()] })
      const rec = await recovery(r, finished(31))
      await rec.run()
      expect(rec.prChecks).toHaveBeenCalledWith({ repo: REPO, number: 7, url: PR_URL })
      expect(r.inbox).toMatchObject([{ kind: 'message', threadId: THREAD, text: 'WAKE checks finished: failure; mergeable: CONFLICTING' }])
      expect([...r.records.values()].find((rec2) => rec2.rule === 'wake')).toMatchObject({ threadId: THREAD, key: `checks:${HEAD}`, value: expect.stringMatching(/^failure\|CONFLICTING\|/), status: 'sent', messageId: r.inbox[0]?.messageId })
      await rec.run()
      await r.restart().pass()
      expect(r.inbox).toHaveLength(1)
    })

    // docketship overnight review #2: a Fix thread bound to a `pr:` row ends with no PR in its WAITING ON CHECKS line. No PR closes a `pr:` key, so the row stayed busy and got no Fix.
    it('wakes a Fix thread bound to a pr row whose WAITING ON CHECKS line names no PR, matching the row\'s own PR', async () => {
      const prKey = `pr:${REPO}#7`
      const fixThread = threadIdFor(prKey, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
      const fixLaunch = { ...launch(fixThread), subjectKey: prKey, kind: 'fix' } as LaunchRecord
      const waiting = thread({ threadId: fixThread, messages: [message('w1', 'Pushed a fix.\nWAITING ON CHECKS: CI (watch_pull_request)')] })
      const r = await rig({ threads: [waiting], launches: [fixLaunch], prs: [failing()] })
      const rec = await recovery(r, finished(31))
      await rec.run()
      expect(rec.prChecks).toHaveBeenCalledWith({ repo: REPO, number: 7, url: PR_URL })
      expect(r.inbox).toMatchObject([{ kind: 'message', threadId: fixThread, text: 'WAKE checks finished: failure; mergeable: CONFLICTING' }])
    })

    // docketship#4563: the repo's `checks.ready` tier decides which contexts the stale read and the mirror's snapshot count.
    describe('under check tiers (docketship#4563)', () => {
      const ok = (name: string) => ({ name, conclusion: 'SUCCESS', state: null })
      const bad = (name: string) => ({ name, conclusion: 'FAILURE', state: null })
      const tiers = { ready: ['typecheck'], batch: ['integration'] }
      const policyOf = (checks: typeof tiers | undefined): PolicySnapshot => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low', ...(checks === undefined ? {} : { checks }) } } }) as PolicySnapshot
      // The mirror reads the whole rollup `failure` (a batch context fails on the head); the fresh read of the ready tier reads `success`.
      const batchRed = () => pr({ checks: 'failure', mergeable: 'CONFLICTING', headSha: HEAD, checkContexts: [ok('typecheck'), bad('integration')], failingChecks: [{ name: 'integration', signature: 'FAILURE' }] })
      const readySuccess = (minutesAgo: number): PrChecksRead => ({ headSha: HEAD, checks: 'success', mergeable: 'CONFLICTING', completedAt: iso(-minutesAgo * MIN) })

      it('wakes once on the ready tier\'s fresh read, which agrees with the mirror read through the same tier, and asks the read for that tier', async () => {
        const r = await rig({ threads: [waitingThread()], prs: [batchRed()], checks: tiers })
        const rec = await recovery(r, readySuccess(31))
        await rec.run(policyOf(tiers))
        expect(rec.prChecks).toHaveBeenCalledWith({ repo: REPO, number: 7, url: PR_URL }, tiers)
        expect(r.inbox).toMatchObject([{ kind: 'message', threadId: THREAD, text: 'WAKE checks finished: success; mergeable: CONFLICTING' }])
      })

      it('sends nothing for a repo with no checks key when the fresh read differs from the mirror\'s whole rollup, and reads without a tier', async () => {
        const r = await rig({ threads: [waitingThread()], prs: [batchRed()] })
        const rec = await recovery(r, readySuccess(31))
        await rec.run(policyOf(undefined))
        expect(rec.prChecks).toHaveBeenCalledWith({ repo: REPO, number: 7, url: PR_URL })
        expect(r.inbox).toEqual([])
      })
    })

    it('sends nothing and records one probe for the retry instant while the checks finished under 30 minutes ago', async () => {
      const r = await rig({ threads: [waitingThread()], prs: [failing()] })
      const rec = await recovery(r, finished(29))
      await rec.run()
      await rec.run()
      expect(r.inbox).toEqual([])
      const probes = [...r.records.values()].filter((record) => record.rule === 'wake-observation' && (record.key ?? '').includes('@probe:'))
      expect(probes).toHaveLength(1)
      expect(Date.parse(probes[0]!.value ?? '')).toBe(T0 + 1 * MIN + 1)
      // The probe holds the read back until its instant: no second PR read inside it.
      expect(rec.prChecks).toHaveBeenCalledTimes(1)
    })

    it('sends no wake to a story whose budget is spent, and warns with the budget detail', async () => {
      const r = await rig({ threads: [waitingThread()], prs: [failing()], budget: { check: async () => ({ limit: 'turns', spent: 9, budget: 8 }) } })
      const rec = await recovery(r, finished(31))
      await rec.run()
      expect(r.inbox).toEqual([])
      expect(rec.warns).toEqual([expect.stringContaining(`stale checks wake for ${THREAD} not sent`)])
    })

    it('reads nothing and sends nothing for a thread another bridge launched', async () => {
      const r = await rig({ threads: [waitingThread()], prs: [failing()], launches: [], foreign: [launch(THREAD)] })
      const rec = await recovery(r, finished(31))
      await rec.run()
      expect(rec.prChecks).not.toHaveBeenCalled()
      expect(r.inbox).toEqual([])
    })

    it('sends nothing once the hub loses the lease before the send', async () => {
      const r = await rig({ threads: [waitingThread()], prs: [failing()], lease: { on: false } })
      const rec = await recovery(r, finished(31))
      await rec.run()
      expect(r.inbox).toEqual([])
    })
  })
})
