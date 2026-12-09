// docketship#2273, ported from the bridge's missing-worktree action tests: when `restore` or the worktree recovery before `message` cannot recreate a thread's worktree,
// the agent's conflict names what the page needs to show: the missing folder, the deleted branch, or the folder that holds the branch. Real git repository in a temp dir.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentLinkThread } from '@docketship/contracts'
import { CommandError, createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'
import { nodeGitRunner } from '../../../src/launch/worktree.js'
import { git } from '../../helpers/git-fixture.js'
import { realTmpDir } from '../../helpers/tmp.js'

const T1 = '2026-11-06T11:00:00.000Z'
const thread = (threadId: string, extra: Partial<AgentLinkThread> = {}): AgentLinkThread => ({
  threadId, title: 't', projectId: 'p1', createdAt: T1, updatedAt: T1, settledAt: null, archivedAt: null, deletedAt: null, branch: null, worktreePath: null, parentThreadId: null,
  runs: [{ runId: 'r1', ordinal: 1, status: 'failed', requestedAt: T1, error: null }], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
}) as AgentLinkThread

/** A repo with branch story/live checked out in a worktree, and a free branch story/free. Worktrees sit inside the main checkout so git finds the repo from a deleted folder's parent. */
function repo() {
  const main = join(realTmpDir('wt-messages-'), 'main')
  mkdirSync(main)
  git(main, 'init', '-q', '-b', 'main')
  writeFileSync(join(main, 'a.txt'), 'a')
  writeFileSync(join(main, '.gitignore'), '.wts\n')
  git(main, 'add', '.')
  git(main, 'commit', '-q', '-m', 'init')
  for (const branch of ['story/live', 'story/free']) git(main, 'branch', branch)
  const wts = join(main, '.wts')
  mkdirSync(wts)
  const live = join(wts, 'wt-live')
  git(main, 'worktree', 'add', '-q', live, 'story/live')
  return { wts, live }
}

function rig() {
  const r = repo()
  const sent: string[] = []
  const client = {
    launchThread: async () => ({ threadId: 'x' }),
    deleteThread: async () => ({ sequence: 1 }),
    settleThread: async () => ({ sequence: 1 }),
    dispatchMessage: async (i: { threadId: string }) => { sent.push(i.threadId); return { sequence: 1 } },
    interruptRun: async () => ({ sequence: 1 }),
  } as unknown as T3CommandClient
  const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, git: nodeGitRunner() })
  const missing = (name: string) => join(r.wts, name)
  const known = new Map([
    ['t-nobranch', thread('t-nobranch', { missingWorktree: { path: missing('wt-nobranch'), checkedOutAt: null } })],
    ['t-nowbranch', thread('t-nowbranch', { branch: 'story/gone', worktreePath: missing('wt-gone'), missingWorktree: { path: missing('wt-gone'), checkedOutAt: null } })],
    // The thread's facts say the branch is held by the live worktree.
    ['t-elsewhere', thread('t-elsewhere', { branch: 'story/live', worktreePath: missing('wt-z'), missingWorktree: { path: missing('wt-z'), checkedOutAt: r.live } })],
    // The thread's facts say the branch is free, though git holds it in the live worktree at press time.
    ['t-stale', thread('t-stale', { branch: 'story/live', worktreePath: missing('wt-y'), missingWorktree: { path: missing('wt-y'), checkedOutAt: null } })],
  ])
  const run = (command: Record<string, unknown>) => commands.run({ v: 1, requestId: 'req-1', ...command } as never, known)
  return { ...r, sent, run, missing }
}

const messageOf = async (promise: Promise<unknown>): Promise<string> => {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(CommandError)
  expect((error as CommandError).code).toBe('conflict')
  return (error as CommandError).message
}

describe('a worktree conflict names what is missing', () => {
  it('names the deleted branch and the folder on a Reply, and sends nothing when no branch is left', async () => {
    const r = rig()
    const message = await messageOf(r.run({ kind: 'message', threadId: 't-nowbranch', text: 'continue where you left off' }))
    expect(message).toContain('story/gone')
    expect(message).toContain(r.missing('wt-gone'))
    expect(r.sent).toEqual([])
  })

  it('names the missing folder on a Reply when the thread carries no branch at all', async () => {
    const r = rig()
    expect(await messageOf(r.run({ kind: 'message', threadId: 't-nobranch', text: 'continue where you left off' }))).toContain(r.missing('wt-nobranch'))
    expect(r.sent).toEqual([])
  })

  it('names the branch on a Restore when the branch no longer exists', async () => {
    const r = rig()
    expect(await messageOf(r.run({ kind: 'restore', threadId: 't-nowbranch' }))).toContain('story/gone')
  })

  it('names the folder that holds the branch on a Restore when the thread facts say it is checked out elsewhere', async () => {
    const r = rig()
    expect(await messageOf(r.run({ kind: 'restore', threadId: 't-elsewhere' }))).toContain(r.live)
  })

  it('names the folder that holds the branch on a Restore when git says so at press time, though the facts said free', async () => {
    const r = rig()
    expect(await messageOf(r.run({ kind: 'restore', threadId: 't-stale' }))).toContain(r.live)
  })
})
