// docketship#2255 (reqts/hub-automation.md, story 3): the settle class on the hub, at the agent-link boundary.
// A fake agent is a raw WebSocket client that records every command the hub sends and answers ok. Facts come from the bridge's own fixtures; nothing starts T3, GitHub or a bridge.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { cancelledStoryWith, createSettleRunner } from '../../../packages/hub/src/automation-settle.ts'
import { threadFactsOf } from '../../../packages/hub/src/rows-service.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type LaunchRecord, type ThreadFacts } from '../../../src/core/model.js'
import { launchedByDocketship } from '../../helpers/launched-by-docketship.js'
import { threadIdFor } from '../../../src/launch/ids.js'
import { closedIssue, issue, iso, message, MIN, REPO, run, STORY, T0, THREAD, thread } from '../../helpers/runtime-fixtures.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'

const TOKEN = 'test-token'
type AgentThread = z.infer<typeof ThreadSchema>

/** A fixture thread as the agent reports it. The link carries messages newest first. */
const reported = (facts: ThreadFacts): AgentThread => ({
  ...facts, title: 'Work story 5', projectId: 'p1', worktreePath: null, scheduledTasks: [], modelSelection: null, messages: [...facts.messages].reverse(), openUserInput: null,
} as unknown as AgentThread)
const doneThread = (over: Partial<ThreadFacts> = {}): ThreadFacts => thread({ messages: [message('m1', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.')], ...over })
const launch = (threadId: string): LaunchRecord => ({ threadId, subjectKey: STORY, kind: 'start', commandId: 'c1', branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null }) as LaunchRecord

/** A fake effect-claims port: records each claim, and answers held, store-down or claimed. */
interface FakeClaims { claim(effect: { subject: string; kind: string; instance: string }): Promise<unknown>; confirm(claim: unknown, state: unknown): Promise<string>; release(claim: unknown): Promise<void> }
const claimsOf = (answer: 'claimed' | 'held', log: string[], confirm: 'ok' | 'stale' = 'ok'): FakeClaims => ({
  claim: async (effect) => { log.push(`claim:${effect.subject}:${effect.kind}:${effect.instance}`); return answer === 'claimed' ? { claimed: true, claim: { key: 'effect:k', epoch: 1 } } : { claimed: false, reason: 'held', detail: 'held' } },
  confirm: async (_claim, state) => { log.push(`confirm:${JSON.stringify(state)}`); return confirm },
  release: async () => undefined,
})

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Sent { kind: string; threadId: string; parked?: boolean; launched?: boolean; rule?: string }
async function rig(options: { onSettled?: (threadId: string) => void; threads: ThreadFacts[]; indexed?: boolean; held?: boolean | ((inbox: Sent[]) => boolean); launches?: LaunchRecord[]; parked?: boolean; closed?: boolean; archives?: boolean; serves?: boolean; failSettles?: number; refuseSettles?: string; warns?: string[]; claims?: FakeClaims; threadsAt?: (call: number) => ThreadFacts[]; cancelledStory?: (subject: string, actor: string) => Promise<void> }) {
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
    if (sent.kind === 'settle' && options.refuseSettles !== undefined) {
      if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: false, error: { code: 'conflict', message: options.refuseSettles } }))
      return
    }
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
      github: () => ({ issues: [options.closed === false ? issue() : closedIssue()], prs: [], envs: [], problem: null }),
      threads: async () => (options.threadsAt === undefined ? (await link.list()).map(threadFactsOf) : options.threadsAt(++calls)),
      ledger: () => ({ launches, adopted: {}, snoozes: [], automation: [...records.values()].filter((x) => options.indexed !== true || x.status !== 'pending') }),
      policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }),
    }, () => new Date(clock.at)),
    holds: async () => (typeof options.held === 'function' ? options.held(inbox) : options.held !== false),
    ...(options.cancelledStory === undefined ? {} : { cancelledStory: async (subject: string, actor: string) => { order.push(`cancelledStory:${subject}:${actor}`); await options.cancelledStory?.(subject, actor) } }),
    threads: link,
    automation: { ...(options.indexed === true ? { pending: async () => [...records.values()].filter((x) => x.status === 'pending') } : {}), record: async (id, record) => void records.set(id, { ...record, commandId: id }), mark: async (id, status) => void (records.has(id) && records.set(id, { ...records.get(id)!, status })) },
    parked: async () => options.parked ?? false,
    ...(options.claims === undefined ? {} : { claims: options.claims as never }),
    ...(options.onSettled === undefined ? {} : { onSettled: options.onSettled }),
    ...(options.serves === undefined ? {} : { serves: async () => options.serves === true }),
    newId: (() => { let n = 0; return () => `rec-${++n}` })(),
    now: () => new Date(clock.at),
    ...(options.warns === undefined ? {} : { warn: (m: string) => void options.warns?.push(m) }),
  })
  /** A new runner over the same sources and records: a hub restart loses the runner's memory and nothing else. */
  return { runner: build(), restart: build, inbox, order, records, now: (ms: number) => void (clock.at += ms) }
}

