// docketship#2685 at the agent boundary: an `answer` command responds to the thread's open question (T3 `runtime-request.respond`); a `message.dispatch` would queue behind it and the thread would never see it.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'

const T1 = '2026-10-09T11:00:00.000Z'
const held = (openUserInput: AgentLinkThread['openUserInput']): AgentLinkThread => ({
  threadId: 'thr', title: 't', projectId: 'p', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
  runs: [], messages: [], openUserInput, subagents: [], scheduledTasks: [], modelSelection: null,
}) as unknown as AgentLinkThread

const DETAIL = {
  runtimeRequests: [
    { id: 'rq-old', kind: 'user_input', status: 'resolved', createdAt: T1 },
    { id: 'rq-1', kind: 'user_input', status: 'pending', createdAt: T1 },
  ],
  turnItems: [
    { type: 'user_input_request', requestId: 'rq-old', questions: [{ id: 'old-q' }] },
    { type: 'user_input_request', requestId: 'rq-1', questions: [{ id: 'q-a', question: 'Which?' }, { id: 'q-b', question: 'And?' }] },
    { type: 'message' },
  ],
}

function rig(over: { detail?: typeof DETAIL | 'throws'; withRespond?: boolean } = {}) {
  const calls: string[] = []
  const client = {
    ...(over.withRespond === false ? {} : { respondRuntimeRequest: async (i: { threadId: string; requestId: string; answers: Record<string, string> }) => { calls.push(`respond:${i.threadId}:${i.requestId}:${JSON.stringify(i.answers)}`); return { sequence: 1 } } }),
    threadDetail: async () => { if (over.detail === 'throws') throw new Error('T3 down'); return over.detail ?? DETAIL },
    dispatchMessage: async (i: { text: string }) => { calls.push(`message:${i.text}`); return { sequence: 2 } },
  } as unknown as T3CommandClient
  const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null })
  const run = (known: Map<string, AgentLinkThread>) => commands.run({ v: 1, kind: 'answer', requestId: 'req-1', threadId: 'thr', text: 'Use jitter.' }, known)
  return { calls, run, commands }
}

describe('answer command', () => {
  it('responds to the open question with the text for every question id and dispatches no message', async () => {
    const r = rig()
    await r.run(new Map([['thr', held({ text: 'Which?', askedAt: T1 })]]))
    expect(r.calls).toEqual(['respond:thr:rq-1:{"q-a":"Use jitter.","q-b":"Use jitter."}'])
  })

  it('dispatches the text as a message when the thread has no open question', async () => {
    const r = rig()
    await r.run(new Map([['thr', held(null)]]))
    expect(r.calls).toEqual(['message:Use jitter.'])
  })

  it('dispatches the text as a message when T3 lists no pending question request', async () => {
    const r = rig({ detail: { runtimeRequests: [], turnItems: [] } })
    await r.run(new Map([['thr', held({ text: 'Which?', askedAt: T1 })]]))
    expect(r.calls).toEqual(['message:Use jitter.'])
  })

  it('fails the command when the T3 read of the question throws, and dispatches nothing', async () => {
    const r = rig({ detail: 'throws' })
    await expect(r.run(new Map([['thr', held({ text: 'Which?', askedAt: T1 })]]))).rejects.toMatchObject({ code: 'internal' })
    expect(r.calls).toEqual([])
  })

  it('is listed among the command kinds', () => {
    expect(rig().commands.kinds).toContain('answer')
  })

  it('fails not-found for a thread this agent does not hold', async () => {
    await expect(rig().run(new Map())).rejects.toMatchObject({ code: 'not-found' })
  })
})
