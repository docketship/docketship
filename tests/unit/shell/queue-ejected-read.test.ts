// docketship#3983: the live single-PR read behind `queue-ejected`: one GraphQL call for state, head sha and queue membership.
import { describe, expect, it } from 'vitest'
import { readQueueState } from '../../../packages/hub/src/github-read/github-reads.ts'

const gh = (pullRequest: unknown, calls: string[][] = []) => ({
  run: async (args: string[]) => {
    calls.push([...args])
    return { stdout: JSON.stringify({ data: { repository: { pullRequest } } }), stderr: '' }
  },
})

describe('readQueueState', () => {
  it('reads state, head sha and queue membership with one graphql call for the PR', async () => {
    const calls: string[][] = []
    const queued = await readQueueState(gh({ state: 'OPEN', headRefOid: 'abc', isInMergeQueue: true, mergeQueueEntry: { state: 'QUEUED', position: 2 } }, calls), 'acme/app', 7)
    expect(queued).toEqual({ state: 'OPEN', headSha: 'abc', inQueue: true, autoMerge: false })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(expect.arrayContaining(['api', 'graphql', 'owner=acme', 'name=app']))
    expect(calls[0]?.join(' ')).toContain('number=7')
    expect(calls[0]?.join(' ')).toContain('isInMergeQueue')
    expect(calls[0]?.join(' ')).toContain('mergeQueueEntry')
    expect(calls[0]?.join(' ')).toContain('autoMergeRequest')
  })

  it('reads a PR with no entry as out of the queue, and a missing flag with an entry as in it', async () => {
    expect(await readQueueState(gh({ state: 'OPEN', headRefOid: 'abc', isInMergeQueue: false, mergeQueueEntry: null }), 'acme/app', 7)).toEqual({ state: 'OPEN', headSha: 'abc', inQueue: false, autoMerge: false })
    expect(await readQueueState(gh({ state: 'OPEN', headRefOid: 'abc', mergeQueueEntry: { state: 'QUEUED', position: 1 } }), 'acme/app', 7)).toMatchObject({ inQueue: true })
  })

  // docketship#5308: a PR whose auto-merge waits on its checks has an `autoMergeRequest` and no queue entry yet.
  it('reads a pending auto-merge request as autoMerge', async () => {
    expect(await readQueueState(gh({ state: 'OPEN', headRefOid: 'abc', isInMergeQueue: false, mergeQueueEntry: null, autoMergeRequest: { enabledAt: '2026-11-27T16:43:46Z' } }), 'acme/app', 7)).toEqual({ state: 'OPEN', headSha: 'abc', inQueue: false, autoMerge: true })
  })

  it('throws when the repo has no such PR', async () => {
    await expect(readQueueState(gh(null), 'acme/app', 7)).rejects.toThrow()
  })
})
