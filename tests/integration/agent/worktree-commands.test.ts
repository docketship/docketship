// docketship#2232: the agent's `restore` and `retire` commands and the worktree recovery before `message`, against a real git repository in a temp dir.
// The agent writes nothing to picker.db: `retire` settles the thread and names the orphan launches; the hub's shared store takes the dismissals.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
  runs: [{ runId: 'r1', ordinal: 1, status: 'completed', requestedAt: T1, error: null }], messages: [], openUserInput: null, subagents: [], scheduledTasks: [], modelSelection: null, ...extra,
}) as AgentLinkThread

/** A repo with branches story/gone (its worktree folder deleted by hand) and story/live (worktree intact), and branch story/free with no worktree. */
function repo() {
  const root = realTmpDir('worktree-commands-')
  const main = join(root, 'main')
  mkdirSync(main)
  git(main, 'init', '-q', '-b', 'main')
  writeFileSync(join(main, 'a.txt'), 'a')
  writeFileSync(join(main, '.gitignore'), '.wts\n')
  git(main, 'add', '.')
  git(main, 'commit', '-q', '-m', 'init')
  for (const branch of ['story/gone', 'story/live', 'story/free']) git(main, 'branch', branch)
  // Worktrees sit inside the main checkout's directory so git finds the repository from the nearest existing parent of a deleted folder.
  const wts = join(main, '.wts')
  mkdirSync(wts)
  const gone = join(wts, 'wt-gone')
  const live = join(wts, 'wt-live')
  git(main, 'worktree', 'add', '-q', gone, 'story/gone')
  git(main, 'worktree', 'add', '-q', live, 'story/live')
  rmSync(gone, { recursive: true, force: true })
  return { root, main, wts, gone, live }
}

function rig() {
  const r = repo()
  const calls: string[] = []
  const client = {
    launchThread: async () => ({ threadId: 'x' }),
    deleteThread: async () => ({ sequence: 1 }),
    settleThread: async (i: { threadId: string }) => { calls.push(`settle:${i.threadId}`); return { sequence: 1 } },
    dispatchMessage: async (i: { threadId: string }) => { calls.push(`message:${i.threadId}:${existsSync(r.gone) ? 'folder' : 'no-folder'}`); return { sequence: 1 } },
    interruptRun: async () => ({ sequence: 1 }),
  } as unknown as T3CommandClient
  const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, git: nodeGitRunner() })
  const known = new Map([
    ['t-gone', thread('t-gone', { branch: 'story/gone', worktreePath: r.gone, missingWorktree: { path: r.gone, checkedOutAt: null } })],
    ['t-intact', thread('t-intact', { branch: 'story/live', worktreePath: r.live })],
    ['t-nobranch', thread('t-nobranch', { missingWorktree: { path: join(r.wts, 'wt-x'), checkedOutAt: null } })],
    ['t-nowbranch', thread('t-nowbranch', { branch: 'story/deleted', worktreePath: join(r.wts, 'wt-y'), missingWorktree: { path: join(r.wts, 'wt-y'), checkedOutAt: null } })],
    ['t-elsewhere', thread('t-elsewhere', { branch: 'story/live', worktreePath: join(r.wts, 'wt-z'), missingWorktree: { path: join(r.wts, 'wt-z'), checkedOutAt: r.live } })],
  ])
  const run = (command: Record<string, unknown>, machine?: string) => commands.run({ v: 1, requestId: 'req-1', ...command } as never, known, machine)
  return { ...r, calls, known, run }
}

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => promise.then(() => undefined, (e: unknown) => (e instanceof CommandError ? e.code : 'other'))

describe('restore command', () => {
  it('recreates the missing worktree folder from the thread branch', async () => {
    const r = rig()
    expect(existsSync(r.gone)).toBe(false)
    await expect(r.run({ kind: 'restore', threadId: 't-gone' })).resolves.toEqual({})
    expect(existsSync(join(r.gone, 'a.txt'))).toBe(true)
    expect(git(r.gone, 'branch', '--show-current')).toBe('story/gone')
  })

  it('fails conflict for a thread whose worktree is intact', async () => {
    const r = rig()
    expect(await codeOf(r.run({ kind: 'restore', threadId: 't-intact' }))).toBe('conflict')
  })

  it('fails not-found for a thread this agent does not hold', async () => {
    expect(await codeOf(rig().run({ kind: 'restore', threadId: 'nope' }))).toBe('not-found')
  })

  it('fails conflict when the thread names no branch, when the branch is gone, and when another worktree holds it', async () => {
    const r = rig()
    for (const id of ['t-nobranch', 't-nowbranch', 't-elsewhere']) expect(await codeOf(r.run({ kind: 'restore', threadId: id })), id).toBe('conflict')
  })
})

