// #4375: T3 0.1.11-nightly answers `Unknown request tag: scheduledTasks.list`. Every reader of the task list on this machine gets the rows from T3's database, and `scheduledTasks.delete` still goes to T3.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { createT3Commands } from '../../packages/agent/src/index.js'
import { localT3Client } from '../../packages/agent/src/t3-live.js'
import { createT3Client } from '../../src/t3/client.js'
import { t3WithoutTaskList, taskDb } from '../helpers/fakes/t3-no-task-list.js'

const TASKS = [
  { id: 't1', title: 'check CI', threadId: 'thr' },
  { id: 't2', title: 'other thread', threadId: 'elsewhere' },
]

let t3: Awaited<ReturnType<typeof t3WithoutTaskList>>
beforeEach(async () => {
  t3 = await t3WithoutTaskList()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await t3.close()
})

describe('a T3 with no scheduledTasks.list (#4375)', () => {
  it("stop-wakes on the agent deletes the check-back T3's database names, and no other thread's", async () => {
    vi.stubEnv('T3_STATE_DB', taskDb(TASKS))
    const commands = createT3Commands({ client: localT3Client('token', () => t3.url), newId: () => 'gen', openThread: async () => {}, environmentId: () => null })
    const held = { threadId: 'thr', pullRequests: [] } as unknown as AgentLinkThread
    const result = await commands.run({ v: 1, kind: 'stop-wakes', requestId: 'req-1', threadId: 'thr' }, new Map([['thr', held]]))
    expect(result.notes).toEqual(['deleted check-back "check CI" (t1)'])
    expect(t3.deleted).toEqual(['t1'])
  })

  it("a client with no local database passes the error on, so a remote T3 never reads this machine's rows", async () => {
    vi.stubEnv('T3_STATE_DB', taskDb(TASKS))
    const remote = createT3Client({ baseUrl: t3.url, token: 'token' })
    await expect(remote.listScheduledTasks!()).rejects.toThrow('Unknown request tag: scheduledTasks.list')
  })
})
