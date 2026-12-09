// docketship#2255 (reqts/hub-automation.md, story 3): the settle class on the hub, at the agent-link boundary.
// A fake agent is a raw WebSocket client that records every command the hub sends and answers ok. Facts come from the bridge's own fixtures; nothing starts T3, GitHub or a bridge.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createSettleRunner } from '../../../packages/hub/src/automation-settle.ts'
import { statusCommentText, storyMarkerOf } from '../../../src/producer/common/status-comment.js'
import { threadFactsOf } from '../../../packages/hub/src/rows-service.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type ThreadFacts } from '../../../src/core/model.js'
import { launchedByDocketship } from '../../helpers/launched-by-docketship.js'
import { closedIssue, issue, message, REPO, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'

const TOKEN = 'test-token'
type AgentThread = z.infer<typeof ThreadSchema>

/** A fixture thread as the agent reports it. The link carries messages newest first. */
const reported = (facts: ThreadFacts): AgentThread => ({
  ...facts, title: 'Work story 5', projectId: 'p1', worktreePath: null, scheduledTasks: [], modelSelection: null, messages: [...facts.messages].reverse(), openUserInput: null,
} as unknown as AgentThread)
const doneThread = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ messages: [message('m1', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.')], ...over })

/** A fake effect-claims port: records each claim, and answers held, store-down or claimed. */
interface FakeClaims { claim(effect: { subject: string; kind: string; instance: string }): Promise<unknown>; confirm(claim: unknown, state: unknown): Promise<string>; release(claim: unknown): Promise<void> }

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Sent { kind: string; threadId: string; parked?: boolean; launched?: boolean; rule?: string }
async function rig(options: { threads: ThreadFacts[]; indexed?: boolean; held?: boolean | ((inbox: Sent[]) => boolean); launches?: LaunchRecord[]; parked?: boolean; closed?: boolean; archives?: boolean; serves?: boolean; failSettles?: number; claims?: FakeClaims; threadsAt?: (call: number) => ThreadFacts[]; cancelledStory?: (subject: string, actor: string) => Promise<void>; github?: () => import('../../../src/core/model.js').GithubSnapshot; markers?: ReturnType<typeof fakeGitHub> }) {
  const launches = options.launches ?? []
  const clock = { at: T0 }
  let calls = 0
  const records = new Map<string, AutomationRecord>()
  const link = createAgentLink({
    store: createMemoryThreadStore(), timeoutMs: 2000, log: () => undefined, newId: (() => { let n = 0; return () => `req-${++n}` })(),
    parkedFor: async () => options.parked ?? false, launchedFor: async (id) => launchedByDocketship(launches, id),
  })
  const server = createServer()
  link.attach(server, TOKEN)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/agent-link`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  sockets.push(socket)
  await new Promise((resolve) => socket.once('open', resolve))
  const inbox: Sent[] = []
  const order: string[] = []
  let failed = 0
  socket.on('message', (data) => {
    const sent = JSON.parse(String(data)) as Sent & { requestId?: string }
    inbox.push(sent)
    order.push(sent.kind)
    if (sent.kind === 'settle' && failed < (options.failSettles ?? 0)) {
      failed += 1
      if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: false, error: { code: 'internal', message: 'T3 down' } }))
      return
    }
    const result = sent.kind === 'stop-wakes' ? { notes: [`deleted check-back "wake" (task-1)`] } : sent.kind === 'settle' && options.archives === true ? { archived: true } : {}
    if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: true, result }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0 }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: options.threads.map(reported) }))
  for (let attempt = 0; attempt < 100 && (await link.list()).length < options.threads.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  const build = () => createSettleRunner({
    sources: withRowFeed({
      github: options.github ?? (() => ({ issues: [options.closed === false ? issue() : closedIssue()], prs: [], envs: [], problem: null })),
      threads: async () => (options.threadsAt === undefined ? (await link.list()).map(threadFactsOf) : options.threadsAt(++calls)),
      ledger: () => ({ launches, adopted: {}, snoozes: [], automation: [...records.values()].filter((x) => options.indexed !== true || x.status !== 'pending') }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }),
    }, () => new Date(clock.at)),
    holds: async () => (typeof options.held === 'function' ? options.held(inbox) : options.held !== false),
    ...(options.cancelledStory === undefined ? {} : { cancelledStory: async (subject: string, actor: string) => { order.push(`cancelledStory:${subject}:${actor}`); await options.cancelledStory?.(subject, actor) } }),
    ...(options.markers === undefined ? {} : { markers: options.markers as never }),
    threads: link,
    automation: { ...(options.indexed === true ? { pending: async () => [...records.values()].filter((x) => x.status === 'pending') } : {}), record: async (id, record) => void records.set(id, { ...record, commandId: id }), mark: async (id, status) => void (records.has(id) && records.set(id, { ...records.get(id)!, status })) },
    parked: async () => options.parked ?? false,
    ...(options.claims === undefined ? {} : { claims: options.claims as never }),
    ...(options.serves === undefined ? {} : { serves: async () => options.serves === true }),
    newId: (() => { let n = 0; return () => `rec-${++n}` })(),
    now: () => new Date(clock.at),
  })
  /** A new runner over the same sources and records: a hub restart loses the runner's memory and nothing else. */
  return { runner: build(), restart: build, inbox, order, records, now: (ms: number) => void (clock.at += ms) }
}


/** A fake `gh` over one story issue: serves the live body and comments, records the status comment a write posts, and can fail. */
function fakeGh(seed = '') {
  let body = seed
  let fail = false
  const writes: string[] = []
  const run = fakeGitHub({ run: async (args) => {
    if (fail) throw new Error('GitHub unavailable')
    if (args.includes('--jq') && args.includes('{body,state,state_reason}')) return JSON.stringify({ body: '', state: 'open', state_reason: null })
    if (args.includes('--paginate')) return (body ? [{ id: 1, body }] : []).map((c) => JSON.stringify(c)).join('\n')
    const arg = args.find((a) => a.startsWith('body='))
    if (arg !== undefined) { writes.push(arg.slice(5)); body = arg.slice(5); return '{}' }
    throw new Error(`unexpected gh call ${args.join(' ')}`)
  } })
  const marker = () => { const m = storyMarkerOf('', body ? [body] : []); return m.kind === 'valid' ? m : null }
  return { run, writes, marker, fail: (v: boolean) => { fail = v } }
}
const active = { status: 'active' as const, rawStatus: 'active', reason: null, until: null, confirmedAt: null }
const github = (marker: typeof active | null) => () => ({ issues: [issue({ marker })], prs: [], envs: [], problem: null })
const seeded = (status: 'active' | 'blocked' = 'active') => statusCommentText({ status })
const waiting = () => thread({ messages: [message('w1', 'WAITING ON UNTIL 2099-01-01: the next scheduled run')] })

describe('hub settle markers (wait marker and ready marker)', () => {
  it('writes the blocked marker before it settles a thread waiting on a date', async () => {
    const gh = fakeGh(seeded())
    const r = await rig({ threads: [waiting()], github: github(active), markers: gh.run })
    r.order.length = 0
    const pass = await r.runner.pass()
    expect(pass.settled).toEqual([{ rule: 'settle-blocked', threadId: THREAD }])
    expect(gh.writes).toHaveLength(1)
    expect(gh.marker()).toMatchObject({ status: 'blocked', reason: `WAITING ON UNTIL 2099-01-01 (thread ${THREAD})` })
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle', 'stop-wakes'])
  })

  it('leaves the thread open when the blocked marker cannot be written', async () => {
    const gh = fakeGh(seeded())
    gh.fail(true)
    const r = await rig({ threads: [waiting()], github: github(active), markers: gh.run })
    const pass = await r.runner.pass()
    expect(pass.settled).toEqual([])
    expect(r.inbox).toEqual([])
    gh.fail(false)
    r.now(10 * 60_000)
    await r.runner.pass()
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle', 'stop-wakes'])
    expect(gh.marker()?.status).toBe('blocked')
  })

  it('moves an active marker to ready after a thread settles for a done claim', async () => {
    const gh = fakeGh(seeded())
    const r = await rig({ threads: [doneThread()], github: github(active), markers: gh.run })
    const pass = await r.runner.pass()
    expect(pass.settled).toEqual([{ rule: 'settle-on-done', threadId: THREAD }])
    expect(gh.marker()).toMatchObject({ status: 'ready', reason: `Marked ready by settle-on-done (thread ${THREAD})` })
  })

  it('writes no marker after a done settle when the story marker is not active', async () => {
    const gh = fakeGh(seeded('blocked'))
    const r = await rig({ threads: [doneThread()], github: github({ ...active, status: 'blocked' as never, rawStatus: 'blocked' }), markers: gh.run })
    const pass = await r.runner.pass()
    expect(pass.settled).toEqual([{ rule: 'settle-on-done', threadId: THREAD }])
    expect(gh.writes).toEqual([])
  })

  it('writes no marker when no markers port is given', async () => {
    const r = await rig({ threads: [doneThread()], github: github(active) })
    await r.runner.pass()
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle', 'stop-wakes'])
  })
})
