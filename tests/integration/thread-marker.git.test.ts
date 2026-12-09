// BRIEF-8 (#110): every worktree docketship starts or reuses a thread in carries a docketship-thread marker in its git dir.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { createAnswerer, createStarter } from '../../src/launch/runners.js'
import type { StarterDeps } from '../../src/launch/start.js'
import type { T3Shell } from '../../src/t3/client.js'
import { nodeGitRunner, worktreeDir, writeThreadMarker } from '../../src/launch/worktree.js'
import { testConfig } from '../helpers/config.js'
import { realTmpDir } from '../helpers/tmp.js'
import { fakeT3 } from '../helpers/fakes/t3.js'
import { git } from '../helpers/git-fixture.ts'

function project(): string {
  const root = realTmpDir('thread-marker-')
  git(root, 'init', '-q', '-b', 'develop')
  git(root, 'config', 'user.email', 't@example.com')
  git(root, 'config', 'user.name', 'T')
  writeFileSync(join(root, '.gitignore'), '.worktrees/\n')
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'a')
  return root
}

function option(root: string, over: Partial<WorkOption> = {}): WorkOption {
  return {
    id: 'docketship:BRIEF:BRIEF-8',
    project: root,
    rung: 'story',
    parentId: 'docketship:BRIEF',
    title: 'Thread marker',
    url: 'https://github.com/example-owner/docketship/issues/110',
    status: 'ready',
    goal: 'done',
    blockedBy: [],
    ...over,
  }
}

const NOW = '2026-10-08T12:00:00.000Z'

function deps(root: string, threads: T3Shell['threads'] = []): StarterDeps {
  let n = 0
  const { t3 } = fakeT3({ shell: async () => ({ projects: [{ id: 'proj-1', workspaceRoot: root }], threads }), lists: true })
  const config = testConfig(testConfig({
    t3Url: 'http://127.0.0.1:3773',
    registryPath: '/nonexistent',
    stateDir: '/nonexistent',
    port: 8974,
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default', baseBranch: 'develop' },
    workGraph: false,
  }))
  return { t3, config, git: nodeGitRunner(), newId: () => `id-${++n}`, now: () => NOW, sleep: async () => {} }
}

/** The parsed marker in `dir`'s git dir; fails the test when the file is absent. */
function marker(dir: string): unknown {
  const path = join(git(dir, 'rev-parse', '--absolute-git-dir'), 'docketship-thread')
  expect(existsSync(path), `${path} exists`).toBe(true)
  return JSON.parse(readFileSync(path, 'utf8'))
}

describe('docketship-thread marker (BRIEF-8)', () => {
  it('lands in the git dir of a worktree a Start creates, and git status stays empty', async () => {
    const root = project()
    const opt = option(root)
    const result = await createStarter(deps(root), 'story')(opt)
    expect(result.existing).toBeUndefined()
    const dir = worktreeDir(root, opt)
    expect(marker(dir)).toEqual({ id: opt.id, action: 'start', writtenAt: NOW })
    expect(git(dir, 'status', '--porcelain')).toBe('')
  })

  it('lands in a worktree a prior run already created (worktreeCreated: false)', async () => {
    const root = project()
    const opt = option(root, { questions: ['q1'] })
    const dir = worktreeDir(root, opt)
    git(root, 'worktree', 'add', '-q', '-b', 'story/BRIEF-8-thread-marker', dir, 'develop')
    await createAnswerer(deps(root), 'answer')(opt)
    expect(marker(dir)).toEqual({ id: opt.id, action: 'answer', writtenAt: NOW })
  })

  it('lands in the worktree of an existing thread, which returns without launching', async () => {
    const root = project()
    const opt = option(root)
    const dir = worktreeDir(root, opt)
    git(root, 'worktree', 'add', '-q', '-b', 'story/BRIEF-8-thread-marker', dir, 'develop')
    const result = await createStarter(deps(root, [{ id: 'live', projectId: 'proj-1', worktreePath: dir }]), 'story')(opt)
    expect(result).toMatchObject({ threadId: 'live', existing: true })
    expect(marker(dir)).toEqual({ id: opt.id, action: 'start', writtenAt: NOW })
    expect(git(dir, 'status', '--porcelain')).toBe('')
  })

  it('writes nothing and warns when git prints no absolute git dir', async () => {
    const cwd = realTmpDir('thread-marker-cwd-')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd)
    try {
      const git = { run: async () => ({ stdout: '', stderr: '' }), runSync: () => ({ stdout: '', stderr: '' }) }
      await writeThreadMarker(git, '/wt', { id: 'x', action: 'start', writtenAt: NOW })
      expect(existsSync(join(cwd, 'docketship-thread'))).toBe(false)
      expect(existsSync('docketship-thread')).toBe(false)
      expect(warn).toHaveBeenCalledWith('docketship-thread marker not written for /wt: git rev-parse --absolute-git-dir printed ""')
    } finally {
      spy.mockRestore()
      warn.mockRestore()
    }
  })
})
