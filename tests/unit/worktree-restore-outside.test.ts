// A T3 worktree lives outside its repo (`~/.t3/worktrees/<project>/t3-xxx`): the repo is in one directory and the worktree's parent in another.
// Restore, the holder lookup and the recovery before a follow-up must run git in the repo checkout, never in the worktree's parent.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { nodeGitRunner, recoverThreadWorktree, restoreWorktree, worktreeHolderLookup, WorktreeUnrecoverableError, BranchCheckedOutError } from '../../src/launch/worktree.js'
import { git } from '../helpers/git-fixture.js'
import { realTmpDir } from '../helpers/tmp.js'

function layout() {
  const repo = join(realTmpDir('restore-repo-'), 'app')
  const parent = join(realTmpDir('restore-wts-'), 'app') // the project's worktree directory, outside the repo and not a repository
  mkdirSync(repo)
  mkdirSync(parent)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'branch', 'story/gone')
  git(repo, 'branch', 'story/other')
  const gone = join(parent, 't3-gone')
  git(repo, 'worktree', 'add', '-q', gone, 'story/gone')
  rmSync(gone, { recursive: true, force: true })
  return { repo, parent, gone }
}

describe('worktree outside the repository', () => {
  it('restoreWorktree recreates the folder with git run in the repo checkout', async () => {
    const l = layout()
    await restoreWorktree(nodeGitRunner(), l.gone, 'story/gone', l.repo)
    expect(existsSync(join(l.gone, 'a.txt'))).toBe(true)
    expect(git(l.gone, 'branch', '--show-current')).toBe('story/gone')
  })

  it('restoreWorktree still names a branch that is gone, from the repo checkout', async () => {
    const l = layout()
    await expect(restoreWorktree(nodeGitRunner(), join(l.parent, 't3-x'), 'story/deleted', l.repo)).rejects.toBeInstanceOf(WorktreeUnrecoverableError)
  })

  it('restoreWorktree names the worktree that holds the branch', async () => {
    const l = layout()
    const held = join(l.parent, 't3-held')
    git(l.repo, 'worktree', 'add', '-q', held, 'story/other')
    await expect(restoreWorktree(nodeGitRunner(), join(l.parent, 't3-new'), 'story/other', l.repo)).rejects.toMatchObject({ checkedOutAt: held })
    expect(BranchCheckedOutError).toBeDefined()
  })

  it('recoverThreadWorktree restores from the thread\'s repo checkout', async () => {
    const l = layout()
    await expect(recoverThreadWorktree(nodeGitRunner(), { branch: 'story/gone', missingWorktree: { path: l.gone, checkedOutAt: null, repoDir: l.repo } })).resolves.toBe('restored')
    expect(existsSync(join(l.gone, 'a.txt'))).toBe(true)
  })

  it('worktreeHolderLookup finds the holder of a branch from the repo checkout', () => {
    const l = layout()
    const held = join(l.parent, 't3-held')
    git(l.repo, 'worktree', 'add', '-q', held, 'story/other')
    expect(worktreeHolderLookup(nodeGitRunner())(join(l.parent, 't3-new'), 'story/other', l.repo)).toBe(held)
  })

  it('a repoDir that no longer exists falls back to the nearest existing parent of the path', async () => {
    const l = layout()
    // The worktree path sits inside the repo, so the fallback finds the repository; the stale repoDir must not be used.
    const inside = join(l.repo, '.wts', 't3-new')
    mkdirSync(join(l.repo, '.wts'))
    await restoreWorktree(nodeGitRunner(), inside, 'story/other', join(l.parent, 'moved-away'))
    expect(existsSync(join(inside, 'a.txt'))).toBe(true)
  })

  it('a missing checkout with no repository above the path is a WorktreeUnrecoverableError naming it, not a git spawn failure', async () => {
    const l = layout()
    const error = await restoreWorktree(nodeGitRunner(), join(l.parent, 't3-x'), 'story/gone', join(l.parent, 'moved-away')).then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(WorktreeUnrecoverableError)
    expect((error as Error).message).toMatch(/no git checkout/)
  })

  it('worktreeHolderLookup ignores a repoDir that no longer exists', () => {
    const l = layout()
    expect(worktreeHolderLookup(nodeGitRunner())(join(l.parent, 't3-x'), 'story/gone', join(l.parent, 'moved-away'))).toBeNull()
  })
})
