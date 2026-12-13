// docketship#3456: a PR row that conflicts with its base while its thread ended waiting on the owner gets one rebase reply per head sha, at the agent-link boundary.
// A fake agent is a raw WebSocket client that records every command the hub sends and answers ok. Facts come from the bridge's own fixtures; nothing starts T3, GitHub or a bridge.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ThreadSchema } from '@docketship/contracts'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { afterAll, describe, expect, it } from 'vitest'
import { createAgentLink, createMemoryThreadStore, pendingRequestThreads } from '../../../packages/hub/src/index.ts'
import { createMessageRunner } from '../../../packages/hub/src/automation-message.ts'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type LaunchRecord, type PrSnapshot, type ThreadFacts } from '../../../src/core/model.js'
import { launchedByDocketship } from '../../helpers/launched-by-docketship.js'
import { threadIdFor } from '../../../src/core/work.js'
import { issue, iso, message, MIN, pr, REPO, run, T0, thread } from '../../helpers/runtime-fixtures.js'
import { withRowFeed } from '../../helpers/hub-row-feed.js'

const TOKEN = 'test-token'
type AgentThread = z.infer<typeof ThreadSchema>

const storyOf = (n: number): `story:${string}` => `story:${REPO}#${n}`
const threadOf = (n: number): string => threadIdFor(storyOf(n), `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa000${n}`)
const launchOf = (n: number): LaunchRecord => ({ threadId: threadOf(n), subjectKey: storyOf(n), kind: 'start', commandId: `c${n}`, branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null }) as LaunchRecord

/** A story thread that opened its PR and ended asking the owner to merge. */
const mergeAsk = (n: number, id = `w${n}`): ThreadFacts => thread({ threadId: threadOf(n), runs: [run('completed')], messages: [message(id, `Opened PR #${n + 100}.\nRecommendation: Merge it, because CI is green.\nWAITING ON OWNER: press Merge on PR ${n + 100} once CI is green (Claude cannot press Merge)`)] })
const prOf = (n: number, over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ key: `pr:${REPO}#${n + 100}`, number: n + 100, url: `https://github.com/${REPO}/pull/${n + 100}`, closes: [storyOf(n)], checks: 'success', mergeable: 'CONFLICTING', headSha: `${String(n).repeat(8)}${'a'.repeat(32)}`, ...over })
const issueOf = (n: number): IssueFacts => issue({ key: storyOf(n), number: n, title: `Story ${n}`, url: `https://github.com/${REPO}/issues/${n}` })

const reported = (facts: ThreadFacts): AgentThread => ({
  ...facts, title: 'Work story', projectId: 'p1', worktreePath: null, scheduledTasks: [], modelSelection: null, messages: [...facts.messages].reverse(), openUserInput: null, pendingRequest: false,
} as unknown as AgentThread)

