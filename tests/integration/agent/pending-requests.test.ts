// docketship#2256 at the agent boundary: the agent reports, per thread, whether T3 holds a pending runtime request, and names the report in its hello's commandKinds.
// The hub's hand guard (settle-hand and the hand nudge) fails closed without the report.
import { afterEach, describe, expect, it } from 'vitest'
import { AgentLinkMessageSchema, AgentToHubSchema } from '@docketship/contracts'
import { listPendingUserInputIdsFromDb } from '../../../src/t3/pending-requests-db.js'
import { createFixture, fakeClient, startAgent, T1 } from './agent-fixture.js'

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

async function connected(setup: (fx: ReturnType<typeof createFixture>) => void) {
  const fx = createFixture()
  setup(fx)
  const { client } = fakeClient()
  const run = await startAgent({ dbPath: fx.dbPath, client })
  stops.push(run.stop, async () => fx.close())
  const snapshot = await run.hub.waitFor((m) => m.kind === 'snapshot')
  return { fx, run, snapshot }
}

describe('pending runtime request report (#2256)', () => {
  it('flags each thread with a pending request true and every other thread false', async () => {
    const { snapshot } = await connected((fx) => {
      fx.thread('thr-asks', T1)
      fx.thread('thr-quiet', T1)
      fx.thread('thr-answered', T1)
      fx.request('thr-asks', 'pending')
      fx.request('thr-answered', 'resolved')
    })
    const flags = Object.fromEntries((snapshot.kind === 'snapshot' ? snapshot.threads : []).map((t) => [t.threadId, t.pendingRequest]))
    expect(flags).toEqual({ 'thr-asks': true, 'thr-quiet': false, 'thr-answered': false })
  })

  it('names pending-requests in the hello commandKinds beside stop-wakes', async () => {
    const { run } = await connected((fx) => fx.thread('thr-a', T1))
    const hello = run.hub.received[0]
    expect(hello).toMatchObject({ kind: 'hello' })
    expect(hello?.kind === 'hello' ? hello.commandKinds : []).toEqual(expect.arrayContaining(['stop-wakes', 'pending-requests']))
  })

  it('sends a change when a request appears and another when it clears', async () => {
    const { fx, run } = await connected((f) => f.thread('thr-a', T1))
    fx.request('thr-a', 'pending')
    await run.agent.poll()
    const asked = await run.hub.waitFor((m) => m.kind === 'changes' && m.threads.some((t) => t.pendingRequest === true))
    expect(asked.kind).toBe('changes')
    fx.dropRequests()
    await run.agent.poll()
    await run.hub.waitFor((m) => m.kind === 'changes' && m.threads.some((t) => t.pendingRequest === false), run.hub.received.indexOf(asked) + 1)
  })

  it('leaves scheduledTasks out of every thread when the task read fails, and reports it as an array when the read works', async () => {
    const broken = await connected((fx) => {
      fx.thread('thr-a', T1)
      fx.dropTasksTable()
    })
    const read = (m: typeof broken.snapshot) => (m.kind === 'snapshot' ? m.threads : [])
    expect(read(broken.snapshot).map((t) => 'scheduledTasks' in t)).toEqual([false])
    const fine = await connected((fx) => {
      fx.thread('thr-a', T1)
      fx.task('task-1', 'check back', 'thr-a')
    })
    expect(read(fine.snapshot)[0]?.scheduledTasks).toEqual([{ id: 'task-1', title: 'check back', threadId: 'thr-a' }])
  })

  it('is additive: a thread without the flag and a message with the new ids still parse', () => {
    const thread = { threadId: 't', title: '', projectId: null, createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null, runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null }
    expect(AgentToHubSchema.safeParse({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [thread] }).success).toBe(true)
    const { scheduledTasks: _tasks, ...unknownTasks } = thread
    expect(AgentToHubSchema.safeParse({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [unknownTasks] }).success).toBe(true)
    expect(AgentToHubSchema.safeParse({ v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [{ ...thread, pendingRequest: false }] }).success).toBe(true)
    expect(AgentLinkMessageSchema.safeParse({ v: 1, kind: 'message', requestId: 'r', threadId: 't', text: 'x' }).success).toBe(true)
    expect(AgentLinkMessageSchema.safeParse({ v: 1, kind: 'message', requestId: 'r', threadId: 't', text: 'x', commandId: 'c', messageId: 'm' }).success).toBe(true)
  })
})

describe('pending user-input request ids (docketship#2685)', () => {
  it('lists the pending user_input requests of one thread, oldest first, and no approval, resolved or other-thread request', () => {
    const fx = createFixture()
    stops.push(async () => fx.close())
    fx.thread('thr-asks', T1)
    fx.thread('thr-other', T1)
    fx.request('thr-asks', 'pending', 'user_input')
    fx.request('thr-asks', 'pending', 'approval')
    fx.request('thr-asks', 'resolved', 'user_input')
    fx.request('thr-asks', 'pending', 'user_input')
    fx.request('thr-other', 'pending', 'user_input')
    const ids = listPendingUserInputIdsFromDb('thr-asks', fx.dbPath)
    expect(ids).toEqual(['rq-1', 'rq-4'])
    expect(listPendingUserInputIdsFromDb('thr-quiet', fx.dbPath)).toEqual([])
  })
})
