import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { cleanupFinishedWorktrees, runWorktreeCleanup, type PrInfo, type WorktreeCleanupIo } from '../../src/cli/commands/worktree-cleanup-cli.js'
import { nodeGitRunner } from '../../src/launch/worktree.js'
import { realTmpDir } from '../helpers/tmp.js'
import { git } from '../helpers/git-fixture.ts'

// docketship#1234: a worktree that is not finished is removed too when it has sat idle more than 7 days and every guard passes.
const DAY_MS = 24 * 60 * 60 * 1000

function commit(dir: string, message: string): void {
  writeFileSync(join(dir, `${message.replace(/\s+/g, '-')}.txt`), message)
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', message)
}

let tmp: string
let root: string

beforeEach(() => {
  tmp = realTmpDir('worktree-cleanup-idle-')
  root = join(tmp, 'project')
  mkdirSync(root)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.email', 'test@example.com')
  git(root, 'config', 'user.name', 'Test')
  commit(root, 'seed')
})

/** A pushed worktree with one commit; `branch` has no PR and no closed issue unless a test says so. */
function addWorktree(name: string, branch: string, pushed = true): { dir: string; head: string } {
  const dir = join(root, '.worktrees', name)
  git(root, 'worktree', 'add', '-q', '-b', branch, dir, 'main')
  commit(dir, `work on ${name}`)
  const head = git(dir, 'rev-parse', 'HEAD')
  if (pushed) git(root, 'update-ref', `refs/remotes/origin/${branch}`, head)
  return { dir, head }
}

/** The clock reads `days` after the worktree's real commit and reflog times, which are the moment the test made them. */
const idleFor = (days: number): (() => number) => () => Date.now() + days * DAY_MS

function options(extra: { prs?: PrInfo[]; live?: string[]; apply?: boolean; days: number; idleDays?: number }) {
  return {
    repoDir: root,
    repo: 'o/r',
    apply: extra.apply ?? true,
    git: nodeGitRunner(),
    listPrs: async (): Promise<PrInfo[]> => extra.prs ?? [],
    closedIssues: async () => new Set<number>(),
    liveWorktrees: () => extra.live ?? [],
    now: idleFor(extra.days),
    ...(extra.idleDays === undefined ? {} : { idleDays: extra.idleDays }),
  }
}

