import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  FETCH_WAIT_MS,
  SLOW_GIT_TIMEOUT_MS,
  findWorktreeForBranch,
  idSlug,
  nodeGitRunner,
  prepareWorktree,
  removeWorktree,
  titleSlug,
  worktreeDir,
  worktreeHolderLookup,
  worktreeNames,
  type GitRunner,
} from '../../src/launch/worktree.js'
import { tmpDir } from '../helpers/tmp.js'

const ROOT = '/Users/owner/Sites/example-org/example-app'
const option = { id: 'prediction:EP:EP-1', title: 'Login retry' }

describe('idSlug', () => {
  it('takes the last colon-separated segment', () => {
    expect(idSlug('prediction:EP:EP-1')).toBe('EP-1')
  })

  it('returns the whole id when there is no colon', () => {
    expect(idSlug('EP-1')).toBe('EP-1')
  })
})

describe('titleSlug', () => {
  it('lowercases and kebabs a title', () => {
    expect(titleSlug('Login retry')).toBe('login-retry')
  })

  it('collapses non-alphanumeric runs to one dash and trims ends', () => {
    expect(titleSlug('  Fix: the "weird"  bug!!  ')).toBe('fix-the-weird-bug')
  })

  it('truncates to 40 characters without a trailing dash', () => {
    const long = 'a'.repeat(38) + ' b c d e f'
    const slug = titleSlug(long)
    expect(slug.length).toBeLessThanOrEqual(40)
    expect(slug.endsWith('-')).toBe(false)
  })

  it('falls back to "untitled" when nothing alphanumeric remains', () => {
    expect(titleSlug('!!!')).toBe('untitled')
  })
})

describe('worktreeNames', () => {
  it('builds the dir name and branch from id and title', () => {
    expect(worktreeNames(option)).toEqual({ dirName: 'ep-1-login-retry', branch: 'story/EP-1-login-retry' })
  })

  it('uses ladderId over the id segment for a PICKER-9 id, so the branch still names the ladder story', () => {
    expect(worktreeNames({ id: 'flux:39:413-production-recovered', ladderId: 'S39-1', title: 'Login retry' })).toEqual({
      dirName: 's39-1-login-retry',
      branch: 'story/S39-1-login-retry',
    })
  })
})

// #1942: Beta held `prediction/.worktrees/example-org/example-app#1000-fix-infra-example-org-bot-gets-its-own-enviro`, a worktree one level too deep.
// An option with no ladder id and an id of `Example-Org/example-app#1000` put the `/` into the directory name.
describe('worktreeNames with a repo-qualified id', () => {
  const crossRepo = { id: 'Example-Org/example-app#1000', title: 'Fix infra: example-org-bot gets its own environment' }

  it('names a directory with no slash', () => {
    expect(worktreeNames(crossRepo).dirName).not.toContain('/')
    expect(worktreeNames(crossRepo)).toEqual({
      dirName: 'example-org-example-app-1000-fix-infra-example-org-bot-gets-its-own-e',
      branch: 'story/Example-Org-example-app-1000-fix-infra-example-org-bot-gets-its-own-e',
    })
  })

  it('puts the worktree directly under .worktrees', () => {
    expect(worktreeDir(ROOT, crossRepo)).toBe(`${ROOT}/.worktrees/example-org-example-app-1000-fix-infra-example-org-bot-gets-its-own-e`)
  })

  it('sanitizes a ladder id the same way', () => {
    expect(worktreeNames({ ...crossRepo, ladderId: 'Example-Org/example-app#1000' }).dirName).not.toContain('/')
  })

  it('leaves a plain id alone', () => {
    expect(worktreeNames({ id: 'x', ladderId: 'E1055-951', title: 'Login retry' })).toEqual({ dirName: 'e1055-951-login-retry', branch: 'story/E1055-951-login-retry' })
  })
})

describe('worktreeDir', () => {
  it('joins the project root and dirName the same way prepareWorktree does', () => {
    expect(worktreeDir(ROOT, option)).toBe(`${ROOT}/.worktrees/ep-1-login-retry`)
  })

  it('uses ladderId over the id segment, matching worktreeNames', () => {
    expect(worktreeDir(ROOT, { id: 'flux:39:413-production-recovered', ladderId: 'S39-1', title: 'Login retry' })).toBe(
      `${ROOT}/.worktrees/s39-1-login-retry`,
    )
  })
})

