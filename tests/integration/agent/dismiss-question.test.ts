// docketship#2685 at the agent boundary: a hub `dismiss-question` command dismisses each pending user-input request of the thread through T3's `thread.user-input.dismiss`.
// A message sent to a thread with an open question queues behind it and never starts, so the question goes first.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'

const T1 = '2026-11-09T11:00:00.000Z'
const held = (): AgentLinkThread => ({
  threadId: 'thr', title: 't', projectId: 'p', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
  runs: [], messages: [], openUserInput: 'wait for PR #2466?', subagents: [], scheduledTasks: [], modelSelection: null, pullRequests: [],
}) as unknown as AgentLinkThread

function rig(over: { ids?: string[]; withReader?: boolean; failDismiss?: boolean } = {}) {
  const calls: string[] = []
  const client = {
    dismissUserInput: async (i: { commandId: string; threadId: string; requestId: string }) => {
      if (over.failDismiss === true) throw new Error('T3 down')
      calls.push(`dismiss:${i.threadId}:${i.requestId}`)
      return { sequence: 1 }
    },
  } as unknown as T3CommandClient
  const commands = createT3Commands({
    client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null,
    ...(over.withReader === false ? {} : { pendingUserInputIds: (threadId: string) => (threadId === 'thr' ? (over.ids ?? ['req-a']) : []) }),
  })
  const known = new Map([['thr', held()]])
  return { calls, commands, run: (threadId = 'thr') => commands.run({ v: 1, kind: 'dismiss-question', requestId: 'cmd-1', threadId }, known) }
}

describe('dismiss-question command', () => {
  it('dismisses the thread\'s pending user-input request', async () => {
    const r = rig()
    const result = await r.run()
    expect(r.calls).toEqual(['dismiss:thr:req-a'])
    expect(result.notes).toEqual(['dismissed question req-a'])
  })

  it('dismisses every pending request of the thread', async () => {
    const r = rig({ ids: ['req-a', 'req-b'] })
    await r.run()
    expect(r.calls).toEqual(['dismiss:thr:req-a', 'dismiss:thr:req-b'])
  })

  it('succeeds with a note when the thread has no pending question', async () => {
    const r = rig({ ids: [] })
    const result = await r.run()
    expect(r.calls).toEqual([])
    expect(result.notes).toEqual(['no pending question'])
  })

  it('names itself in the agent hello only when it can read the requests', () => {
    expect(rig().commands.kinds).toContain('dismiss-question')
    expect(rig({ withReader: false }).commands.kinds).not.toContain('dismiss-question')
  })

  it('fails invalid when the agent cannot read pending requests', async () => {
    await expect(rig({ withReader: false }).run()).rejects.toMatchObject({ code: 'invalid' })
  })

  it('fails not-found for a thread this agent does not hold', async () => {
    const r = rig()
    await expect(r.commands.run({ v: 1, kind: 'dismiss-question', requestId: 'r', threadId: 'nope' }, new Map())).rejects.toMatchObject({ code: 'not-found' })
  })

  it('fails with a T3 error when the dismiss fails', async () => {
    await expect(rig({ failDismiss: true }).run()).rejects.toThrow('T3 down')
  })
})
