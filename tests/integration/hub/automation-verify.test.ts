// docketship#4089 (reqts/policy-guards.md, "Verify gate on a settle"): the hub's settle runner checks a done claim with the repo's verify command before it settles the thread.
// A fake agent is a raw WebSocket client that records every command the hub sends; it answers a `verify` command with the script the test gives. Facts come from the bridge's own fixtures.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createSettleRunner } from '../../../packages/hub/src/automation-settle.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type ThreadFacts } from '../../../src/core/model.js'
import { launchedByDocketship } from '../../helpers/launched-by-docketship.js'
import { deriveRows } from '../../../src/core/derive.js'
import { threadIdFor } from '../../../src/core/work.js'
import { issue, iso, message, MIN, pr, REPO, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'

const TOKEN = 'test-token'
const SHA1 = 'a'.repeat(40)
const SHA2 = 'b'.repeat(40)
const VERIFY = { cmd: 'pnpm typecheck', timeoutMs: 10 * MIN }
type AgentThread = z.infer<typeof ThreadSchema>

const reported = (facts: ThreadFacts): AgentThread => ({
  ...facts, title: 'Work story 5', projectId: 'p1', worktreePath: null, scheduledTasks: [], modelSelection: null, messages: [...facts.messages].reverse(), openUserInput: null,
} as unknown as AgentThread)
const BLOCK = 'done.\nYOU CAN SETTLE THIS ISSUE NOW.'
const doneThread = (claim = 'm1'): ThreadFacts => thread({ branch: 'story/5-x', messages: [message(claim, BLOCK)] })
const launch = (threadId: string, subjectKey: string = STORY, kind: LaunchRecord['kind'] = 'start'): LaunchRecord => ({ threadId, subjectKey, kind, commandId: 'c1', branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null, attempts: 1 } as unknown as LaunchRecord)

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

type Reply = { result: Record<string, unknown> } | { error: { code: string; message: string } } | 'silent'
interface Sent { kind: string; threadId?: string; text?: string; branch?: string; repo?: string; cmd?: string; timeoutMs?: number; previousSha?: string; requestId?: string }

async function rig(options: { verify?: typeof VERIFY | null; serves?: boolean; replies?: Reply[]; verifyLimit?: boolean; fixOnPr?: boolean } = {}) {
  const prRow = pr()
  const threadId = options.fixOnPr === true ? threadIdFor(prRow.key, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') : THREAD
  const launched = options.fixOnPr === true ? launch(threadId, prRow.key, 'fix') : launch(THREAD)
  const state = { threads: [{ ...doneThread(), threadId }] }
  const replies = [...(options.replies ?? [])]
  const records = new Map<string, AutomationRecord>()
  const clock = { at: T0 }
  const link = createAgentLink({
    store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })(),
    parkedFor: async () => false, launchedFor: async (id) => launchedByDocketship([launched], id),
  })
  const server = createServer()
  link.attach(server, TOKEN)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const inbox: Sent[] = []
  socket.on('message', (data) => {
    const sent = JSON.parse(String(data)) as Sent
    inbox.push(sent)
    if (typeof sent.requestId !== 'string') return
    const reply: Reply = sent.kind === 'verify' ? (replies.shift() ?? { result: {} }) : { result: {} }
    if (reply === 'silent') return
    socket.send(JSON.stringify('error' in reply ? { v: 1, kind: 'reply', requestId: sent.requestId, ok: false, error: reply.error } : { v: 1, kind: 'reply', requestId: sent.requestId, ok: true, result: reply.result }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0, commandKinds: ['verify', 'stop-wakes'] }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: state.threads.map(reported) }))
  for (let attempt = 0; attempt < 100 && (await link.list()).length < 1; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  let verify: typeof VERIFY | undefined = options.verify === null ? undefined : (options.verify ?? VERIFY)
  const runner = createSettleRunner({
    sources: withRowFeed({
      github: () => ({ issues: options.fixOnPr === true ? [] : [issue()], prs: options.fixOnPr === true ? [prRow] : [], envs: [], problem: null }),
      threads: async () => state.threads,
      ledger: () => ({ launches: [launched], adopted: {}, snoozes: [], automation: [...records.values()] }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, ...(verify === undefined ? {} : { verify }) } } }),
    }, () => new Date(clock.at)),
    holds: async () => true,
    threads: link,
    verify: options.serves === false ? async () => ({ kind: 'not-run', why: 'agent-offline' }) : async (run) => {
      try {
        const reply = await link.verifyOn('beta', { repo: run.repo, branch: run.branch, cmd: run.cmd, timeoutMs: run.timeoutMs, ...(run.previousSha === null ? {} : { previousSha: run.previousSha }) })
        return reply.verify === undefined ? { kind: 'not-run', why: 'agent-offline' } : { kind: 'ran', report: reply.verify }
      } catch (error) {
        return { kind: 'not-run', why: (error as { code?: string }).code === 'not-found' || /not-found|no worktree/i.test(String((error as Error).message)) ? 'no-worktree' : 'agent-offline' }
      }
    },
    automation: { record: async (id, record) => void records.set(id, { ...record, commandId: id }), mark: async (id, status) => void (records.has(id) && records.set(id, { ...records.get(id)!, status })) },
    parked: async () => false,
    newId: (() => { let n = 0; return () => `rec-${++n}` })(),
    now: () => new Date(clock.at),
  })
  /** One pass, then the verify run it started. */
  const pass = async () => { const out = await runner.pass(); await runner.idle(); return out }
  const gates = (): string[] => [...records.values()].filter((r) => r.rule === 'verify-gate').map((r) => `${r.key}:${(r.value ?? '').split('\n')[0]}`)
  const kinds = (): string[] => inbox.map((m) => m.kind)
  const armings = (): string[] => [...records.values()].filter((r) => r.rule === 'verify-armed').map((r) => `${r.threadId}:${r.value}:${r.at}`)
  const setVerify = (next: typeof VERIFY | undefined): void => void (verify = next)
  return { runner, pass, inbox, records, gates, armings, setVerify, kinds, state, now: (ms: number) => void (clock.at += ms) }
}

