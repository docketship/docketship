import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { cleanupFinishedWorktrees, runWorktreeCleanup, type PrInfo, type WorktreeCleanupIo } from '../../src/cli/commands/worktree-cleanup-cli.js'
import { nodeGitRunner } from '../../src/launch/worktree.js'
import { realTmpDir } from '../helpers/tmp.js'
import { copyFixture, fixtureTemplate, git } from '../helpers/git-fixture.ts'


function commit(dir: string, message: string): void {
  writeFileSync(join(dir, `${message.replace(/\s+/g, '-')}.txt`), message)
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', message)
}

// #1707: the seeded project is built once per machine and copied per test, so `beforeEach` spawns no git.
const projectTemplate = fixtureTemplate('worktree-cleanup-cli-project', (dir, g) => {
  const project = join(dir, 'project')
  mkdirSync(project)
  g(['init', '-q', '-b', 'main'], project)
  g(['config', 'user.email', 'test@example.com'], project)
  g(['config', 'user.name', 'Test'], project)
  writeFileSync(join(project, 'seed.txt'), 'seed')
  g(['add', '.'], project)
  g(['commit', '-q', '-m', 'seed'], project)
})

let tmp: string
let root: string

beforeEach(() => {
  tmp = realTmpDir('worktree-cleanup-cli-')
  copyFixture(projectTemplate, tmp)
  root = join(tmp, 'project')
})

/** A worktree under `<root>/.worktrees/<name>` on `branch`, with one commit of its own. */
function addWorktree(name: string, branch: string): { dir: string; head: string } {
  const dir = join(root, '.worktrees', name)
  git(root, 'worktree', 'add', '-q', '-b', branch, dir, 'main')
  commit(dir, `work on ${name}`)
  return { dir, head: git(dir, 'rev-parse', 'HEAD') }
}

/** Marks the branch pushed the way a `git push` does: a remote-tracking ref at its tip. */
function markPushed(branch: string, head: string): void {
  git(root, 'update-ref', `refs/remotes/origin/${branch}`, head)
}

interface Run {
  code: number
  out: string
  err: string
}

async function run(
  args: string[],
  deps: { prs?: PrInfo[]; closedIssues?: number[]; openIssues?: number[] | Error; live?: string[] } = {},
): Promise<Run> {
  let out = ''
  let err = ''
  const io: WorktreeCleanupIo = {
    out: (text) => (out += text),
    err: (text) => (err += text),
    listPrs: async () => deps.prs ?? [],
    closedIssues: async () => new Set(deps.closedIssues ?? []),
    openIssues: async () => {
      if (deps.openIssues instanceof Error) throw deps.openIssues
      return new Set(deps.openIssues ?? [])
    },
    liveWorktrees: () => deps.live ?? [],
  }
  const code = await runWorktreeCleanup([root, 'o/r', ...args], io)
  return { code, out, err }
}

const worktreeDirs = (): string[] =>
  git(root, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))