describe('retire command', () => {
  it('settles the thread and names the candidate launches that no thread or worktree holds', async () => {
    const r = rig()
    const result = await r.run({
      kind: 'retire', threadId: 't-gone',
      candidates: [
        { threadId: 't-gone', branch: 'story/gone' }, // the retired thread itself: the hub dismisses it without asking
        { threadId: 'orphan-free', branch: 'story/free' }, // not live, no worktree on its branch
        { threadId: 'orphan-nobranch', branch: null }, // not live, no branch
        { threadId: 'with-worktree', branch: 'story/live' }, // a worktree holds the branch
        { threadId: 't-intact', branch: 'story/live' }, // a live thread
      ],
    })
    expect(r.calls).toEqual(['settle:t-gone'])
    expect(result).toEqual({ dismiss: ['orphan-free', 'orphan-nobranch'] })
  })

  it('names no orphan when git cannot answer', async () => {
    const r = rig()
    r.known.set('t-lost', thread('t-lost', { branch: 'x', missingWorktree: { path: '/nonexistent-root-zzz/wt', checkedOutAt: null } }))
    const result = await r.run({ kind: 'retire', threadId: 't-lost', candidates: [{ threadId: 'orphan-free', branch: null }] })
    expect(result).toEqual({ dismiss: [] })
  })

  it('fails conflict for a thread with no missing worktree, and settles nothing', async () => {
    const r = rig()
    expect(await codeOf(r.run({ kind: 'retire', threadId: 't-intact', candidates: [] }))).toBe('conflict')
    expect(r.calls).toEqual([])
  })
})

describe('retire command never names another machine\'s launch (#2249)', () => {
  it('skips a candidate tagged for another machine, and names an untagged or own-machine orphan', async () => {
    const r = rig()
    const result = await r.run({ kind: 'retire', threadId: 't-gone', candidates: [
      { threadId: 'orphan-b', branch: null, machineId: 'B' },
      { threadId: 'orphan-a', branch: null, machineId: 'A' },
      { threadId: 'orphan-untagged', branch: null },
    ] }, 'A')
    expect(result).toEqual({ dismiss: ['orphan-a', 'orphan-untagged'] })
  })
})

describe('message command recovers a missing worktree first', () => {
  it('recreates the folder, then sends', async () => {
    const r = rig()
    await r.run({ kind: 'message', threadId: 't-gone', text: 'go on' })
    expect(r.calls).toEqual(['message:t-gone:folder'])
  })

  it('sends at once when the worktree is intact', async () => {
    const r = rig()
    await r.run({ kind: 'message', threadId: 't-intact', text: 'go on' })
    expect(r.calls).toEqual(['message:t-intact:no-folder'])
  })

  it('fails conflict without sending when the branch is gone or held elsewhere', async () => {
    const r = rig()
    for (const id of ['t-nobranch', 't-nowbranch', 't-elsewhere']) expect(await codeOf(r.run({ kind: 'message', threadId: id, text: 'x' })), id).toBe('conflict')
    expect(r.calls).toEqual([])
  })
})

describe('worktree outside the repository (T3 layout)', () => {
  function outside() {
    const repo = join(realTmpDir('wc-repo-'), 'app')
    const parent = join(realTmpDir('wc-wts-'), 'app')
    mkdirSync(repo)
    mkdirSync(parent)
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a.txt'), 'a')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    git(repo, 'branch', 'story/gone')
    const gone = join(parent, 't3-gone')
    git(repo, 'worktree', 'add', '-q', gone, 'story/gone')
    rmSync(gone, { recursive: true, force: true })
    const calls: string[] = []
    const client = { settleThread: async (i: { threadId: string }) => { calls.push(`settle:${i.threadId}`); return { sequence: 1 } }, dispatchMessage: async (i: { threadId: string }) => { calls.push(`message:${i.threadId}`); return { sequence: 1 } } } as unknown as T3CommandClient
    const commands = createT3Commands({ client, newId: () => 'gen', openThread: async () => {}, environmentId: () => null, git: nodeGitRunner() })
    const known = new Map([['t', thread('t', { branch: 'story/gone', worktreePath: gone, missingWorktree: { path: gone, checkedOutAt: null, repoDir: repo } })]])
    return { gone, calls, run: (command: Record<string, unknown>) => commands.run({ v: 1, requestId: 'req-1', ...command } as never, known) }
  }

  it('restore recreates the worktree from the repo checkout', async () => {
    const o = outside()
    await o.run({ kind: 'restore', threadId: 't' })
    expect(existsSync(join(o.gone, 'a.txt'))).toBe(true)
  })

  it('message recovers the worktree before it sends', async () => {
    const o = outside()
    await o.run({ kind: 'message', threadId: 't', text: 'go on' })
    expect(existsSync(join(o.gone, 'a.txt'))).toBe(true)
    expect(o.calls).toEqual(['message:t'])
  })

  it('retire names an orphan launch by listing worktrees in the repo checkout', async () => {
    const o = outside()
    const result = await o.run({ kind: 'retire', threadId: 't', candidates: [{ threadId: 'orphan', branch: 'story/none' }, { threadId: 'held', branch: 'story/gone' }] })
    expect(result).toEqual({ dismiss: ['orphan'] }) // git still registers story/gone's deleted folder, so its launch is not an orphan
  })
})