const ok = (sha: string, over: Record<string, unknown> = {}): Reply => ({ result: { verify: { sha, code: 0, timedOut: false, tail: 'all good\n', cutLines: 0, ...over } } })
const fail = (sha: string, tail = 'error TS2345: bad\n'): Reply => ({ result: { verify: { sha, code: 2, timedOut: false, tail, cutLines: 0 } } })

describe('hub verify gate (docketship#4089)', () => {
  it('sends the verify command for the thread\'s branch, records passed on exit 0, and settles on the next pass', async () => {
    const r = await rig({ replies: [ok(SHA1)] })
    await r.pass()
    expect(r.inbox.find((m) => m.kind === 'verify')).toMatchObject({ kind: 'verify', repo: REPO, branch: 'story/5-x', cmd: 'pnpm typecheck', timeoutMs: VERIFY.timeoutMs })
    expect(r.kinds()).not.toContain('settle')
    expect(r.gates().map((g) => g.split(':').slice(0, 2).join(':'))).toEqual(['m1:running', 'm1:passed'])
    await r.pass()
    expect(r.kinds()).toEqual(['verify', 'settle', 'stop-wakes'])
    expect([...r.records.values()].some((x) => x.rule === 'settle-on-done')).toBe(true)
  })

  it('sends the last 40 lines to the thread once on a first failure, does not settle, and runs verify again at the next claim', async () => {
    const r = await rig({ replies: [fail(SHA1), ok(SHA2)] })
    await r.pass()
    expect(r.gates().map((g) => g.split(':').slice(0, 2).join(':'))).toEqual(['m1:running', 'm1:sent-back'])
    await r.pass()
    const sent = r.inbox.filter((m) => m.kind === 'message')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.text).toContain('error TS2345: bad')
    expect(sent[0]?.text).toContain('pnpm typecheck')
    await r.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
    expect(r.kinds()).not.toContain('settle')
    // The thread works on the failure (the row moves), then claims done again at a new head.
    r.state.threads = [thread({ branch: 'story/5-x', runs: [{ status: 'running', ordinal: 2, requestedAt: iso(-MIN), runId: null }], messages: [message('m1', BLOCK)] })]
    await r.pass()
    r.state.threads = [doneThread('m2')]
    await r.pass()
    const verifies = r.inbox.filter((m) => m.kind === 'verify')
    expect(verifies).toHaveLength(2)
    expect(verifies[1]).toMatchObject({ previousSha: SHA1 })
    await r.pass()
    expect(r.kinds()).toContain('settle')
  })

  it('records failed on a second failure, does not settle, and the row reads needs-owner verify-failed with the tail', async () => {
    const r = await rig({ replies: [fail(SHA1), fail(SHA2, 'second failure\n')] })
    await r.pass(); await r.pass()
    r.state.threads = [thread({ branch: 'story/5-x', runs: [{ status: 'running', ordinal: 2, requestedAt: iso(-MIN), runId: null }], messages: [message('m1', BLOCK)] })]
    await r.pass()
    r.state.threads = [doneThread('m2')]
    await r.pass(); await r.pass()
    expect(r.gates().map((g) => g.split(':').slice(0, 2).join(':'))).toEqual(['m1:running', 'm1:sent-back', 'm2:running', 'm2:failed'])
    expect(r.kinds()).not.toContain('settle')
    const rows = deriveRows({
      github: { issues: [issue()], prs: [], envs: [], problem: null }, t3: { threads: r.state.threads, problem: null },
      ledger: { launches: [launch(THREAD)], adopted: {}, snoozes: [], automation: [...r.records.values()] },
      policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, verify: VERIFY } } },
    }, new Date(T0)).rows
    const row = rows.find((x) => x.key === STORY)
    expect(row?.state.facts).toMatchObject({ kind: 'needs-owner', need: 'verify-failed', detail: expect.stringContaining('second failure') })
  })

  it('records failed for a second claim at the head the first attempt failed at, with no second run', async () => {
    const r = await rig({ replies: [fail(SHA1), ok(SHA1, { code: null, tail: '', sameHead: true })] })
    await r.pass(); await r.pass()
    r.state.threads = [thread({ branch: 'story/5-x', runs: [{ status: 'running', ordinal: 2, requestedAt: iso(-MIN), runId: null }], messages: [message('m1', BLOCK)] })]
    await r.pass()
    r.state.threads = [doneThread('m2')]
    await r.pass()
    expect(r.gates().map((g) => g.split(':').slice(0, 2).join(':')).at(-1)).toBe('m2:failed')
    expect(r.kinds()).not.toContain('settle')
  })

  it('records not-run for an offline agent, a worktree the agent cannot find, and a timeout, and never settles', async () => {
    const offline = await rig({ serves: false })
    await offline.pass()
    expect(offline.gates().at(-1)).toBe('m1:not-run:agent-offline')
    const missing = await rig({ replies: [{ error: { code: 'not-found', message: 'no worktree on this machine holds story/5-x' } }] })
    await missing.pass()
    expect(missing.gates().at(-1)).toBe('m1:not-run:no-worktree')
    const slow = await rig({ replies: [ok(SHA1, { code: null, timedOut: true })] })
    await slow.pass()
    expect(slow.gates().at(-1)).toBe('m1:not-run:timeout')
    for (const r of [offline, missing, slow]) {
      await r.pass()
      expect(r.kinds()).not.toContain('settle')
    }
  })

  it('records not-run (timeout) for a running gate past its deadline, as a hub restart leaves it', async () => {
    const r = await rig({ replies: ['silent'] })
    r.records.set('old', { threadId: THREAD, rule: 'verify-gate', key: 'm1', value: `running:1:${iso(-MIN)}`, at: iso(-11 * MIN), status: 'sent', commandId: 'old' } as AutomationRecord)
    await r.pass()
    expect(r.gates().at(-1)).toBe('m1:not-run:timeout')
    expect(r.kinds()).not.toContain('verify')
  })

  it('settles exactly as before for a repo with no verify key', async () => {
    const r = await rig({ verify: null })
    await r.pass()
    expect(r.kinds()).toEqual(['settle', 'stop-wakes'])
    expect(r.gates()).toEqual([])
  })

  // docketship#4195: a Fix thread that ends with the settle block on a PR row gets the same gate as a story build thread.
  describe('a Fix thread on a PR row (docketship#4195)', () => {
    it('runs the verify command for the Fix thread\'s branch, then settles on the next pass', async () => {
      const r = await rig({ fixOnPr: true, replies: [ok(SHA1)] })
      await r.pass()
      expect(r.inbox.find((m) => m.kind === 'verify')).toMatchObject({ kind: 'verify', repo: REPO, branch: 'story/5-x', cmd: 'pnpm typecheck' })
      expect(r.kinds()).not.toContain('settle')
      await r.pass()
      expect(r.kinds()).toEqual(['verify', 'settle', 'stop-wakes'])
    })

    it('sends the first failure back to the Fix thread and does not settle', async () => {
      const r = await rig({ fixOnPr: true, replies: [fail(SHA1)] })
      await r.pass()
      expect(r.kinds()).toContain('verify')
      expect(r.kinds()).not.toContain('settle')
      expect(r.gates().map((g) => g.split(':').slice(0, 2).join(':'))).toEqual(['m1:running', 'm1:sent-back'])
    })

    it('settles exactly as before for a repo with no verify key', async () => {
      const r = await rig({ fixOnPr: true, verify: null })
      await r.pass()
      expect(r.kinds()).toEqual(['settle', 'stop-wakes'])
      expect(r.gates()).toEqual([])
    })
  })
})

describe('the hub records when a repo sets verify (docketship#4824)', () => {
  const SUBJECT = `verify-armed:${REPO.toLowerCase()}`

  it('writes one on record, one off record when the repo drops verify, and one on record when it sets it again', async () => {
    const r = await rig({ replies: [ok(SHA1)] })
    await r.pass()
    await r.pass()
    expect(r.armings()).toEqual([`${SUBJECT}:on:${new Date(T0).toISOString()}`])
    r.now(MIN)
    r.setVerify(undefined)
    await r.pass()
    r.now(MIN)
    r.setVerify(VERIFY)
    await r.pass()
    expect(r.armings().map((a) => a.slice(SUBJECT.length + 1).split(':')[0])).toEqual(['on', 'off', 'on'])
  })

  it('writes nothing for a repo that never set verify', async () => {
    const r = await rig({ verify: null })
    await r.pass()
    expect(r.armings()).toEqual([])
  })
})