describe('findWorktreeForBranch', () => {
  const porcelain = [
    'worktree /repo',
    'HEAD abc123',
    'branch refs/heads/main',
    '',
    'worktree /repo/.worktrees/ep-1-login-retry',
    'HEAD def456',
    'branch refs/heads/story/EP-1-login-retry',
    '',
  ].join('\n')

  it('finds the worktree path for a branch', () => {
    expect(findWorktreeForBranch(porcelain, 'story/EP-1-login-retry')).toBe('/repo/.worktrees/ep-1-login-retry')
  })

  it('returns null when no worktree has the branch', () => {
    expect(findWorktreeForBranch(porcelain, 'story/EP-2-other')).toBeNull()
  })
})

function fakeGit(handlers: Record<string, (args: string[]) => { stdout?: string; stderr?: string; throws?: boolean }>) {
  const calls: { args: string[]; cwd: string }[] = []
  const git: GitRunner = {
    runSync() { throw new Error('this fake scripts run() only') },
    async run(args, cwd) {
      calls.push({ args, cwd })
      const key = args[0] ?? ''
      const handler = handlers[key]
      const result = handler?.(args) ?? {}
      if (result.throws === true) throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? ''}`)
      return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    },
  }
  return { git, calls }
}

describe('prepareWorktree', () => {
  it('creates a new branch and worktree from the resolved base when nothing exists', async () => {
    const { git, calls } = fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': () => ({ throws: true }),
      fetch: () => ({}),
      'symbolic-ref': () => ({ throws: true }),
      'rev-parse': () => ({ stdout: 'main\n' }),
    })
    const result = await prepareWorktree(git, ROOT, option)
    expect(result).toEqual({
      dir: `${ROOT}/.worktrees/ep-1-login-retry`,
      branch: 'story/EP-1-login-retry',
      worktreeCreated: true,
      branchCreated: true,
    })
    const add = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add')
    expect(add?.args).toEqual(['worktree', 'add', '-b', 'story/EP-1-login-retry', `${ROOT}/.worktrees/ep-1-login-retry`, 'refs/heads/main'])
  })

  it('prefers origin/develop over the local HEAD branch, as a full ref so a local branch literally named origin/develop cannot make it ambiguous', async () => {
    const { git, calls } = fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': (args) => ({ throws: args[3] !== 'refs/remotes/origin/develop' }),
      fetch: () => ({}),
    })
    await prepareWorktree(git, ROOT, option)
    const add = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add')
    expect(add?.args.at(-1)).toBe('refs/remotes/origin/develop')
  })

  it('uses the configured baseBranch as-is when neither a matching local nor origin ref exists', async () => {
    const { git, calls } = fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': () => ({ throws: true }),
    })
    await prepareWorktree(git, ROOT, option, 'release/2026')
    expect(calls.some((c) => c.args[0] === 'fetch')).toBe(false)
    const add = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add')
    expect(add?.args.at(-1)).toBe('release/2026')
  })

  it('resolves a configured short branch name (e.g. "develop") to its full refs/heads ref', async () => {
    const { git, calls } = fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': (args) => ({ throws: args[3] !== 'refs/heads/develop' }),
    })
    await prepareWorktree(git, ROOT, option, 'develop')
    expect(calls.some((c) => c.args[0] === 'fetch')).toBe(false)
    const add = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add')
    expect(add?.args.at(-1)).toBe('refs/heads/develop')
  })

  it('resolves a configured "origin/<name>" baseBranch to the full refs/remotes ref', async () => {
    const { git, calls } = fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': (args) => ({ throws: args[3] !== 'refs/remotes/origin/release' }),
    })
    await prepareWorktree(git, ROOT, option, 'origin/release')
    const add = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add')
    expect(add?.args.at(-1)).toBe('refs/remotes/origin/release')
  })

  it('reuses an existing worktree checked out on the branch', async () => {
    const porcelain = ['worktree /existing/path', 'HEAD abc', 'branch refs/heads/story/EP-1-login-retry', ''].join('\n')
    const { git, calls } = fakeGit({ worktree: () => ({ stdout: porcelain }) })
    const result = await prepareWorktree(git, ROOT, option)
    expect(result).toEqual({ dir: '/existing/path', branch: 'story/EP-1-login-retry', worktreeCreated: false, branchCreated: false })
    expect(calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'add')).toBe(false)
  })

  it('reuses the worktree already at the option dir on another prefix, so an Answer after a Start does not fail with "already exists"', async () => {
    const dir = `${ROOT}/.worktrees/ep-1-login-retry`
    const porcelain = [`worktree ${dir}`, 'HEAD abc', 'branch refs/heads/story/EP-1-login-retry', ''].join('\n')
    const { git, calls } = fakeGit({ worktree: () => ({ stdout: porcelain }), 'show-ref': () => ({ throws: true }) })
    const result = await prepareWorktree(git, ROOT, option, undefined, 'answer')
    expect(result).toEqual({ dir, branch: 'story/EP-1-login-retry', worktreeCreated: false, branchCreated: false })
    expect(calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'add')).toBe(false)
  })

  it('adds a worktree for a branch that exists but has no worktree, without touching the branch on cleanup', async () => {
    const { git, calls } = fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': () => ({}),
    })
    const result = await prepareWorktree(git, ROOT, option)
    expect(result).toEqual({
      dir: `${ROOT}/.worktrees/ep-1-login-retry`,
      branch: 'story/EP-1-login-retry',
      worktreeCreated: true,
      branchCreated: false,
    })
    const add = calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'add')
    expect(add?.args).toEqual(['worktree', 'add', `${ROOT}/.worktrees/ep-1-login-retry`, 'story/EP-1-login-retry'])
  })
})

describe('prepareWorktree slow git timeouts (#738)', () => {
  const dir = `${ROOT}/.worktrees/ep-1-login-retry`
  type Handler = (args: string[]) => { stdout?: string; throws?: boolean }

  /** Records the `timeoutMs` each call passed, so a call that falls back to the runner's 30s default shows as `undefined`. */
  function recording(handlers: Record<string, Handler>) {
    const { git: inner } = fakeGit(handlers)
    const seen: { args: string[]; timeoutMs: number | undefined }[] = []
    const git: GitRunner = {
      runSync: inner.runSync,
      run(args, cwd, opts) {
        seen.push({ args, timeoutMs: opts?.timeoutMs })
        return inner.run(args, cwd, opts)
      },
    }
    return { git, seen }
  }

  function slowCalls(seen: { args: string[]; timeoutMs: number | undefined }[]) {
    return seen.filter((c) => (c.args[0] === 'worktree' && c.args[1] === 'add') || (c.args[0] === 'checkout' && c.args[1] === '-B'))
  }

  const list = (stdout: string): Handler => (args) => (args[1] === 'list' ? { stdout } : {})

  it('gives `worktree add -b` from the resolved base the slow timeout', async () => {
    const { git, seen } = recording({ worktree: list(''), 'show-ref': () => ({ throws: true }), 'symbolic-ref': () => ({ throws: true }), 'rev-parse': () => ({ stdout: 'main\n' }) })
    await prepareWorktree(git, ROOT, option)
    const calls = slowCalls(seen)
    expect(calls).toHaveLength(1)
    expect(calls.map((c) => c.timeoutMs)).toEqual([SLOW_GIT_TIMEOUT_MS])
  })

  it('gives `worktree add` for an existing local branch the slow timeout', async () => {
    const { git, seen } = recording({ worktree: list(''), 'show-ref': () => ({}) })
    await prepareWorktree(git, ROOT, option)
    const calls = slowCalls(seen)
    expect(calls).toHaveLength(1)
    expect(calls.map((c) => c.timeoutMs)).toEqual([SLOW_GIT_TIMEOUT_MS])
  })

  it('gives `worktree add --track` for a remote target with no local branch the slow timeout', async () => {
    const { git, seen } = recording({ worktree: list(''), 'show-ref': () => ({ throws: true }) })
    await prepareWorktree(git, ROOT, option, undefined, undefined, { branch: 'feat/x', dirName: 'x', remote: true })
    const calls = slowCalls(seen)
    expect(calls).toHaveLength(1)
    expect(calls.map((c) => c.timeoutMs)).toEqual([SLOW_GIT_TIMEOUT_MS])
  })

  it('gives `worktree add` for a remote target whose local branch exists the slow timeout', async () => {
    const { git, seen } = recording({ worktree: list(''), 'show-ref': () => ({}) })
    await prepareWorktree(git, ROOT, option, undefined, undefined, { branch: 'feat/x', dirName: 'x', remote: true })
    const calls = slowCalls(seen)
    expect(calls).toHaveLength(1)
    expect(calls.map((c) => c.timeoutMs)).toEqual([SLOW_GIT_TIMEOUT_MS])
  })

  it('fetches a PR head branch again when the fetch loses a ref lock (#4776)', async () => {
    let fetches = 0
    const { git } = recording({
      worktree: list(''),
      'show-ref': () => ({ throws: true }),
      fetch: () => (++fetches === 1 ? { throws: true, stderr: "error: cannot lock ref 'refs/remotes/origin/feat/x': is at aaa but expected bbb" } : {}),
    })
    await prepareWorktree(git, ROOT, option, undefined, undefined, { branch: 'feat/x', dirName: 'x', remote: true })
    expect(fetches).toBe(2)
  })

  it('gives `worktree add -b` from a `from` target the slow timeout', async () => {
    const { git, seen } = recording({ worktree: list(''), 'show-ref': () => ({ throws: true }) })
    await prepareWorktree(git, ROOT, option, undefined, undefined, { branch: 'feat/x', dirName: 'x', from: 'abc1234' })
    const calls = slowCalls(seen)
    expect(calls).toHaveLength(1)
    expect(calls.map((c) => c.timeoutMs)).toEqual([SLOW_GIT_TIMEOUT_MS])
  })

  it('gives `checkout -B` in a reused detached worktree the slow timeout', async () => {
    const porcelain = [`worktree ${dir}`, 'HEAD abc', 'detached', ''].join('\n')
    const { git, seen } = recording({ worktree: list(porcelain), 'show-ref': () => ({ throws: true }), 'symbolic-ref': () => ({ throws: true }), 'rev-parse': () => ({ stdout: 'main\n' }) })
    await prepareWorktree(git, ROOT, option)
    const calls = slowCalls(seen)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args[0]).toBe('checkout')
    expect(calls.map((c) => c.timeoutMs)).toEqual([SLOW_GIT_TIMEOUT_MS])
  })
})

function fakeGitBin(dir: string, script: string): void {
  const bin = join(dir, 'git')
  writeFileSync(bin, `#!/bin/sh\n${script}\n`)
  chmodSync(bin, 0o755)
}

describe('nodeGitRunner', () => {
  it('rejects with a timeout error when the process runs past the timeout', async () => {
    const dir = tmpDir('fake-git-')
    fakeGitBin(dir, 'sleep 2')
    const originalPath = process.env.PATH
    process.env.PATH = `${dir}:${originalPath ?? ''}`
    try {
      await expect(nodeGitRunner().run(['status'], dir, { timeoutMs: 150 })).rejects.toThrow(/timed out/i)
    } finally {
      process.env.PATH = originalPath
    }
  })

  it('sets GIT_TERMINAL_PROMPT=0 so a credential prompt cannot block', async () => {
    const dir = tmpDir('fake-git-')
    fakeGitBin(dir, 'echo "$GIT_TERMINAL_PROMPT"')
    const originalPath = process.env.PATH
    process.env.PATH = `${dir}:${originalPath ?? ''}`
    try {
      const { stdout } = await nodeGitRunner().run(['status'], dir)
      expect(stdout.trim()).toBe('0')
    } finally {
      process.env.PATH = originalPath
    }
  })
})

describe('prepareWorktree warnings', () => {
  it('warns (does not throw) when git fetch fails while resolving the base branch', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { git } = fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': () => ({ throws: true }),
      fetch: () => ({ throws: true }),
      'symbolic-ref': () => ({ throws: true }),
      'rev-parse': () => ({ stdout: 'main\n' }),
    })
    await expect(prepareWorktree(git, ROOT, option)).resolves.toMatchObject({ branch: 'story/EP-1-login-retry' })
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })
})