describe('hub settle class (docketship#2255)', () => {
  it('settles a done thread once while the lease is held, records the rule, and runs the cleanup command after it', async () => {
    const r = await rig({ threads: [doneThread()] })
    const first = await r.runner.pass()
    expect(first.settled).toEqual([{ rule: 'settle-on-done', threadId: THREAD }])
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle', 'stop-wakes'])
    expect(first.cleanup).toEqual([{ threadId: THREAD, notes: ['deleted check-back "wake" (task-1)'] }])
    expect([...r.records.values()]).toMatchObject([{ threadId: THREAD, rule: 'settle-on-done', key: null, status: 'sent' }])
    await r.runner.pass()
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle', 'stop-wakes'])
  })

  it('hands a settled thread to onSettled (docketship#4072), once, and hands no thread over while the lease is lost', async () => {
    const settled: string[] = []
    const r = await rig({ threads: [doneThread()], onSettled: (threadId) => void settled.push(threadId) })
    await r.runner.pass()
    await r.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toEqual([THREAD])
    const lost: string[] = []
    const other = await rig({ threads: [doneThread()], held: false, onSettled: (threadId) => void lost.push(threadId) })
    await other.runner.pass()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(lost).toEqual([])
  })

  it('does nothing while the hub does not hold the lease', async () => {
    const r = await rig({ threads: [doneThread()], held: false })
    expect(await r.runner.pass()).toEqual({ settled: [], archived: [], cleanup: [] })
    expect(r.inbox).toEqual([])
    expect(r.records.size).toBe(0)
  })

  it('settles a thread whose run T3 cancelled and records the rule against its subject', async () => {
    const cancelled = thread({ runs: [{ status: 'cancelled', ordinal: 1, requestedAt: iso(-60 * MIN), runId: 'r1' }] })
    const r = await rig({ threads: [cancelled], launches: [launch(THREAD)], closed: false, cancelledStory: async () => undefined })
    await r.runner.pass()
    expect([...r.records.values()]).toMatchObject([{ rule: 'settle-cancelled', key: STORY, status: 'sent' }])
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle', 'stop-wakes'])
  })

  it('the settle command carries launched=false for a hand-started thread, so the agent archives nothing', async () => {
    const r = await rig({ threads: [doneThread()], launches: [] })
    await r.runner.pass()
    expect(r.inbox[0]).toMatchObject({ kind: 'settle', parked: false, launched: false })
  })

  it('the settle command carries launched=true for a thread docketship launched', async () => {
    const r = await rig({ threads: [doneThread()], launches: [launch(THREAD)] })
    await r.runner.pass()
    expect(r.inbox[0]).toMatchObject({ kind: 'settle', launched: true })
  })

  const settledUnarchived = (): ThreadFacts => doneThread({ settledAt: iso(-3 * MIN), updatedAt: iso(-3 * MIN) })
  const settleRecord = (): AutomationRecord => ({ threadId: THREAD, rule: 'settle-on-done', key: null, value: null, at: iso(-2 * MIN), status: 'sent', commandId: 'old' }) as AutomationRecord

  it('the archive reconcile settles a settled, unarchived thread docketship launched, once per retry window', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [launch(THREAD)] })
    r.records.set('old', settleRecord())
    expect((await r.runner.pass()).archived).toEqual([THREAD])
    expect((await r.runner.pass()).archived).toEqual([])
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle'])
  })

  it('a hub restart inside the retry window sends no second settle, and a restart after it asks again', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [launch(THREAD)] })
    r.records.set('old', settleRecord())
    expect((await r.runner.pass()).archived).toEqual([THREAD])
    r.now(60_000)
    expect((await r.restart().pass()).archived).toEqual([])
    r.now(5 * 60_000)
    expect((await r.restart().pass()).archived).toEqual([THREAD])
    expect(r.inbox.map((m) => m.kind)).toEqual(['settle', 'settle'])
  })

  it('the archive reconcile never touches a thread James started by hand', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [] })
    r.records.set('old', settleRecord())
    expect((await r.runner.pass()).archived).toEqual([])
    expect(r.inbox).toEqual([])
  })

  it('the archive reconcile leaves a parked story listed', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [launch(THREAD)], parked: true })
    r.records.set('old', settleRecord())
    expect((await r.runner.pass()).archived).toEqual([])
  })

  it('(#2255) settle-cancelled returns the story to ready before the settle, with the actor unknown for a T3-side cancel', async () => {
    const cancelled = thread({ runs: [{ status: 'cancelled', ordinal: 1, requestedAt: iso(-60 * MIN), runId: 'r1' }] })
    const r = await rig({ threads: [cancelled], launches: [launch(THREAD)], closed: false, cancelledStory: async () => undefined })
    await r.runner.pass()
    expect(r.order).toEqual([`cancelledStory:${STORY}:unknown`, 'settle', 'stop-wakes'])
  })

  it('(#2255) a cancelled story whose marker reset fails is not settled, and its record stays pending for a retry', async () => {
    const cancelled = thread({ runs: [{ status: 'cancelled', ordinal: 1, requestedAt: iso(-60 * MIN), runId: 'r1' }] })
    const r = await rig({ threads: [cancelled], launches: [launch(THREAD)], closed: false, cancelledStory: async () => { throw new Error('gh down') } })
    await r.runner.pass()
    expect(r.inbox).toEqual([])
    expect([...r.records.values()]).toMatchObject([{ rule: 'settle-cancelled', status: 'pending', attempts: 1 }])
  })

  it('(#2255) cancelledStoryWith writes the ready marker through the hub gh and leaves a retired story alone', async () => {
    const calls: string[][] = []
    const open = { body: 'text', state: 'open' }
    const gh = (state: string) => ({ run: async (args: string[]) => { calls.push(args); return { stdout: !args.includes('--paginate') && args.includes('--jq') ? JSON.stringify({ ...open, state }) : '', stderr: '' } } })
    await cancelledStoryWith(gh('open') as never)(STORY, 'example-owner')
    expect(calls.length).toBeGreaterThan(2)
    expect(calls.flat().join(' ')).toContain('run cancelled by example-owner')
    calls.length = 0
    await cancelledStoryWith(gh('closed') as never)(STORY, 'example-owner')
    expect(calls).toHaveLength(1)
  })

  it('(#2255) the settle command names the rule that settled the thread', async () => {
    const r = await rig({ threads: [doneThread()] })
    await r.runner.pass()
    expect(r.inbox[0]).toMatchObject({ kind: 'settle', rule: 'settle-on-done' })
  })

  it('(#2255) stop-wakes is not sent to an agent whose hello does not name it, and the pass says so', async () => {
    const r = await rig({ threads: [doneThread()], serves: false })
    const pass = await r.runner.pass()
    expect(r.order).toEqual(['settle'])
    expect(pass.cleanup).toEqual([{ threadId: THREAD, notes: ['stop-wakes not sent: the agent does not serve it'] }])
  })

  it('(#2255) a lease lost right after the settle still sends the cleanup command', async () => {
    const r = await rig({ threads: [doneThread()], held: (inbox) => !inbox.some((m) => m.kind === 'settle') })
    await r.runner.pass()
    expect(r.order).toEqual(['settle', 'stop-wakes'])
  })

  it('(#2255) a lease lost before the effect sends nothing and writes no record', async () => {
    let looks = 0
    const r = await rig({ threads: [doneThread()], held: () => ++looks <= 1 })
    await r.runner.pass()
    expect(r.inbox).toEqual([])
    expect(r.records.size).toBe(0)
  })

  it('(#2255) a thread that is no longer due on the newest state is not settled', async () => {
    const r = await rig({ threads: [doneThread()], // Call 1 is the test feed's read at the take, call 2 the pass's own read; the check right before the send (calls 3 and 4: the feed's refresh, then the pass's read) sees the thread settled.
      threadsAt: (call) => (call <= 2 ? [doneThread()] : [doneThread({ settledAt: iso(-MIN) })]) })
    await r.runner.pass()
    expect(r.inbox).toEqual([])
    expect(r.records.size).toBe(0)
  })

  it('(#2255) the pending record carries the payload a bridge resends from', async () => {
    const r = await rig({ threads: [doneThread()] })
    await r.runner.pass()
    expect([...r.records.values()][0]?.payload?.action).toMatchObject({ rule: 'settle-on-done', threadId: THREAD })
  })

  it('(#2255) a restart between the record and the command resends the settle from the pending record, once', async () => {
    const r = await rig({ threads: [doneThread()] })
    r.records.set('hub:crashed', { commandId: 'hub:crashed', threadId: THREAD, rule: 'settle-on-done', key: null, value: null, at: iso(-MIN), status: 'pending', payload: { action: { rule: 'settle-on-done', threadId: THREAD, subject: STORY } } } as AutomationRecord)
    await r.restart().pass()
    expect(r.order).toEqual(['settle', 'stop-wakes'])
    expect(r.records.get('hub:crashed')).toMatchObject({ status: 'sent' })
    await r.restart().pass()
    expect(r.order).toEqual(['settle', 'stop-wakes'])
  })

  it('(#2633) a pending record only the pending index names is resent, once', async () => {
    const r = await rig({ threads: [doneThread()], indexed: true })
    r.records.set('hub:crashed', { commandId: 'hub:crashed', threadId: THREAD, rule: 'settle-on-done', key: null, value: null, at: iso(-MIN), status: 'pending', payload: { action: { rule: 'settle-on-done', threadId: THREAD, subject: STORY } } } as AutomationRecord)
    await r.restart().pass()
    expect(r.order).toEqual(['settle', 'stop-wakes'])
    expect(r.records.get('hub:crashed')).toMatchObject({ status: 'sent' })
    await r.restart().pass()
    expect(r.order).toEqual(['settle', 'stop-wakes'])
  })

  it('(#2255) a settle the agent archived is recorded as a sent archive-quiet; one it did not archive writes none', async () => {
    const yes = await rig({ threads: [doneThread()], launches: [launch(THREAD)], archives: true })
    await yes.runner.pass()
    expect([...yes.records.values()].filter((x) => x.rule === 'archive-quiet')).toMatchObject([{ threadId: THREAD, status: 'sent' }])
    const no = await rig({ threads: [doneThread()], launches: [launch(THREAD)] })
    await no.runner.pass()
    expect([...no.records.values()].filter((x) => x.rule === 'archive-quiet')).toEqual([])
  })

  it('(#2255) an ask whose thread James archived by hand stays pending and is not marked sent', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [launch(THREAD)] })
    r.records.set('old', settleRecord())
    await r.runner.pass()
    const ask = [...r.records.values()].find((x) => x.rule === 'archive-quiet')
    expect(ask).toMatchObject({ status: 'pending' })
    const byHand = await rig({ threads: [{ ...settledUnarchived(), archivedAt: iso(-MIN) }], launches: [launch(THREAD)] })
    byHand.records.set('old', settleRecord())
    byHand.records.set('hub:archive:' + THREAD, { threadId: THREAD, rule: 'archive-quiet', key: null, value: null, at: iso(-MIN), status: 'pending' } as AutomationRecord)
    await byHand.runner.pass()
    expect(byHand.records.get('hub:archive:' + THREAD)).toMatchObject({ status: 'pending' })
  })

  it('(#2255) a failed settle leaves the record pending, waits out the bridge backoff, then settles on the retry', async () => {
    const r = await rig({ threads: [doneThread()], failSettles: 1 })
    await r.runner.pass()
    expect([...r.records.values()]).toMatchObject([{ rule: 'settle-on-done', status: 'pending', attempts: 1 }])
    await r.runner.pass()
    expect(r.order).toEqual(['settle'])
    r.now(61_000)
    await r.restart().pass()
    expect(r.order).toEqual(['settle', 'settle', 'stop-wakes'])
    expect([...r.records.values()]).toMatchObject([{ status: 'sent', attempts: 2 }])
  })

  it.each([
    ['a pin', 'thread dk.x is pinned; unpin it to settle it'],
    ['Do not settle', 'thread dk.x is marked Do not settle (autoSettleDisabledAt is set)'],
  ])('(#3232) a settle the agent refuses with a conflict naming %s is dropped on the first attempt, with one warning, and never resent', async (_name, refusal) => {
    const warns: string[] = []
    const r = await rig({ threads: [doneThread()], refuseSettles: refusal, warns })
    await r.runner.pass()
    expect(r.order).toEqual(['settle'])
    expect([...r.records.values()]).toMatchObject([{ rule: 'settle-on-done', status: 'dropped', attempts: 1 }])
    expect(warns.filter((w) => w.includes('settle-on-done'))).toHaveLength(1)
    for (let pass = 0; pass < 6; pass += 1) {
      r.now(10 * 60_000)
      await r.restart().pass()
    }
    expect(r.order).toEqual(['settle'])
    expect(warns.filter((w) => w.includes('settle-on-done'))).toHaveLength(1)
  })

  it('(#3232) a conflict that names neither a pin nor Do not settle stays a failed send and is retried', async () => {
    const r = await rig({ threads: [doneThread()], refuseSettles: 'the thread has no active run' })
    await r.runner.pass()
    expect([...r.records.values()]).toMatchObject([{ rule: 'settle-on-done', status: 'pending', attempts: 1 }])
  })

  it.each([
    ['a pin', { pinnedAt: iso(-MIN) }, 'thread dk.x is pinned; unpin it to settle it'],
    ['Do not settle', { autoSettleDisabledAt: iso(-MIN) }, 'thread dk.x is marked Do not settle (autoSettleDisabledAt is set)'],
  ])('(#3240) an archive settle the agent refuses with a conflict naming %s drops the archive-quiet record on the first attempt, with one warning, and asks no second time', async (_name, flag, refusal) => {
    const warns: string[] = []
    const r = await rig({ threads: [{ ...settledUnarchived(), ...flag }], launches: [launch(THREAD)], refuseSettles: refusal, warns })
    r.records.set('old', settleRecord())
    await r.runner.pass()
    expect(r.order).toEqual(['settle'])
    expect([...r.records.values()].filter((x) => x.rule === 'archive-quiet')).toMatchObject([{ threadId: THREAD, status: 'dropped', attempts: 1 }])
    expect(warns.filter((w) => w.includes('archive'))).toHaveLength(1)
    for (let pass = 0; pass < 6; pass += 1) {
      r.now(6 * 60_000)
      await r.restart().pass()
    }
    expect(r.order).toEqual(['settle'])
    expect(warns.filter((w) => w.includes('archive'))).toHaveLength(1)
  })

  it.each([
    ['a pin', { pinnedAt: iso(-MIN) }],
    ['Do not settle', { autoSettleDisabledAt: iso(-MIN) }],
  ])('(#3240) a pending archive-quiet record that already spent its 3 asks on a thread with %s is dropped on the next pass, with no command', async (_name, flag) => {
    const r = await rig({ threads: [{ ...settledUnarchived(), ...flag }], launches: [launch(THREAD)] })
    r.records.set('old', settleRecord())
    r.records.set('hub:archive:' + THREAD, { threadId: THREAD, rule: 'archive-quiet', key: null, value: null, at: iso(-MIN), status: 'pending', attempts: 3, commandId: 'hub:archive:' + THREAD } as AutomationRecord)
    await r.runner.pass()
    expect(r.order).toEqual([])
    expect(r.records.get('hub:archive:' + THREAD)).toMatchObject({ status: 'dropped', attempts: 3 })
  })

  it('(#3240) a pending archive-quiet record that spent its 3 asks on an unflagged thread stays pending', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [launch(THREAD)] })
    r.records.set('old', settleRecord())
    r.records.set('hub:archive:' + THREAD, { threadId: THREAD, rule: 'archive-quiet', key: null, value: null, at: iso(-MIN), status: 'pending', attempts: 3, commandId: 'hub:archive:' + THREAD } as AutomationRecord)
    await r.runner.pass()
    expect(r.order).toEqual([])
    expect(r.records.get('hub:archive:' + THREAD)).toMatchObject({ status: 'pending' })
  })

  it('(#3240) an archive settle refused with a conflict that names neither flag keeps the retry up to 3 asks', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [launch(THREAD)], refuseSettles: 'the thread has no active run' })
    r.records.set('old', settleRecord())
    for (let i = 0; i < 6; i += 1) {
      await r.restart().pass()
      r.now(6 * 60_000)
    }
    expect(r.order.filter((k) => k === 'settle')).toHaveLength(3)
    expect([...r.records.values()].filter((x) => x.rule === 'archive-quiet')).toMatchObject([{ status: 'pending', attempts: 3 }])
  })

  it('(#2255) a failed cancelled-story reset is retried on the second pass and then settles', async () => {
    const cancelled = thread({ runs: [{ status: 'cancelled', ordinal: 1, requestedAt: iso(-60 * MIN), runId: 'r1' }] })
    let fails = 1
    const r = await rig({ threads: [cancelled], launches: [launch(THREAD)], closed: false, cancelledStory: async () => { if (fails-- > 0) throw new Error('gh down') } })
    await r.runner.pass()
    r.now(61_000)
    await r.restart().pass()
    expect(r.order).toEqual([`cancelledStory:${STORY}:unknown`, `cancelledStory:${STORY}:unknown`, 'settle', 'stop-wakes'])
  })

  const pendingRecord = (attempts: number, rule: 'settle-on-done' | 'settle-cancelled' = 'settle-on-done'): AutomationRecord => ({
    commandId: 'hub:old', threadId: THREAD, rule, key: rule === 'settle-cancelled' ? STORY : null, value: null, at: iso(-60 * MIN), attemptedAt: iso(-45 * MIN), status: 'pending', attempts,
    payload: { action: rule === 'settle-cancelled' ? { rule, threadId: THREAD, subject: STORY, ordinal: 1, cleanup: false } : { rule, threadId: THREAD, subject: STORY } },
  }) as AutomationRecord
  /** docketship#4321: a settle record follows the claim it settles; a claim written after the record is a new claim that settles again. */
  const claimedBefore = (): ThreadFacts => doneThread({ messages: [message('m1', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.', { createdAt: iso(-90 * MIN) })] })

  it('(#2255) a settle-on-done record spent after 5 failed sends is dropped, as the bridge drops it, and never sent again', async () => {
    const r = await rig({ threads: [claimedBefore()] })
    r.records.set('hub:old', pendingRecord(5))
    await r.restart().pass()
    expect(r.inbox).toEqual([])
    expect(r.records.get('hub:old')).toMatchObject({ status: 'dropped' })
  })

  it('(#2255) a settle-cancelled record keeps retrying past 5 sends', async () => {
    const cancelled = thread({ runs: [{ status: 'cancelled', ordinal: 1, requestedAt: iso(-60 * MIN), runId: 'r1' }] })
    const r = await rig({ threads: [cancelled], launches: [launch(THREAD)], closed: false, cancelledStory: async () => undefined })
    r.records.set('hub:old', pendingRecord(5, 'settle-cancelled'))
    await r.restart().pass()
    expect(r.order).toEqual([`cancelledStory:${STORY}:unknown`, 'settle', 'stop-wakes'])
  })

  it('(#2255) a pending record whose thread is no longer due is dropped on the resend', async () => {
    const r = await rig({ threads: [doneThread({ settledAt: iso(-MIN) })] })
    r.records.set('hub:old', pendingRecord(1))
    await r.restart().pass()
    expect(r.inbox).toEqual([])
    expect(r.records.get('hub:old')).toMatchObject({ status: 'dropped' })
  })

  it('(#2255) the settle takes the bridge\'s effect claim before the send and keeps the claim in the pending payload', async () => {
    const log: string[] = []
    const r = await rig({ threads: [doneThread()], claims: claimsOf('claimed', log), failSettles: 1 })
    await r.runner.pass()
    expect(log).toEqual([`claim:${STORY}:settle:${THREAD}:settle-on-done:::`])
    expect([...r.records.values()][0]?.payload).toMatchObject({ claim: { key: 'effect:k', epoch: 1 } })
  })

  it('(#2255) a settle whose claim another process holds sends nothing and writes no record', async () => {
    const r = await rig({ threads: [doneThread()], claims: claimsOf('held', []) })
    await r.runner.pass()
    expect(r.inbox).toEqual([])
    expect(r.records.size).toBe(0)
  })

  it('(#2255) a resend confirms the held claim first and sends nothing when the claim went stale', async () => {
    const log: string[] = []
    const r = await rig({ threads: [claimedBefore()], claims: claimsOf('claimed', log, 'stale') })
    r.records.set('hub:old', { ...pendingRecord(1), payload: { action: { rule: 'settle-on-done', threadId: THREAD, subject: STORY }, claim: { key: 'effect:k', epoch: 1 } } } as AutomationRecord)
    await r.restart().pass()
    expect(log).toContain('confirm:{"resend":2}')
    expect(r.inbox).toEqual([])
  })

  it('(#2255) the archive reconcile stops asking after 3 asks that archived nothing', async () => {
    const r = await rig({ threads: [settledUnarchived()], launches: [launch(THREAD)] })
    r.records.set('old', settleRecord())
    for (let i = 0; i < 6; i += 1) {
      await r.restart().pass()
      r.now(6 * 60_000)
    }
    expect(r.order.filter((k) => k === 'settle')).toHaveLength(3)
  })
})

// 2026-11-08: the shadow decided settle-superseded for #2452's old thread af6ea932 at 17:26:29Z, 14 s after a hub restart. T3 queued af6ea932's next run at
// 17:27:05Z, when its background test run finished. The restarted settle runner's first send of that pass was #2423's (record at 17:28:04Z), whose subject
// sorts before #2452's, and it waited out the agent's 10 s timeout. When the pass reached af6ea932, `due()` no longer listed it (a superseded thread needs
// every run settled), so `stillDue` on an exact read was false and the runner claimed nothing and wrote nothing.
describe('hub settle class against a superseded thread that resumes before the pass reaches it (docketship#2554)', () => {
  const NEWER = threadIdFor(STORY, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
  const newer = (): ThreadFacts => thread({ threadId: NEWER, createdAt: iso(-10 * MIN), runs: [run('running')] })
  const idle = (): ThreadFacts => thread({ runs: [run('completed')] })
  const resumed = (): ThreadFacts => thread({ runs: [run('completed'), run('queued', 2)] })

  it('settles the old thread as superseded while every run of it is settled on the exact read', async () => {
    const log: string[] = []
    const r = await rig({ threads: [idle(), newer()], closed: false, claims: claimsOf('claimed', log), threadsAt: () => [idle(), newer()] })
    const pass = await r.runner.pass()
    expect(pass.settled).toEqual([{ rule: 'settle-superseded', threadId: THREAD }])
    expect([...r.records.values()]).toMatchObject([{ threadId: THREAD, rule: 'settle-superseded', status: 'sent' }])
  })

  it('claims nothing, records nothing and sends nothing when the old thread queued a run between the pass read and the exact read', async () => {
    const log: string[] = []
    // Call 1 is the pass's shared read, which lists the settle; every later call is the exact read before the effect, and after.
    const r = await rig({ threads: [idle(), newer()], closed: false, claims: claimsOf('claimed', log), threadsAt: (call) => (call === 1 ? [idle(), newer()] : [resumed(), newer()]) })
    const pass = await r.runner.pass()
    expect(pass.settled).toEqual([])
    expect(log).toEqual([])
    expect(r.records.size).toBe(0)
    expect(r.inbox).toEqual([])
  })
})