const servers: Server[] = []
const sockets: WebSocket[] = []
afterAll(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

interface Sent { kind: string; threadId: string; text?: string }

async function rig(stories: number[], prs: PrSnapshot[], threads: ThreadFacts[], refState?: (repo: string, number: number) => Promise<'open' | 'closed'>, fix = false, budgetCheck?: () => Promise<never>) {
  const launches = stories.map((n): LaunchRecord => (fix ? { ...launchOf(n), threadId: fixThreadOf(n), subjectKey: `pr:${REPO}#${n + 100}`, kind: 'fix' } : launchOf(n)))
  const clock = { at: T0 }
  const state: { prs: PrSnapshot[]; threads: ThreadFacts[] } = { prs, threads }
  const records = new Map<string, AutomationRecord>()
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
  socket.on('message', (data) => {
    const sent = JSON.parse(String(data)) as Sent & { requestId?: string; messageId?: string }
    inbox.push(sent)
    if (sent.kind === 'message' && sent.messageId !== undefined) receipts.add(sent.messageId)
    if (typeof sent.requestId === 'string') socket.send(JSON.stringify({ v: 1, kind: 'reply', requestId: sent.requestId, ok: true, result: sent.kind === 'stop-wakes' ? { notes: [] } : {} }))
  })
  socket.send(JSON.stringify({ v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0', t3EnvironmentId: 'env-1', bootId: 'b', lastSeq: 0, commandKinds: ['stop-wakes', 'pending-requests'] }))
  socket.send(JSON.stringify({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: threads.map(reported) }))
  for (let attempt = 0; attempt < 100 && (await link.list()).length < threads.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  const sources = withRowFeed({
    github: () => ({ issues: fix ? [] : stories.map(issueOf), prs: state.prs, envs: [], problem: null }),
    threads: async () => state.threads,
    ledger: () => ({ launches, adopted: {}, snoozes: [], automation: [...records.values()] }),
    policy: () => ({ repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' } } }),
  }, () => new Date(clock.at))
  const runner = createMessageRunner({
    sources,
    holds: async () => true,
    threads: link,
    automation: { record: async (id, record) => void records.set(id, { ...record, commandId: id }), mark: async (id, status) => void (records.has(id) && records.set(id, { ...records.get(id)!, status })) },
    claims: null as never,
    inputs: {
      pendingRequests: () => pendingRequestThreads(link),
      wakeText: async ({ event }) => `WAKE ${event}`,
      wakeReceipt: async (_threadId, messageId) => (receipts.has(messageId) ? messageId : null),
      endingNudges: true,
    },
    serves: async (_threadId, kind) => link.serves('beta', kind),
    ...(budgetCheck === undefined ? {} : { storyBudget: { check: budgetCheck } }),
    prState: async () => 'OPEN',
    ...(refState === undefined ? {} : { refState: async (ref: { repo: string; number: number }) => refState(ref.repo, ref.number) }),
    readyStory: async () => undefined,
    newId: (() => { let n = 0; return () => `rec-${++n}` })(),
    now: () => new Date(clock.at),
  })
  return { runner, inbox, records, state }
}

describe('a conflicting PR goes back to its thread to rebase (docketship#3456)', () => {
  it('sends one rebase reply for the head sha of a conflicting PR whose thread ended waiting on the owner, and none on the next pass at the same sha', async () => {
    const r = await rig([5], [prOf(5)], [mergeAsk(5)])
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
    const text = r.inbox.find((m) => m.kind === 'message')?.text ?? ''
    expect(text).toMatch(/rebase/i)
    expect(text).toContain('origin/develop')
    expect(text).toContain('--force-with-lease')
    expect(text).toContain('## Parked')
    expect([...r.records.values()]).toMatchObject([{ rule: 'nudge', status: 'sent' }])
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
  })

  it('sends the reply again when the thread pushed a new head that conflicts again and asked again', async () => {
    const r = await rig([5], [prOf(5)], [mergeAsk(5, 'w5')])
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
    r.state.prs = [prOf(5, { headSha: 'b'.repeat(40) })]
    r.state.threads = [mergeAsk(5, 'w5b')]
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(2)
  })

  it('sends no rebase reply to a PR that does not conflict', async () => {
    const r = await rig([5], [prOf(5, { mergeable: 'MERGEABLE' })], [mergeAsk(5)])
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toEqual([])
  })

  it('dispatches the rebase for every conflicting row waiting on the owner in its first pass and counts them (the backfill)', async () => {
    const stories = [5, 6, 7]
    const r = await rig(stories, stories.map((n) => prOf(n)), stories.map((n) => mergeAsk(n)))
    const first = await r.runner.pass()
    expect(first.sent.filter((s) => s.rule === 'nudge')).toHaveLength(3)
    expect(new Set(r.inbox.filter((m) => m.kind === 'message').map((m) => m.threadId)).size).toBe(3)
    const second = await r.runner.pass()
    expect(second.sent).toEqual([])
  })
})

/** T3's idle compaction: a user-role `/compact` T3 writes to a quiet thread, after the thread's last reply (docketship#5286). */
const compacted = (facts: ThreadFacts, id: string): ThreadFacts => ({ ...facts, messages: [...facts.messages, message(`idle-compact:${facts.threadId}:${id}`, '/compact', { role: 'user', createdBy: 'agent', createdAt: iso(-MIN) })] })

describe('a rebase reply reaches a thread T3 compacted while idle (docketship#5286)', () => {
  it('sends the rebase reply when the newest message is an idle compaction', async () => {
    const r = await rig([5], [prOf(5)], [compacted(mergeAsk(5), 'c1')])
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message').map((m) => m.text)).toEqual([expect.stringMatching(/Rebase this branch/)])
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
  })

  it('still waits while the newest message is one a person sent', async () => {
    const asked = mergeAsk(5)
    const r = await rig([5], [prOf(5)], [{ ...asked, messages: [...asked.messages, message('u1', 'hold on', { role: 'user', createdBy: 'user', createdAt: iso(-2 * MIN) }), message('idle-compact:x', '/compact', { role: 'user', createdBy: 'agent', createdAt: iso(-MIN) })] }])
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toEqual([])
  })
})

/** A Fix thread on the PR row itself: no open story of its own, so no `settle-blocked` can fire for it. */
const fixThreadOf = (n: number): string => threadIdFor(`pr:${REPO}#${n + 100}`, `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa000${n}`)
const waitsOn = (n: number, ref: string): ThreadFacts => thread({ threadId: fixThreadOf(n), runs: [run('completed')], messages: [message(`b${n}`, `Opened PR #${n + 100}.\nWAITING ON ${ref}: the parser lands first`)] })

describe('a PR row waiting on a ref that has closed (docketship#5286)', () => {
  const ready = prOf(5, { mergeable: 'MERGEABLE', closes: [] })

  it('sends one message that names the closed ref, once per thread and ref', async () => {
    const reads: string[] = []
    const r = await rig([5], [ready], [waitsOn(5, '#50')], async (repo, number) => { reads.push(`${repo}#${number}`); return 'closed' }, true)
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message').map((m) => m.text)).toEqual([expect.stringContaining(`${REPO}#50 is closed`)])
    expect(reads[0]).toBe(`${REPO}#50`)
    r.state.threads = [{ ...waitsOn(5, '#50'), messages: [message('b9', 'Still here.\nWAITING ON #50: the parser lands first')] }]
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
  })

  it('goes out on a compacted PR row whose stored brief also breaks a rule, and reads the closed ref once', async () => {
    let reads = 0
    const brief = { head: null, parts: { what: 'w', why: 'Owner-only: architecture', evidence: 'CI green', recommendation: 'Ship it', options: '- Keep it: stays\n- Move it (Recommended): moves' } }
    // The runner sends nothing while the budget refuses, so the nudge stays due and a second pass asks for the ref again.
    const r = await rig([5], [prOf(5, { mergeable: 'MERGEABLE', closes: [], brief })], [compacted(waitsOn(5, '#50'), 'c3')], async () => { reads += 1; return 'closed' }, true)
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message').map((m) => m.text)).toEqual([expect.stringContaining(`${REPO}#50 is closed`)])
    expect(reads).toBe(1)
  })

  it('reads a closed ref once while its message stays due', async () => {
    let reads = 0
    const r = await rig([5], [prOf(5, { mergeable: 'MERGEABLE' })], [waitsOn(5, '#50')], async () => { reads += 1; return 'closed' }, true, async () => ({ limit: 'turns', spent: 9, budget: 1 }) as never)
    await r.runner.pass()
    r.state.prs = [prOf(5, { mergeable: 'MERGEABLE', title: 'moved' })]
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toEqual([])
    expect(reads).toBe(1)
  })

  it('reaches a compacted thread too', async () => {
    const r = await rig([5], [ready], [compacted(waitsOn(5, '#50'), 'c2')], async () => 'closed', true)
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toHaveLength(1)
  })

  it.each<[string, (() => Promise<'open' | 'closed'>) | undefined]>([
    ['the ref reads open', async () => 'open'],
    ['the ref cannot be read', async () => { throw new Error('gh down') }],
    ['the hub has no ref read', undefined],
  ])('sends nothing while %s', async (_name, refState) => {
    const r = await rig([5], [ready], [waitsOn(5, '#50')], refState, true)
    await r.runner.pass()
    expect(r.inbox.filter((m) => m.kind === 'message')).toEqual([])
    expect(r.records.size).toBe(0)
  })

  it('reads an open ref once, not on every pass', async () => {
    let reads = 0
    const r = await rig([5], [ready], [waitsOn(5, '#50')], async () => { reads += 1; return 'open' }, true)
    await r.runner.pass()
    await r.runner.pass()
    expect(reads).toBe(1)
  })
})
