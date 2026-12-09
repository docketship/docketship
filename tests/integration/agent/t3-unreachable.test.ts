// docketship#2744: T3 was down on the agent machine, and the agent answered `internal` ("the bridge hit a bug") where `t3-unreachable` is the transient code the hub retries.
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { CommandError, createT3Commands } from '../../../packages/agent/src/index.js'
import { liveT3Origin } from '../../../packages/agent/src/t3-live.js'
import { createT3Client } from '../../../src/t3/client.js'
import { T3Error } from '../../../src/t3/errors.js'

const T1 = '2026-11-12T11:00:00.000Z'
const thread = {
  threadId: 'thr', title: 't', projectId: 'p', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
  runs: [], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, missingWorktree: { path: '/gone', checkedOutAt: null },
} as unknown as AgentLinkThread

describe('liveT3Origin with no live T3 on this machine (docketship#2744)', () => {
  it('throws a T3Error whose outcome is unreachable, naming the missing runtime file', () => {
    const error = (() => { try { liveT3Origin(() => undefined) } catch (e) { return e } return null })()
    expect(error).toBeInstanceOf(T3Error)
    expect((error as T3Error).outcome).toBe('unreachable')
    expect((error as T3Error).message).toMatch(/^no T3 is running on this machine/)
  })

  it('returns the origin when T3 is live', () => {
    expect(liveT3Origin(() => 'http://127.0.0.1:3774')).toBe('http://127.0.0.1:3774')
  })

  it('reaches the hub as a t3-unreachable command error when a command runs while T3 is down', async () => {
    const client = createT3Client({ baseUrl: 'http://127.0.0.1:1', liveBaseUrl: () => liveT3Origin(() => undefined), token: 't' })
    const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null })
    const error = await commands.run({ v: 1, kind: 'settle', requestId: 'req-1', threadId: 'thr' }, new Map([['thr', thread]])).then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(CommandError)
    expect((error as CommandError).code).toBe('t3-unreachable')
  })
})
