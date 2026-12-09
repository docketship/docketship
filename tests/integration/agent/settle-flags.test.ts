// docketship#3231: the agent's `settle` and `retire` refuse a thread James pinned or marked "Do not settle", so every rule and the row button share one guard.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { CommandError, createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'

const T1 = '2026-11-12T11:00:00.000Z'
const thread = (over: Record<string, unknown> = {}): AgentLinkThread => ({
  threadId: 'thr', title: 't', projectId: 'p', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
  runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
  missingWorktree: { path: '/gone', checkedOutAt: null },
  ...over,
}) as unknown as AgentLinkThread

function rig() {
  const settles: string[] = []
  const client = { settleThread: async (i: { commandId: string }) => { settles.push(i.commandId); return { sequence: 1 } } } as unknown as T3CommandClient
  const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null })
  const go = (kind: 'settle' | 'retire', over: Record<string, unknown>) => commands.run({ v: 1, kind, requestId: 'req-1', threadId: 'thr' }, new Map([['thr', thread(over)]]))
  return { settles, go }
}

describe('settle and retire on a flagged thread (#3231)', () => {
  it.each([
    ['settle', 'pinnedAt', /pinned/],
    ['settle', 'autoSettleDisabledAt', /Do not settle/],
    ['retire', 'pinnedAt', /pinned/],
    ['retire', 'autoSettleDisabledAt', /Do not settle/],
  ] as const)('%s on a thread with %s set returns conflict naming the flag and makes no settleThread call', async (kind, flag, named) => {
    const r = rig()
    const error = await r.go(kind, { [flag]: '2026-11-12T10:00:00.000Z' }).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(CommandError)
    expect((error as CommandError).code).toBe('conflict')
    expect((error as CommandError).message).toMatch(named)
    expect(r.settles).toEqual([])
  })

  it('settles a thread whose flags are null or absent', async () => {
    const r = rig()
    await r.go('settle', { pinnedAt: null, autoSettleDisabledAt: null })
    await r.go('settle', {})
    expect(r.settles).toEqual(['req-1', 'req-1'])
  })
})
