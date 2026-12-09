// docketship#2255 at the agent boundary: a hub `stop-wakes` command deletes the thread's scheduled tasks and stops the watch on each PR the thread links.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import type { ScheduledTaskSummary } from '../../../src/t3/rpc.js'
import { createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'

const T1 = '2026-10-09T11:00:00.000Z'
const held = (pullRequests: NonNullable<AgentLinkThread['pullRequests']>): AgentLinkThread => ({
  threadId: 'thr', title: 't', projectId: 'p', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
  runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, pullRequests,
}) as unknown as AgentLinkThread
const links = [
  { repo: 'acme/app', number: 7, source: 'linked' },
  { repo: 'acme/app', number: 8, source: 'branch' },
  { repo: 'acme/app', number: 9, source: 'linked' },
] as unknown as NonNullable<AgentLinkThread['pullRequests']>

function rig(over: { failDelete?: boolean; tasks?: ScheduledTaskSummary[] } = {}) {
  const calls: string[] = []
  const client = {
    listScheduledTasks: async () => over.tasks ?? [
      { id: 't1', title: 'check CI', threadId: 'thr', createdBy: 'agent', scheduleType: 'once' },
      { id: 't2', title: 'other thread', threadId: 'elsewhere', createdBy: 'agent', scheduleType: 'once' },
    ],
    deleteScheduledTask: async ({ id }: { id: string }) => { if (over.failDelete === true) throw new Error('T3 down'); calls.push(`delete:${id}`); return { id } },
    unwatchPullRequest: async (i: { threadId: string; repository: string; number: number }) => { calls.push(`unwatch:${i.threadId}:${i.repository}#${i.number}`); return { sequence: 1 } },
  } as unknown as T3CommandClient
  const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null })
  const known = new Map([['thr', held(links)]])
  return { calls, run: (pr?: { repo: string; number: number }) => commands.run({ v: 1, kind: 'stop-wakes', requestId: 'req-1', threadId: 'thr', ...(pr === undefined ? {} : { pr }) }, known) }
}

describe('stop-wakes command', () => {
  it('deletes only this thread\'s scheduled tasks and unwatches each linked PR except a branch guess', async () => {
    const r = rig()
    const result = await r.run()
    expect(r.calls).toEqual(['delete:t1', 'unwatch:thr:acme/app#7', 'unwatch:thr:acme/app#9'])
    expect(result.notes).toEqual(['deleted check-back "check CI" (t1)', 'stopped PR watch on acme/app#7', 'stopped PR watch on acme/app#9'])
  })

  it('limits the watch stop to the named PR and deletes no task, since the thread stays unsettled (#4458)', async () => {
    const r = rig()
    const result = await r.run({ repo: 'ACME/app', number: 9 })
    expect(r.calls).toEqual(['unwatch:thr:acme/app#9'])
    expect(result.notes).toEqual(['stopped PR watch on acme/app#9'])
  })

  // docketship#4458: T3 binds a webhook task and a recurring job the owner made to a thread the same way it binds the thread's own check-back.
  it('leaves a webhook task and an owner-created task, and deletes the thread\'s one-off and interval check-backs (#4458)', async () => {
    const r = rig({ tasks: [
      { id: 'hook', title: 'github webhook', threadId: 'thr', createdBy: 'agent', scheduleType: 'webhook' },
      { id: 'nightly', title: 'nightly report', threadId: 'thr', createdBy: 'user', scheduleType: 'interval' },
      { id: 'once', title: 'check CI', threadId: 'thr', createdBy: 'agent', scheduleType: 'once' },
      { id: 'every30', title: 'poll', threadId: 'thr', createdBy: 'agent', scheduleType: 'interval' },
      { id: 'other', title: 'other thread', threadId: 'elsewhere', createdBy: 'agent', scheduleType: 'once' },
    ] })
    const result = await r.run()
    expect(r.calls.filter((c) => c.startsWith('delete:'))).toEqual(['delete:once', 'delete:every30'])
    expect(result.notes?.slice(0, 2)).toEqual(['deleted check-back "check CI" (once)', 'deleted check-back "poll" (every30)'])
  })

  it('leaves a task whose creator or schedule type the list does not name (#4458)', async () => {
    const r = rig({ tasks: [{ id: 'bare', title: 'unknown', threadId: 'thr' }] })
    await r.run()
    expect(r.calls.filter((c) => c.startsWith('delete:'))).toEqual([])
  })

  it('reports a failed delete as a note and still stops the watches', async () => {
    const r = rig({ failDelete: true })
    const result = await r.run()
    expect(result.notes?.[0]).toBe('check-back delete failed for "check CI" (t1): T3 down')
    expect(r.calls).toEqual(['unwatch:thr:acme/app#7', 'unwatch:thr:acme/app#9'])
  })

  it('fails not-found for a thread this agent does not hold', async () => {
    const r = rig()
    const commands = createT3Commands({ client: {} as T3CommandClient, newId: () => 'g', openThread: async () => {}, environmentId: () => null })
    await expect(commands.run({ v: 1, kind: 'stop-wakes', requestId: 'r', threadId: 'nope' }, new Map())).rejects.toMatchObject({ code: 'not-found' })
    expect(r.calls).toEqual([])
  })
})