describe('prepareWorktree fetch wait (#517)', () => {
  it('branches from the refs already fetched when `git fetch origin` is still running after FETCH_WAIT_MS', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const calls: string[] = []
      const git: GitRunner = {
        runSync() { throw new Error('this fake scripts run() only') },
        async run(args) {
          calls.push(args.join(' '))
          if (args[0] === 'fetch') return new Promise(() => undefined)
          if (args[0] === 'worktree' && args[1] === 'list') return { stdout: '', stderr: '' }
          if (args[0] === 'show-ref' || args[0] === 'symbolic-ref') throw new Error(`git ${args[0]} failed`)
          if (args[0] === 'rev-parse') return { stdout: 'main\n', stderr: '' }
          return { stdout: '', stderr: '' }
        },
      }
      const result = prepareWorktree(git, ROOT, option)
      await vi.advanceTimersByTimeAsync(FETCH_WAIT_MS)
      await expect(result).resolves.toMatchObject({ branch: 'story/EP-1-login-retry', worktreeCreated: true })
      expect(calls.some((c) => c.startsWith('worktree add'))).toBe(true)
      expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('still running'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('removeWorktree', () => {
  it('does nothing when this call did not create the worktree', async () => {
    const { git, calls } = fakeGit({})
    await removeWorktree(git, ROOT, { dir: '/x', branch: 'story/x', worktreeCreated: false, branchCreated: false })
    expect(calls).toEqual([])
  })

  it('removes the worktree and deletes the branch when both were created', async () => {
    const { git, calls } = fakeGit({})
    await removeWorktree(git, ROOT, { dir: '/x', branch: 'story/x', worktreeCreated: true, branchCreated: true })
    expect(calls).toEqual([
      { args: ['worktree', 'remove', '--force', '/x'], cwd: ROOT },
      { args: ['branch', '-D', 'story/x'], cwd: ROOT },
    ])
  })

  it('removes only the worktree when the branch pre-existed', async () => {
    const { git, calls } = fakeGit({})
    await removeWorktree(git, ROOT, { dir: '/x', branch: 'story/x', worktreeCreated: true, branchCreated: false })
    expect(calls).toEqual([{ args: ['worktree', 'remove', '--force', '/x'], cwd: ROOT }])
  })

  it('warns instead of swallowing silently when the remove or delete fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { git } = fakeGit({ worktree: () => ({ throws: true }), branch: () => ({ throws: true }) })
    await removeWorktree(git, ROOT, { dir: '/x', branch: 'story/x', worktreeCreated: true, branchCreated: true })
    expect(warnSpy).toHaveBeenCalledTimes(2)
    warnSpy.mockRestore()
  })
})

describe('worktreeHolderLookup', () => {
  it('runs one git worktree list for ten missing worktrees under the same directory', () => {
    const porcelain = 'worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /elsewhere/story-7\nHEAD def\nbranch refs/heads/story/7\n'
    const runSync = vi.fn(() => ({ stdout: porcelain, stderr: '' }))
    const git: GitRunner = { run: async () => ({ stdout: '', stderr: '' }), runSync }
    const lookup = worktreeHolderLookup(git)
    const dir = tmpdir()
    const holders = Array.from({ length: 10 }, (_, i) => lookup(join(dir, `gone-${i}`), i === 7 ? 'story/7' : `story/${i}`))
    expect(runSync).toHaveBeenCalledTimes(1)
    expect(holders[7]).toBe('/elsewhere/story-7')
    expect(holders[3]).toBeNull()
  })

  it('remembers a failed git worktree list as no holder, without asking git again', () => {
    const runSync = vi.fn(() => {
      throw new Error('timed out after 5000ms')
    })
    const lookup = worktreeHolderLookup({ run: async () => ({ stdout: '', stderr: '' }), runSync })
    const dir = tmpdir()
    expect(lookup(join(dir, 'gone-1'), 'story/1')).toBeNull()
    expect(lookup(join(dir, 'gone-2'), 'story/2')).toBeNull()
    expect(runSync).toHaveBeenCalledTimes(1)
  })

  it('splits one git worktree list once for a thousand missing worktrees', () => {
    // docketship#4121: each lookup split the whole list again; on an agent with about 5,800 threads that was 238 MB of the 528 MB one full T3 read allocated.
    const porcelain = Array.from({ length: 300 }, (_, i) => `worktree /w/story-${i}\nHEAD abc\nbranch refs/heads/story/${i}\n`).join('\n')
    const lookup = worktreeHolderLookup({ run: async () => ({ stdout: '', stderr: '' }), runSync: () => ({ stdout: porcelain, stderr: '' }) })
    const dir = tmpdir()
    const real = String.prototype.split
    let listSplits = 0
    const spy = vi.spyOn(String.prototype, 'split').mockImplementation(function (this: string, ...args: unknown[]) {
      if (String(this) === porcelain) listSplits++
      return Reflect.apply(real, this, args) as string[]
    })
    const holders = Array.from({ length: 1000 }, (_, i) => lookup(join(dir, `gone-${i}`), `story/${i}`))
    spy.mockRestore()
    expect(listSplits).toBe(1)
    expect(holders[299]).toBe('/w/story-299')
    expect(holders[300]).toBeNull()
  })

  it('answers every branch as findWorktreeForBranch does on the same list', () => {
    // docketship#4121: `missingWorktree.checkedOutAt` feeds the rules, so the held parse must answer as the per-call parse did.
    const porcelain = [
      'worktree /repo\nbare',
      'worktree /w/detached\nHEAD abc\ndetached',
      'worktree /w/story-1\nHEAD abc\nbranch refs/heads/story/1',
      'worktree /w/story-1-again\nHEAD abc\nbranch refs/heads/story/1',
      'worktree /w/story-10\nHEAD abc\nbranch refs/heads/story/10\nlocked moved by hand',
      'HEAD abc\nbranch refs/heads/no-worktree-line',
      'worktree /w/two-branch-lines\nbranch refs/heads/first\nbranch refs/heads/second',
      'worktree /w/gone\nHEAD abc\nbranch refs/heads/mine\nprunable gitdir file points to non-existent location',
    ].join('\n\n\n') + '\n'
    const lookup = worktreeHolderLookup({ run: async () => ({ stdout: '', stderr: '' }), runSync: () => ({ stdout: porcelain, stderr: '' }) })
    const path = join(tmpdir(), 'asking')
    const branches = ['story/1', 'story/10', 'story/2', 'story', 'no-worktree-line', 'first', 'second', 'mine', '']
    expect(branches.map((b) => lookup(path, b))).toEqual(branches.map((b) => findWorktreeForBranch(porcelain, b)))
    expect(branches.map((b) => lookup(path, b))).toEqual(['/w/story-1', '/w/story-10', null, null, null, '/w/two-branch-lines', null, '/w/gone', null])
    // The holder is the asking path itself: no holder.
    expect(lookup('/w/gone', 'mine')).toBeNull()
  })

  it('caps the synchronous git call at 5 seconds', () => {
    const runSync = vi.fn(() => ({ stdout: '', stderr: '' }))
    worktreeHolderLookup({ run: async () => ({ stdout: '', stderr: '' }), runSync })(join(tmpdir(), 'gone'), 'story/1')
    expect(runSync).toHaveBeenCalledWith(['worktree', 'list', '--porcelain'], tmpdir(), { timeoutMs: 5_000 })
  })
})

// docketship#361: Spotlight indexes every linked worktree under `.worktrees/` and feeds `fseventsd` path churn; `.metadata_never_index` stops it.
describe('prepareWorktree Spotlight marker (#361)', () => {
  const create = () =>
    fakeGit({
      worktree: (args) => (args[1] === 'list' ? { stdout: '' } : {}),
      'show-ref': () => ({ throws: true }),
      fetch: () => ({}),
      'symbolic-ref': () => ({ throws: true }),
      'rev-parse': () => ({ stdout: 'main\n' }),
    })

  it('creates .metadata_never_index in <projectRoot>/.worktrees/ on macOS', async () => {
    const projectRoot = tmpDir('never-index-')
    await prepareWorktree(create().git, projectRoot, option, undefined, undefined, undefined, { platform: 'darwin' })

    expect(existsSync(join(projectRoot, '.worktrees', '.metadata_never_index'))).toBe(true)
  })

  it('leaves an existing marker in place on a second call', async () => {
    const projectRoot = tmpDir('never-index-twice-')
    const marker = join(projectRoot, '.worktrees', '.metadata_never_index')
    await prepareWorktree(create().git, projectRoot, option, undefined, undefined, undefined, { platform: 'darwin' })
    await prepareWorktree(create().git, projectRoot, option, undefined, undefined, undefined, { platform: 'darwin' })

    expect(existsSync(marker)).toBe(true)
  })

  it('writes no marker on another platform, or when the caller names none', async () => {
    const linux = tmpDir('never-index-linux-')
    const unnamed = tmpDir('never-index-unnamed-')
    await prepareWorktree(create().git, linux, option, undefined, undefined, undefined, { platform: 'linux' })
    await prepareWorktree(create().git, unnamed, option)

    expect(existsSync(join(linux, '.worktrees', '.metadata_never_index'))).toBe(false)
    expect(existsSync(join(unnamed, '.worktrees', '.metadata_never_index'))).toBe(false)
  })

  it('warns and still creates the worktree when the marker cannot be written', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const projectRoot = tmpDir('never-index-blocked-')
    writeFileSync(join(projectRoot, '.worktrees'), 'a file where the directory belongs')
    await expect(prepareWorktree(create().git, projectRoot, option, undefined, undefined, undefined, { platform: 'darwin' })).resolves.toMatchObject({ worktreeCreated: true })

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('.metadata_never_index'))
    warnSpy.mockRestore()
  })
})