describe('cleanupFinishedWorktrees idle removal', () => {
  it('removes an unfinished, clean, pushed worktree idle 8 days and says why', async () => {
    const wt = addWorktree('e1-1-idle', 'story/E1-1-idle')
    const result = await cleanupFinishedWorktrees(options({ days: 8 }))

    expect(result.outcomes).toEqual([{ dir: wt.dir, branch: 'story/E1-1-idle', why: 'idle 8 days', outcome: 'removed' }])
    expect(existsSync(wt.dir)).toBe(false)
  })

  it('keeps the same worktree idle 6 days as not finished', async () => {
    const wt = addWorktree('e1-2-recent', 'story/E1-2-recent')
    const result = await cleanupFinishedWorktrees(options({ days: 6 }))

    expect(result.outcomes).toEqual([{ dir: wt.dir, branch: 'story/E1-2-recent', why: 'story not finished', outcome: 'kept' }])
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('keeps an idle worktree with uncommitted changes, unpushed commits, a lock, or a live thread, with the existing reason', async () => {
    const dirty = addWorktree('e1-3-dirty', 'story/E1-3-dirty')
    writeFileSync(join(dirty.dir, 'scratch.txt'), 'unsaved')
    addWorktree('e1-4-unpushed', 'story/E1-4-unpushed', false)
    const locked = addWorktree('e1-5-locked', 'story/E1-5-locked')
    git(root, 'worktree', 'lock', '--reason', 'busy', locked.dir)
    const live = addWorktree('e1-6-live', 'story/E1-6-live')
    const result = await cleanupFinishedWorktrees(options({ days: 8, live: [live.dir] }))

    const why = Object.fromEntries(result.outcomes.map((o) => [o.branch, o.why]))
    expect(why).toEqual({
      'story/E1-3-dirty': 'uncommitted changes',
      'story/E1-4-unpushed': 'unpushed commits',
      'story/E1-5-locked': 'locked: busy',
      'story/E1-6-live': 'live thread',
    })
    expect(result.removed).toBe(0)
  })

  it('removes an idle worktree whose PR is open', async () => {
    const wt = addWorktree('e1-7-open', 'story/E1-7-open')
    const result = await cleanupFinishedWorktrees(options({ days: 8, prs: [{ headRefName: 'story/E1-7-open', state: 'OPEN', headRefOid: wt.head }] }))

    expect(result.outcomes[0]).toMatchObject({ why: 'idle 8 days', outcome: 'removed' })
    expect(existsSync(wt.dir)).toBe(false)
  })

  it('a dry run lists the idle removal and removes nothing', async () => {
    const wt = addWorktree('e1-8-dry', 'story/E1-8-dry')
    const result = await cleanupFinishedWorktrees(options({ days: 8, apply: false }))

    expect(result.outcomes).toEqual([{ dir: wt.dir, branch: 'story/E1-8-dry', why: 'idle 8 days', outcome: 'would-remove' }])
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('honours idleDays: 10 days idle is kept at a 14 day threshold', async () => {
    addWorktree('e1-9-threshold', 'story/E1-9-threshold')
    const result = await cleanupFinishedWorktrees(options({ days: 10, idleDays: 14 }))

    expect(result.outcomes[0]).toMatchObject({ why: 'story not finished', outcome: 'kept' })
  })
})

describe('docketship worktree-cleanup --idle-days', () => {
  async function run(args: string[], now: () => number): Promise<{ code: number; out: string; err: string }> {
    let out = ''
    let err = ''
    const io: WorktreeCleanupIo = {
      out: (text) => (out += text),
      err: (text) => (err += text),
      listPrs: async () => [],
      closedIssues: async () => new Set(),
      openIssues: async () => new Set(),
      liveWorktrees: () => [],
      now,
    }
    const code = await runWorktreeCleanup([root, 'o/r', ...args], io)
    return { code, out, err }
  }

  it('lists an idle 8 day worktree under the default 7 day threshold', async () => {
    const wt = addWorktree('e1-10-cli', 'story/E1-10-cli')
    const result = await run([], idleFor(8))

    expect(result.out).toContain(`remove ${wt.dir} (story/E1-10-cli: idle 8 days)`)
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('--idle-days 14 keeps it, and a non-numeric value is a usage error', async () => {
    const wt = addWorktree('e1-11-cli', 'story/E1-11-cli')
    const kept = await run(['--idle-days', '14'], idleFor(8))
    expect(kept.out).toContain(`keep ${wt.dir} (story/E1-11-cli: story not finished)`)

    const bad = await run(['--idle-days', 'soon'], idleFor(8))
    expect(bad.code).toBe(2)
  })
})

// docketship#361: real git, so `git worktree remove` is seen to keep `refs/heads/*` and a detached checkout is a real detached HEAD.
describe('cleanupFinishedWorktrees detached HEAD and numeric-epic branches (#361)', () => {
  it('removes a clean detached worktree at a pushed commit idle 8 days, and keeps a dirty one', async () => {
    const clean = join(root, '.worktrees', 'review-clean')
    const dirty = join(root, '.worktrees', 'review-dirty')
    const head = git(root, 'rev-parse', 'HEAD')
    git(root, 'update-ref', 'refs/remotes/origin/main', head)
    git(root, 'worktree', 'add', '-q', '--detach', clean, head)
    git(root, 'worktree', 'add', '-q', '--detach', dirty, head)
    writeFileSync(join(dirty, 'scratch.txt'), 'unsaved')
    const result = await cleanupFinishedWorktrees(options({ days: 8 }))

    const why = Object.fromEntries(result.outcomes.map((o) => [o.dir, `${o.outcome}: ${o.why}`]))
    expect(why).toEqual({ [clean]: 'removed: idle 8 days', [dirty]: 'kept: uncommitted changes' })
    expect(existsSync(clean)).toBe(false)
    expect(existsSync(dirty)).toBe(true)
  })

  it('removes a worktree on story/288-2066-foo with unpushed commits once issue 2066 is closed and idle 8 days, and keeps the branch ref', async () => {
    const wt = addWorktree('288-2066-foo', 'story/288-2066-foo', false)
    const result = await cleanupFinishedWorktrees({ ...options({ days: 8 }), closedIssues: async () => new Set([2066]) })

    expect(result.outcomes).toEqual([
      { dir: wt.dir, branch: 'story/288-2066-foo', why: 'issue #2066 closed; unpushed commits stay on branch story/288-2066-foo', outcome: 'removed' },
    ])
    expect(existsSync(wt.dir)).toBe(false)
    expect(git(root, 'rev-parse', 'refs/heads/story/288-2066-foo')).toBe(wt.head)
  })
})
