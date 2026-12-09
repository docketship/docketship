// A settle that T3 rejects for a queued message (replies sent while a question was open) cancels the thread's queued runs and retries once.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'

const T1 = '2026-10-09T11:00:00.000Z'
const QUEUED_ERROR = 'OrchestrationV2DispatchCommandError: Thread thr has a queued message. Send it or remove it from the queue before settling.'
const run = (runId: string, status: string) => ({ runId, status })
const thread = (runs: unknown[]): AgentLinkThread => ({
  threadId: 'thr', title: 't', projectId: 'p', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
  runs, messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null,
}) as unknown as AgentLinkThread

function rig(settleErrors: Array<string | null>, ownerSaw: (() => boolean) | null = () => false) {
  const calls: string[] = []
  const warns: string[] = []
  const queue = [...settleErrors]
  const client = {
    settleThread: async (i: { commandId: string }) => {
      const failure = queue.shift() ?? null
      calls.push(`settle:${i.commandId}${failure === null ? '' : ':fail'}`)
      if (failure !== null) throw new Error(failure)
      return { sequence: 1 }
    },
    cancelQueuedRun: async (i: { threadId: string; runId: string }) => { calls.push(`cancel:${i.threadId}:${i.runId}`); return { sequence: 2 } },
  } as unknown as T3CommandClient
  const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, warn: (m: string) => warns.push(m), ...(ownerSaw === null ? {} : { ownerSawRecently: ownerSaw }) })
  const go = (runs: unknown[], rule?: string) => commands.run({ v: 1, kind: 'settle', requestId: 'req-1', threadId: 'thr', ...(rule === undefined ? {} : { rule }) }, new Map([['thr', thread(runs)]]))
  return { calls, warns, go }
}

describe('settle command with a queued message', () => {
  it('cancels each queued run, retries the settle once and logs the count', async () => {
    const r = rig([QUEUED_ERROR, null])
    await r.go([run('r1', 'completed'), run('q1', 'queued'), run('q2', 'queued')])
    expect(r.calls).toEqual(['settle:req-1:fail', 'cancel:thr:q1', 'cancel:thr:q2', 'settle:req-1:retry'])
    expect(r.warns.some((w) => w.includes('2') && w.includes('thr'))).toBe(true)
  })

  it('never cancels a queued run for the closed-subject sweep, so the thread stays (docketship#5286)', async () => {
    const r = rig([QUEUED_ERROR, null])
    await expect(r.go([run('q1', 'queued')], 'settle-closed')).rejects.toThrow(/queued message/)
    expect(r.calls).toEqual(['settle:req-1:fail'])
  })

  it('refuses a closed-subject sweep settle of a thread the owner opened in the last day, read as the command runs (docketship#5398)', async () => {
    const r = rig([null], () => true)
    await expect(r.go([run('r1', 'completed')], 'settle-closed')).rejects.toThrow(/opened/)
    expect(r.calls).toEqual([])
    await r.go([run('r1', 'completed')], 'settle-on-done')
    expect(r.calls).toEqual(['settle:req-1'])
  })

  it('refuses a closed-subject sweep settle when it has no way to read the open time (docketship#5398)', async () => {
    const r = rig([null], null)
    await expect(r.go([run('r1', 'completed')], 'settle-closed')).rejects.toThrow(/opened/)
    expect(r.calls).toEqual([])
  })

  it('does not touch the queue when the settle succeeds first time', async () => {
    const r = rig([null])
    await r.go([run('q1', 'queued')])
    expect(r.calls).toEqual(['settle:req-1'])
  })

  it('surfaces another error without cancelling anything', async () => {
    const r = rig(['Thread thr is still running. Stop it before settling.'])
    await expect(r.go([run('q1', 'queued')])).rejects.toThrow(/still running/)
    expect(r.calls).toEqual(['settle:req-1:fail'])
  })

  it('surfaces the error when the retry fails too, after one retry only', async () => {
    const r = rig([QUEUED_ERROR, QUEUED_ERROR])
    await expect(r.go([run('q1', 'queued')])).rejects.toThrow(/queued message/)
    expect(r.calls).toEqual(['settle:req-1:fail', 'cancel:thr:q1', 'settle:req-1:retry:fail'])
  })
})