describe('docketship worktree-cleanup', () => {
  it('a dry run lists a clean worktree whose PR merged, prints a count, and removes nothing', async () => {
    const wt = addWorktree('e1-10-merged', 'story/E1-10-merged')
    const result = await run([], { prs: [{ headRefName: 'story/E1-10-merged', state: 'MERGED', headRefOid: wt.head }] })

    expect(result.code).toBe(0)
    expect(result.out).toContain(`remove ${wt.dir} (story/E1-10-merged: PR merged)`)
    expect(result.out).toContain('would remove 1, keep 0')
    expect(existsSync(wt.dir)).toBe(true)
  })

  // docketship#1115: the bridge calls this engine on its timer; a dry run must leave every directory where it is.
  it('cleanupFinishedWorktrees lists a merged worktree with apply false and removes it with apply true', async () => {
    const wt = addWorktree('e1-40-sweep', 'story/E1-40-sweep')
    const options = {
      repoDir: root,
      repo: 'o/r',
      git: nodeGitRunner(),
      listPrs: async (): Promise<PrInfo[]> => [{ headRefName: 'story/E1-40-sweep', state: 'MERGED', headRefOid: wt.head }],
      closedIssues: async () => new Set<number>(),
      liveWorktrees: () => [],
    }

    const dry = await cleanupFinishedWorktrees({ ...options, apply: false })
    expect(dry.wouldRemove).toBe(1)
    expect(dry.outcomes).toEqual([{ dir: wt.dir, branch: 'story/E1-40-sweep', why: 'PR merged', outcome: 'would-remove' }])
    expect(existsSync(wt.dir)).toBe(true)

    const applied = await cleanupFinishedWorktrees({ ...options, apply: true })
    expect(applied.removed).toBe(1)
    expect(applied.outcomes[0]?.outcome).toBe('removed')
    expect(existsSync(wt.dir)).toBe(false)
  })

  it('--apply removes a clean worktree whose PR closed unmerged and leaves its local branch', async () => {
    const wt = addWorktree('e1-11-closed', 'story/E1-11-closed')
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-11-closed', state: 'CLOSED', headRefOid: wt.head }] })

    expect(result.code).toBe(0)
    expect(result.out).toContain(`removed ${wt.dir}`)
    expect(result.out).toContain('removed 1, kept 0')
    expect(existsSync(wt.dir)).toBe(false)
    expect(git(root, 'branch', '--list', 'story/E1-11-closed')).not.toBe('')
  })

  it('--apply removes a clean pushed worktree whose story issue is closed, with no PR', async () => {
    const wt = addWorktree('e1-12-issue', 'story/E1-12-issue')
    markPushed('story/E1-12-issue', wt.head)
    const result = await run(['--apply'], { closedIssues: [12] })

    expect(result.out).toContain('(story/E1-12-issue: issue #12 closed)')
    expect(existsSync(wt.dir)).toBe(false)
  })

  it('reads the story issue from an answer/ or unblock/ branch and a story/KEY-N branch, and not from the legacy ladder id unblock/7-22-ladder', async () => {
    const answer = addWorktree('e1-20-answer', 'answer/E1-20-answer')
    const unblock = addWorktree('21-unblock', 'unblock/21-unblock')
    const ladder = addWorktree('7-22-ladder', 'unblock/7-22-ladder')
    const keyed = addWorktree('picker-23-keyed', 'story/PICKER-23-keyed')
    for (const [branch, wt] of [['answer/E1-20-answer', answer], ['unblock/21-unblock', unblock], ['unblock/7-22-ladder', ladder], ['story/PICKER-23-keyed', keyed]] as const) {
      markPushed(branch, wt.head)
    }
    const result = await run(['--apply'], { closedIssues: [7, 20, 21, 22, 23] })

    expect(result.out).toContain('(answer/E1-20-answer: issue #20 closed)')
    expect(result.out).toContain('(unblock/21-unblock: issue #21 closed)')
    expect(existsSync(ladder.dir)).toBe(true)
    expect(result.out).toContain('(story/PICKER-23-keyed: issue #23 closed)')
    expect(existsSync(keyed.dir)).toBe(false)
    expect(result.out).toContain('removed 3, kept 1')
  })

  it('keeps and names a worktree with uncommitted changes', async () => {
    const wt = addWorktree('e1-13-dirty', 'story/E1-13-dirty')
    writeFileSync(join(wt.dir, 'scratch.txt'), 'unsaved')
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-13-dirty', state: 'MERGED', headRefOid: wt.head }] })

    expect(result.out).toContain(`keep ${wt.dir} (story/E1-13-dirty: uncommitted changes)`)
    expect(result.out).toContain('removed 0, kept 1')
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('keeps and names a worktree whose closed PR never got the commits that reached neither a remote nor the PR head', async () => {
    const wt = addWorktree('e1-14-unpushed', 'story/E1-14-unpushed')
    const prHead = git(root, 'rev-parse', 'main')
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-14-unpushed', state: 'CLOSED', headRefOid: prHead }] })

    expect(result.out).toContain(`keep ${wt.dir} (story/E1-14-unpushed: unpushed commits)`)
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('#5329: removes a merged story worktree whose HEAD the PR head does not contain, and the local branch keeps those commits', async () => {
    const wt = addWorktree('e1-16-rebased', 'story/E1-16-rebased')
    const prHead = git(root, 'rev-parse', 'main')
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-16-rebased', state: 'MERGED', headRefOid: prHead }] })

    expect(result.out).toContain(`removed ${wt.dir} (story/E1-16-rebased: PR merged; unpushed commits stay on branch story/E1-16-rebased)`)
    expect(existsSync(wt.dir)).toBe(false)
    expect(git(root, 'rev-parse', 'refs/heads/story/E1-16-rebased')).toBe(wt.head)
  })

  it('keeps and names a worktree a live thread is bound to', async () => {
    const wt = addWorktree('e1-15-live', 'story/E1-15-live')
    const result = await run(['--apply'], {
      prs: [{ headRefName: 'story/E1-15-live', state: 'MERGED', headRefOid: wt.head }],
      live: [wt.dir],
    })

    expect(result.out).toContain(`keep ${wt.dir} (story/E1-15-live: live thread)`)
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('keeps a worktree whose PR is open and whose issue is open', async () => {
    const wt = addWorktree('e1-16-open', 'story/E1-16-open')
    markPushed('story/E1-16-open', wt.head)
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-16-open', state: 'OPEN', headRefOid: wt.head }] })

    expect(result.out).toContain(`keep ${wt.dir} (story/E1-16-open: story not finished)`)
    expect(existsSync(wt.dir)).toBe(true)
  })

  // 2026-10-30, story #1146: PR #1195 merged with `Refs #1146`, the story stayed open, and the sweep removed the worktree a later thread resumed in.
  it('keeps a clean worktree whose PR merged while its story issue is still open', async () => {
    const wt = addWorktree('e1-18-refs', 'story/E1-18-refs')
    markPushed('story/E1-18-refs', wt.head)
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-18-refs', state: 'MERGED', headRefOid: wt.head }], openIssues: [18] })

    expect(result.out).toContain(`keep ${wt.dir} (story/E1-18-refs: issue #18 still open)`)
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('keeps a clean worktree whose PR closed unmerged while its story issue is still open', async () => {
    const wt = addWorktree('e1-19-closed-open', 'story/E1-19-closed-open')
    markPushed('story/E1-19-closed-open', wt.head)
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-19-closed-open', state: 'CLOSED', headRefOid: wt.head }], openIssues: [19] })

    expect(result.out).toContain(`keep ${wt.dir} (story/E1-19-closed-open: issue #19 still open)`)
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('removes nothing and exits 1 when the open issues cannot be read', async () => {
    const wt = addWorktree('e1-20-unread', 'story/E1-20-unread')
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-20-unread', state: 'MERGED', headRefOid: wt.head }], openIssues: new Error('gh: rate limited') })

    expect(result.code).toBe(1)
    expect(result.err).toContain('gh: rate limited')
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('never touches .worktrees/picker-live, the main checkout, or a worktree outside .worktrees/', async () => {
    const live = addWorktree('picker-live', 'story/E1-17-picker-live')
    const outside = join(tmp, 'elsewhere')
    git(root, 'worktree', 'add', '-q', '-b', 'story/E1-18-outside', outside, 'main')
    const result = await run(['--apply'], {
      prs: [
        { headRefName: 'story/E1-17-picker-live', state: 'MERGED', headRefOid: live.head },
        { headRefName: 'story/E1-18-outside', state: 'MERGED', headRefOid: git(root, 'rev-parse', 'main') },
      ],
    })

    expect(result.out).toContain('removed 0, kept 0')
    expect(worktreeDirs()).toEqual(expect.arrayContaining([root, live.dir, outside]))
  })

  describe('--root <dir>', () => {
    /** A worktree under a second root (`<tmp>/threads/<name>`), the way T3 places thread worktrees outside the repo. */
    function addThreadWorktree(name: string, branch: string): { dir: string; head: string } {
      const dir = join(tmp, 'threads', name)
      git(root, 'worktree', 'add', '-q', '-b', branch, dir, 'main')
      commit(dir, `work on ${name}`)
      return { dir, head: git(dir, 'rev-parse', 'HEAD') }
    }
    const threadsRoot = (): string => join(tmp, 'threads')

    it('removes a finished clean worktree under the second root and counts it with the .worktrees/ ones', async () => {
      const inside = addWorktree('e1-30-inside', 'story/E1-30-inside')
      const thread = addThreadWorktree('t3-aaaa1111', 'fix/thread-merged')
      const result = await run(['--root', threadsRoot(), '--apply'], {
        prs: [
          { headRefName: 'story/E1-30-inside', state: 'MERGED', headRefOid: inside.head },
          { headRefName: 'fix/thread-merged', state: 'MERGED', headRefOid: thread.head },
        ],
      })

      expect(result.code).toBe(0)
      expect(result.out).toContain(`removed ${thread.dir} (fix/thread-merged: PR merged)`)
      expect(result.out).toContain('removed 2, kept 0')
      expect(existsSync(thread.dir)).toBe(false)
      expect(existsSync(inside.dir)).toBe(false)
    })

    it('a dry run lists the second root removal and keeps the directory', async () => {
      const thread = addThreadWorktree('t3-bbbb2222', 'fix/thread-dry')
      const result = await run(['--root', threadsRoot()], { prs: [{ headRefName: 'fix/thread-dry', state: 'MERGED', headRefOid: thread.head }] })

      expect(result.out).toContain(`remove ${thread.dir} (fix/thread-dry: PR merged)`)
      expect(result.out).toContain('would remove 1, keep 0')
      expect(existsSync(thread.dir)).toBe(true)
    })

    it('applies the dirty, unpushed, live-thread and unfinished checks to the second root', async () => {
      const dirty = addThreadWorktree('t3-dirty', 'fix/thread-dirty')
      writeFileSync(join(dirty.dir, 'scratch.txt'), 'unsaved')
      const unpushed = addThreadWorktree('t3-unpushed', 'fix/thread-unpushed')
      const live = addThreadWorktree('t3-live', 'fix/thread-live')
      const open = addThreadWorktree('t3-open', 'fix/thread-open')
      markPushed('fix/thread-open', open.head)
      const result = await run(['--root', threadsRoot(), '--apply'], {
        prs: [
          { headRefName: 'fix/thread-dirty', state: 'MERGED', headRefOid: dirty.head },
          { headRefName: 'fix/thread-unpushed', state: 'CLOSED', headRefOid: git(root, 'rev-parse', 'main') },
          { headRefName: 'fix/thread-live', state: 'MERGED', headRefOid: live.head },
          { headRefName: 'fix/thread-open', state: 'OPEN', headRefOid: open.head },
        ],
        live: [live.dir],
      })

      expect(result.out).toContain(`keep ${dirty.dir} (fix/thread-dirty: uncommitted changes)`)
      expect(result.out).toContain(`keep ${unpushed.dir} (fix/thread-unpushed: unpushed commits)`)
      expect(result.out).toContain(`keep ${live.dir} (fix/thread-live: live thread)`)
      expect(result.out).toContain(`keep ${open.dir} (fix/thread-open: story not finished)`)
      expect(result.out).toContain('removed 0, kept 4')
    })

    it('accepts the flag more than once', async () => {
      const a = addThreadWorktree('t3-a', 'fix/thread-a')
      const otherRoot = join(tmp, 'more-threads')
      const b = join(otherRoot, 't3-b')
      git(root, 'worktree', 'add', '-q', '-b', 'fix/thread-b', b, 'main')
      const head = git(root, 'rev-parse', 'main')
      const result = await run(['--root', threadsRoot(), '--root', otherRoot], {
        prs: [
          { headRefName: 'fix/thread-a', state: 'MERGED', headRefOid: a.head },
          { headRefName: 'fix/thread-b', state: 'MERGED', headRefOid: head },
        ],
      })

      expect(result.out).toContain(`remove ${a.dir}`)
      expect(result.out).toContain(`remove ${b}`)
      expect(result.out).toContain('would remove 2, keep 0')
    })

    it('does not treat a deeper directory under the root as a worktree of that root, and exits 2 without a value', async () => {
      const nested = join(threadsRoot(), 'group', 'nested')
      git(root, 'worktree', 'add', '-q', '-b', 'fix/thread-nested', nested, 'main')
      const result = await run(['--root', threadsRoot(), '--apply'], { prs: [{ headRefName: 'fix/thread-nested', state: 'MERGED', headRefOid: git(root, 'rev-parse', 'main') }] })
      expect(result.out).toContain('removed 0, kept 0')
      expect(existsSync(nested)).toBe(true)

      const missing = await run(['--root'])
      expect(missing.code).toBe(2)
      expect(missing.err).toContain('usage: docketship worktree-cleanup')
    })

    it('still never touches picker-live inside a second root', async () => {
      const live = addThreadWorktree('picker-live', 'fix/thread-picker-live')
      const result = await run(['--root', threadsRoot(), '--apply'], { prs: [{ headRefName: 'fix/thread-picker-live', state: 'MERGED', headRefOid: live.head }] })

      expect(result.out).toContain('removed 0, kept 0')
      expect(existsSync(live.dir)).toBe(true)
    })
  })

  it('never forces: a locked worktree stays and git`s reason is named', async () => {
    const wt = addWorktree('e1-19-locked', 'story/E1-19-locked')
    git(root, 'worktree', 'lock', '--reason', 'held by a test', wt.dir)
    const result = await run(['--apply'], { prs: [{ headRefName: 'story/E1-19-locked', state: 'MERGED', headRefOid: wt.head }] })

    expect(result.out).toContain(`keep ${wt.dir} (story/E1-19-locked: `)
    expect(result.out).toContain('removed 0, kept 1')
    expect(existsSync(wt.dir)).toBe(true)
  })

  it('exits 2 with usage when the repo dir or owner/repo is missing', async () => {
    let err = ''
    const code = await runWorktreeCleanup([], { out: () => undefined, err: (text) => (err += text) })

    expect(code).toBe(2)
    expect(err).toContain('usage: docketship worktree-cleanup')
  })
})
