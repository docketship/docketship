// INBOX-8 (#27): prepareWorktree's named-target modes against real git.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { nodeGitRunner, prepareWorktree, WorktreeBusyError, worktreeDir } from '../../src/launch/worktree.js'
import { realTmpDir } from '../helpers/tmp.js'
import { git } from '../helpers/git-fixture.ts'

function fixture() {
  const dir = realTmpDir('fix-worktree-')
  git(dir, 'init', '-q', '--bare', '-b', 'develop', join(dir, 'origin.git'))
  const project = join(dir, 'project')
  git(dir, 'clone', '-q', join(dir, 'origin.git'), project)
  git(project, 'config', 'user.email', 't@example.com')
  git(project, 'config', 'user.name', 'T')
  writeFileSync(join(project, 'a.txt'), 'a')
  git(project, 'add', '.')
  git(project, 'commit', '-q', '-m', 'a')
  git(project, 'push', '-q', 'origin', 'HEAD:develop')
  // A PR branch that exists only on origin.
  git(project, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/widgets')
  return { project, sha: git(project, 'rev-parse', 'HEAD') }
}

describe('prepareWorktree with a named target', () => {
  it('checks out a remote-only PR head branch as a local branch tracking origin', async () => {
    const { project } = fixture()
    const result = await prepareWorktree(nodeGitRunner(), project, { id: 'pr:x#1', title: 't' }, undefined, 'fix', { branch: 'feature/widgets', dirName: 'fix-pr-1', remote: true })
    expect(result).toMatchObject({ branch: 'feature/widgets', worktreeCreated: true })
    expect(git(result.dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature/widgets')
    expect(git(result.dir, 'rev-parse', '--abbrev-ref', 'feature/widgets@{upstream}')).toBe('origin/feature/widgets')
  })

  it('starts a new fix branch at the env sha', async () => {
    const { project, sha } = fixture()
    const result = await prepareWorktree(nodeGitRunner(), project, { id: 'env:x@develop', title: 't' }, undefined, 'fix', { branch: `fix/develop-${sha.slice(0, 7)}`, dirName: `fix-develop-${sha.slice(0, 7)}`, from: sha })
    expect(git(result.dir, 'rev-parse', 'HEAD')).toBe(sha)
    expect(git(result.dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(`fix/develop-${sha.slice(0, 7)}`)
  })

  it('moves a local branch that is behind origin to the origin tip before checking it out', async () => {
    const { project } = fixture()
    git(project, 'branch', 'feature/widgets', 'origin/develop')
    const stale = git(project, 'rev-parse', 'feature/widgets')
    writeFileSync(join(project, 'b.txt'), 'b')
    git(project, 'add', '.')
    git(project, 'commit', '-q', '-m', 'b')
    git(project, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/widgets')
    const tip = git(project, 'rev-parse', 'HEAD')
    expect(tip).not.toBe(stale)
    const result = await prepareWorktree(nodeGitRunner(), project, { id: 'pr:x#1', title: 't' }, undefined, 'fix', { branch: 'feature/widgets', dirName: 'fix-pr-1', remote: true })
    expect(git(result.dir, 'rev-parse', 'HEAD')).toBe(tip)
  })

  // docketship#2744, INBOX-8: a rebase thread or a person force-pushes the PR, so the local ref is no ancestor of origin's. No worktree holds it (a held branch returns its worktree above), so the old tip is kept under refs/docketship/stale/ and the branch moves.
  it('saves a diverged local branch under refs/docketship/stale/<branch>, moves it to origin and checks it out when no worktree holds it', async () => {
    const { project } = fixture()
    git(project, 'checkout', '-q', '-b', 'feature/widgets', 'origin/develop')
    writeFileSync(join(project, 'c.txt'), 'c')
    git(project, 'add', '.')
    git(project, 'commit', '-q', '-m', 'local only')
    const oldTip = git(project, 'rev-parse', 'feature/widgets')
    git(project, 'checkout', '-q', '-')
    // origin's feature/widgets points at develop's tip; give it a different commit so the two diverge.
    git(project, 'checkout', '-q', '--detach')
    writeFileSync(join(project, 'd.txt'), 'd')
    git(project, 'add', '.')
    git(project, 'commit', '-q', '-m', 'remote only')
    git(project, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/feature/widgets')
    const remoteTip = git(project, 'rev-parse', 'HEAD')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const result = await prepareWorktree(nodeGitRunner(), project, { id: 'pr:x#1', title: 't' }, undefined, 'fix', { branch: 'feature/widgets', dirName: 'fix-pr-1', remote: true })
      expect(git(result.dir, 'rev-parse', 'HEAD')).toBe(remoteTip)
      expect(git(project, 'rev-parse', 'refs/docketship/stale/feature/widgets')).toBe(oldTip)
      expect(warn.mock.calls.flat().join(' ')).toContain(oldTip)
    } finally {
      warn.mockRestore()
    }
  })

  it('overwrites the saved stale tip when the branch diverges a second time', async () => {
    const { project } = fixture()
    git(project, 'update-ref', 'refs/docketship/stale/feature/widgets', git(project, 'rev-parse', 'origin/develop'))
    git(project, 'checkout', '-q', '-b', 'feature/widgets', 'origin/develop')
    writeFileSync(join(project, 'c.txt'), 'c')
    git(project, 'add', '.')
    git(project, 'commit', '-q', '-m', 'local only')
    const oldTip = git(project, 'rev-parse', 'feature/widgets')
    git(project, 'checkout', '-q', '--detach', 'origin/develop')
    writeFileSync(join(project, 'd.txt'), 'd')
    git(project, 'add', '.')
    git(project, 'commit', '-q', '-m', 'remote only')
    git(project, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/feature/widgets')
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await prepareWorktree(nodeGitRunner(), project, { id: 'pr:x#1', title: 't' }, undefined, 'fix', { branch: 'feature/widgets', dirName: 'fix-pr-1', remote: true })
    expect(git(project, 'rev-parse', 'refs/docketship/stale/feature/widgets')).toBe(oldTip)
    vi.restoreAllMocks()
  })})

describe('prepareWorktree with an unregistered directory at the worktree path (#1928)', () => {
  const option = { id: 'proj:EP:S1-1', title: 'leftover dir' }
  const NOW = '2026-11-05T12:34:56.789Z'

  it('moves a directory with no .git entry under <stateDir>/worktree-quarantine/ and creates the worktree', async () => {
    const { project } = fixture()
    const stateDir = realTmpDir('quarantine-state-')
    const probes = { quarantine: { stateDir, now: () => NOW } }
    const dir = worktreeDir(project, option)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'leftover.txt'), 'keep me')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const result = await prepareWorktree(nodeGitRunner(), project, option, 'develop', 'story', undefined, probes)

    const quarantined = readdirSync(join(stateDir, 'worktree-quarantine'))
    expect(quarantined).toHaveLength(1)
    const moved = join(stateDir, 'worktree-quarantine', quarantined[0] as string)
    expect(quarantined[0]).toMatch(/^.+-20261105T123456Z$/)
    expect(readFileSync(join(moved, 'leftover.txt'), 'utf8')).toBe('keep me')
    expect(result).toMatchObject({ dir, worktreeCreated: true })
    expect(existsSync(join(dir, '.git'))).toBe(true)
    expect(existsSync(join(dir, 'leftover.txt'))).toBe(false)
    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n')
    expect(logged).toContain(dir)
    expect(logged).toContain(moved)
    warn.mockRestore()
  })

  it('moves nothing for a registered worktree and reuses it', async () => {
    const { project } = fixture()
    const stateDir = realTmpDir('quarantine-state-')
    const probes = { quarantine: { stateDir, now: () => NOW } }
    const first = await prepareWorktree(nodeGitRunner(), project, option, 'develop', 'story', undefined, probes)
    const second = await prepareWorktree(nodeGitRunner(), project, option, 'develop', 'story', undefined, probes)
    expect(second).toMatchObject({ dir: first.dir, worktreeCreated: false })
    expect(existsSync(join(stateDir, 'worktree-quarantine'))).toBe(false)
  })

  it('moves nothing for a directory that holds a .git entry', async () => {
    const { project } = fixture()
    const stateDir = realTmpDir('quarantine-state-')
    const probes = { quarantine: { stateDir, now: () => NOW } }
    const dir = worktreeDir(project, option)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.git'), 'gitdir: /nowhere\n')
    await prepareWorktree(nodeGitRunner(), project, option, 'develop', 'story', undefined, probes).catch(() => undefined)
    expect(existsSync(join(stateDir, 'worktree-quarantine'))).toBe(false)
    expect(existsSync(join(dir, '.git'))).toBe(true)
  })

  it('moves nothing for a directory that holds a registered worktree below it', async () => {
    const { project } = fixture()
    const stateDir = realTmpDir('quarantine-state-')
    const probes = { quarantine: { stateDir, now: () => NOW } }
    const dir = worktreeDir(project, option)
    const nested = join(dir, 'nested')
    await nodeGitRunner().run(['worktree', 'add', '-b', 'nested-branch', nested, 'develop'], project)
    await prepareWorktree(nodeGitRunner(), project, option, 'develop', 'story', undefined, probes).catch(() => undefined)
    expect(existsSync(join(stateDir, 'worktree-quarantine'))).toBe(false)
    expect(existsSync(join(nested, '.git'))).toBe(true)
  })
})

// docketship#3781: a Fix on a PR's head branch reuses the worktree that already has the branch checked out; the authoring thread may still be editing there.
describe('prepareWorktree for a Fix on a branch another worktree has checked out', () => {
  const fixTarget = { branch: 'feature/widgets', dirName: 'fix-pr-1', remote: true } as const
  const option = { id: 'pr:x#1', title: 't' }
  function authoringWorktree() {
    const { project } = fixture()
    const dir = join(project, '.worktrees', 'authoring')
    git(project, 'worktree', 'add', '-q', '-b', 'feature/widgets', dir, 'origin/feature/widgets')
    return { project, dir }
  }

  it('refuses when a live thread is bound to the worktree and it has uncommitted edits', async () => {
    const { project, dir } = authoringWorktree()
    writeFileSync(join(dir, 'a.txt'), 'edited by the authoring thread')
    const attempt = prepareWorktree(nodeGitRunner(), project, option, undefined, 'fix', fixTarget, { liveThreadAt: (d) => d === dir })
    await expect(attempt).rejects.toBeInstanceOf(WorktreeBusyError)
    await expect(attempt).rejects.toThrow(`${dir} is bound to a live thread with uncommitted changes`)
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('edited by the authoring thread')
  })

  it('reuses the worktree when a live thread is bound to it and it is clean', async () => {
    const { project, dir } = authoringWorktree()
    const result = await prepareWorktree(nodeGitRunner(), project, option, undefined, 'fix', fixTarget, { liveThreadAt: (d) => d === dir })
    expect(result).toMatchObject({ dir, branch: 'feature/widgets', worktreeCreated: false })
  })

  it('reuses the worktree when it has uncommitted edits and no live thread is bound to it', async () => {
    const { project, dir } = authoringWorktree()
    writeFileSync(join(dir, 'a.txt'), 'left behind by a settled thread')
    const result = await prepareWorktree(nodeGitRunner(), project, option, undefined, 'fix', fixTarget, { liveThreadAt: () => false })
    expect(result).toMatchObject({ dir, worktreeCreated: false })
  })
})
