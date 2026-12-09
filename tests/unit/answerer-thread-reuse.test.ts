// docketship#2273: the Answer launcher reuses the thread whose worktree still exists and starts a fresh worktree and thread when it is gone. The launcher is called directly with the target the row builds.
import { mkdirSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createAnswerer } from '../../src/launch/runners.js'
import { threadIdFor } from '../../src/launch/ids.js'
import { worktreeDir, type GitRunner } from '../../src/launch/worktree.js'
import { issueFacts, rowFeed, targetFor } from '../helpers/row-feed.js'
import { testConfig } from '../helpers/config.js'
import { fakeT3 } from '../helpers/fakes/t3.js'
import { tmpDir } from '../helpers/tmp.js'

const REPO = 'o/r'
const KEY = `story:${REPO}#12`
const DEFAULT_SETTINGS = {
  modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' },
  runtimeMode: 'full-access' as const,
  interactionMode: 'default' as const,
}

function wired(threadWorktreeExists: boolean) {
  const root = tmpDir('picker-root-')
  const feed = rowFeed({ issues: [issueFacts(REPO, 12, { title: 'Answer me', questions: ['is X done?'] })], projects: [{ dir: root, repo: REPO }] })
  const target = targetFor(feed, KEY)
  const worktree = worktreeDir(root, target)
  if (threadWorktreeExists) mkdirSync(worktree, { recursive: true })
  const dispatched: string[] = []
  const created: { id: string; projectId: string; worktreePath: string }[] = []
  const { t3 } = fakeT3({
    // Issue #59: like T3 itself, the shell lists every thread launchThread created.
    shell: async () => ({
      projects: [{ id: 'proj-1', workspaceRoot: root }],
      threads: [{ id: 'thread-dead', projectId: 'proj-1', worktreePath: worktree }, ...created],
    }),
    launchThread: async (input) => {
      dispatched.push('launchThread')
      created.push({ id: input.threadId, projectId: input.projectId, worktreePath: input.worktreePath ?? '' })
      return { threadId: input.threadId }
    },
    deleteThread: async () => {
      dispatched.push('deleteThread')
      return { sequence: dispatched.length }
    },
    settleThread: async () => {
      dispatched.push('settleThread')
      return { sequence: dispatched.length }
    },
  })
  const gitCalls: string[][] = []
  const git: GitRunner = {
    runSync() { throw new Error('this fake scripts run() only') },
    async run(args) {
      gitCalls.push(args)
      if (args[0] === 'show-ref' || args[0] === 'symbolic-ref') throw new Error(`git ${args[0]} failed`)
      return { stdout: args[0] === 'rev-parse' ? 'main\n' : '', stderr: '' }
    },
  }
  let n = 0
  const answer = createAnswerer({ t3, config: testConfig({ default: DEFAULT_SETTINGS }) as never, git, newId: () => `new-${++n}`, now: () => '2026-09-30T12:00:00.000Z' }, 'answer')
  return { answer, target, dispatched, gitCalls, worktree, created }
}

describe('createAnswerer thread reuse (PICKER-43)', () => {
  it('creates a fresh worktree and a new thread when the matching thread worktree is gone', async () => {
    const { answer, target, dispatched, gitCalls, worktree, created } = wired(false)
    const result = await answer(target, {})
    const threadId = threadIdFor(KEY, 'new-1')
    expect(result).toEqual({ threadId })
    expect(created.map((t) => t.id)).toEqual([threadId])
    expect(dispatched).toEqual(['launchThread'])
    expect(gitCalls.some((a) => a[0] === 'worktree' && a[1] === 'add' && a.includes(worktree))).toBe(true)
  })

  it('returns the matching thread, marked existing, when its worktree still exists', async () => {
    const { answer, target, dispatched, gitCalls } = wired(true)
    const result = await answer(target, {})
    expect(result).toEqual({ threadId: 'thread-dead', existing: true })
    expect(dispatched).toEqual([])
    // BRIEF-8 (#110): the only git call stamps the docketship-thread marker.
    expect(gitCalls).toEqual([['rev-parse', '--absolute-git-dir']])
  })

  it('returns the thread that already owns the option worktree without launching another', async () => {
    const root = tmpDir('picker-root-')
    const feed = rowFeed({ issues: [issueFacts(REPO, 12, { title: 'Login retry', questions: ['is X done?'] })], projects: [{ dir: root, repo: REPO }] })
    const worktreePath = worktreeDir(root, targetFor(feed, KEY))
    mkdirSync(worktreePath, { recursive: true })
    const launchThread = vi.fn(async () => ({ threadId: 'unused' }))
    const answer = createAnswerer({
      t3: fakeT3({ shell: async () => ({ projects: [{ id: 'proj-1', workspaceRoot: root }], threads: [{ id: 'thread-existing', projectId: 'proj-1', worktreePath }] }), launchThread }).t3,
      config: testConfig({ t3Url: 'http://127.0.0.1:3773', port: 8974, default: DEFAULT_SETTINGS, workGraph: false }),
      git: { runSync() { throw new Error('this fake scripts run() only') }, run: async () => ({ stdout: '', stderr: '' }) },
      newId: () => 'new-id',
      now: () => '2026-09-24T12:00:00.000Z',
    }, 'answer')
    expect(await answer(targetFor(feed, KEY), {})).toEqual({ threadId: 'thread-existing', existing: true })
    expect(launchThread).not.toHaveBeenCalled()
  })
})
