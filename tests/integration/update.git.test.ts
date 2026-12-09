import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SLOW_GIT_TIMEOUT_MS, nodeGitRunner, type GitRunner } from '../../src/launch/worktree.js'
import { defaultRepo, REPO_LIST_TIMEOUT_MS, runUpdateTick, updateLive } from '../../launchd/update.js'
import { readUpdaterState } from '../../src/producer/common/updater-state.js'
import { readUpdaterTick } from '../helpers/updater-tick.js'
import { git, copyFixture, fixtureTemplate, initBareRepo, type FixtureGit } from '../helpers/git-fixture.ts'
import { realTmpDir } from '../helpers/tmp.js'

const runner = nodeGitRunner()
/** #2241: the repo-list timeout the hang test passes; the fake `git` sleeps well past it. */
const HANG_TIMEOUT_MS = 3000

/** Bare `origin` with `main` and `develop`, a `seed` checkout with push access, and a `repo` clone on `main`. */
function buildRepoWithOriginDevelop(dir: string, g: FixtureGit): void {
  const commitWith = (cwd: string, message: string): void => {
    writeFileSync(join(cwd, `${message.replace(/\s+/g, '-')}.txt`), message)
    g(['add', '.'], cwd)
    g(['commit', '-q', '-m', message], cwd)
  }
  const origin = join(dir, 'origin.git')
  initBareRepo(g, origin)

  const seed = join(dir, 'seed')
  mkdirSync(seed, { recursive: true })
  g(['init', '-q', '-b', 'main'], seed)
  g(['config', 'user.email', 'test@example.com'], seed)
  g(['config', 'user.name', 'Test'], seed)
  commitWith(seed, 'seed')
  g(['remote', 'add', 'origin', origin], seed)
  g(['push', '-q', 'origin', 'main'], seed)
  g(['checkout', '-q', '-b', 'develop'], seed)
  commitWith(seed, 'on develop')
  g(['push', '-q', 'origin', 'develop'], seed)

  const repo = join(dir, 'repo')
  g(['clone', '-q', origin, repo], dir)
  g(['config', 'user.email', 'test@example.com'], repo)
  g(['config', 'user.name', 'Test'], repo)
}

const originDevelopTemplate = fixtureTemplate('picker-update-origin-develop', buildRepoWithOriginDevelop)

function makeRepoWithOriginDevelop(dir: string): { repo: string; seed: string } {
  copyFixture(originDevelopTemplate, dir)
  return { repo: join(dir, 'repo'), seed: join(dir, 'seed') }
}

/** A shell command that appends one line to `path`, for a stubbed `build` option. */
function appendLine(path: string, line: string): string {
  return `printf '%s\\n' '${line}' >> '${path}'`
}

function countLines(path: string): number {
  if (!existsSync(path)) return 0
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '').length
}

describe('updateLive', () => {
  it('gives every git call in a tick the slow-git timeout, because the 30s default would crash the 2-minute job on a busy repo', () => {
    const dir = realTmpDir('picker-update-')
    const { repo } = makeRepoWithOriginDevelop(dir)
    const seen: Array<{ args: string[]; timeoutMs: number | undefined }> = []
    const recording: GitRunner = {
      run: runner.run,
      runSync(args, cwd, opts) {
        seen.push({ args, timeoutMs: opts?.timeoutMs })
        return runner.runSync(args, cwd, opts)
      },
    }
    updateLive(recording, {
      repo,
      liveDir: join(dir, 'live'),
      build: 'true',
    })
    expect(seen.length).toBeGreaterThan(0)
    for (const call of seen) {
      expect(call.timeoutMs, `git ${call.args.join(' ')}`).toBe(SLOW_GIT_TIMEOUT_MS)
    }
  })

  it('gives the worktree list behind the default repo the 60 s repo-list timeout (#2177), because Alpha lost 86 ticks to that call alone', () => {
    const seen: Array<number | undefined> = []
    const listing: GitRunner = {
      run: runner.run,
      runSync(_args, _cwd, opts) {
        seen.push(opts?.timeoutMs)
        return { stdout: 'worktree /repo\n', stderr: '' }
      },
    }
    expect(defaultRepo(listing)).toBe('/repo')
    expect(seen).toEqual([REPO_LIST_TIMEOUT_MS])
  })

  it('logs and skips the tick, asking git once and refreshing the heartbeat, when a real git hangs past the repo-list timeout (#2177)', () => {
    const bin = realTmpDir('git-hang-')
    const invocations = join(bin, 'invocations')
    const liveDir = realTmpDir('picker-update-hang-')
    const originalPath = process.env.PATH
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => errors.push(line))
    try {
      // `exec sleep` makes the timeout kill reach the sleep itself, so no orphan outlives the test.
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho run >> '${invocations}'\nexec sleep 30\n`)
      chmodSync(join(bin, 'git'), 0o755)
      process.env.PATH = `${bin}:${originalPath}`
      // The timeout also covers the fake's own start. On Alpha at load 52 a fresh script took 387 to 565 ms to run its first line (#2241), so 200 ms expired before `invocations` was written.
      const result = runUpdateTick(nodeGitRunner(), { liveDir, repoListTimeoutMs: HANG_TIMEOUT_MS })
      expect(result).toEqual({ status: 'skipped', sha: '' })
    } finally {
      process.env.PATH = originalPath
      spy.mockRestore()
    }
    expect(errors.join('\n')).toContain('skipping this tick')
    expect(readFileSync(invocations, 'utf8').trim().split('\n')).toHaveLength(1)
    expect(readUpdaterTick(liveDir)?.error).toContain('worktree list')
  })

  describe('docketship#575', () => {
    /** Commits `files` (path to content) on the seed's develop and pushes it. */
    function pushFiles(seed: string, message: string, files: Record<string, string>): void {
      git(seed, 'checkout', '-q', 'develop')
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(seed, path)), { recursive: true })
        writeFileSync(join(seed, path), content)
      }
      git(seed, 'add', '.')
      git(seed, 'commit', '-q', '-m', message)
      git(seed, 'push', '-q', 'origin', 'develop')
    }

    function setup() {
      const dir = realTmpDir('picker-update-')
      const { repo, seed } = makeRepoWithOriginDevelop(dir)
      const logs = { install: join(dir, 'install.log'), build: join(dir, 'build.log') }
      const opts = {
        repo,
        liveDir: join(dir, 'live'),
        quietMs: 0,
        install: appendLine(logs.install, 'install'),
        build: appendLine(logs.build, 'build'),
      }
      return { repo, seed, opts, logs, liveDir: opts.liveDir }
    }

    it('builds the newest passed commit after the running build while the newest gate is pending, asking nothing at or before that build (#4784)', () => {
      const { seed, opts, liveDir } = setup()
      expect(updateLive(runner, opts).status).toBe('built')
      const merged = ['first', 'second', 'third'].map((name) => {
        pushFiles(seed, name, { [`src/${name}.ts`]: name })
        return git(seed, 'rev-parse', 'HEAD').trim()
      })
      const [first, second, third] = merged
      const asked: string[] = []

      const result = updateLive(runner, {
        ...opts,
        ciGate: (sha) => {
          asked.push(sha)
          return sha === second ? { state: 'success' } : { state: 'pending', detail: 'has no check run yet' }
        },
      })

      expect(result).toEqual({ status: 'built', sha: second })
      expect(git(liveDir, 'rev-parse', 'HEAD').trim()).toBe(second)
      expect(asked).toEqual([third, second])

      asked.length = 0
      const held = updateLive(runner, {
        ...opts,
        ciGate: (sha) => {
          asked.push(sha)
          return sha === first ? { state: 'success' } : { state: 'pending', detail: 'is queued' }
        },
      })

      expect(held).toEqual({ status: 'waiting', sha: third })
      expect(asked).toEqual([third])
      expect(git(liveDir, 'rev-parse', 'HEAD').trim()).toBe(second)
    })

    it('runs the install step on the first build and when pnpm-lock.yaml changed since the built sha, and skips it otherwise', () => {
      const { seed, opts, logs } = setup()

      updateLive(runner, opts)
      expect(countLines(logs.install)).toBe(1)

      pushFiles(seed, 'src only', { 'src/a.ts': 'export {}\n' })
      expect(updateLive(runner, opts).status).toBe('built')
      expect(countLines(logs.install)).toBe(1)
      expect(countLines(logs.build)).toBe(2)

      pushFiles(seed, 'lockfile', { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' })
      expect(updateLive(runner, opts).status).toBe('built')
      expect(countLines(logs.install)).toBe(2)
      expect(countLines(logs.build)).toBe(3)
    })

    it('installs when the lockfile changed in an earlier commit of the same range', () => {
      const { seed, opts, logs } = setup()
      updateLive(runner, opts)

      pushFiles(seed, 'lockfile', { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' })
      pushFiles(seed, 'src only', { 'src/a.ts': 'export {}\n' })
      updateLive(runner, opts)

      expect(countLines(logs.install)).toBe(2)
    })

    // #1235: the docs-only sha still advances the worktree and rebuilds dist (no install, no kickstart), so the
    // sweep's dist/cli.js and `--version` name the commit develop is on rather than the last source merge.
    it('checks out a docs-only sha and rebuilds, then builds again on the next source change', () => {
      const { seed, opts, logs, liveDir } = setup()
      updateLive(runner, opts)
      pushFiles(seed, 'docs only', { 'docs/b.txt': 'b\n' })
      expect(updateLive(runner, opts).status).toBe('unchanged')
      expect(git(liveDir, 'rev-parse', 'HEAD').trim()).toBe(git(seed, 'rev-parse', 'HEAD').trim())
      expect(git(liveDir, 'rev-parse', 'HEAD').trim()).toBe(readFileSync(join(liveDir, 'dist/.built-sha'), 'utf8').trim())
      expect(countLines(logs.build)).toBe(2)

      pushFiles(seed, 'source', { 'src/a.ts': 'export {}\n' })
      expect(updateLive(runner, opts).status).toBe('built')
      expect(countLines(logs.build)).toBe(3)
    })
  })

  describe('docketship#589', () => {
    function pushFiles(seed: string, message: string, files: Record<string, string>): void {
      git(seed, 'checkout', '-q', 'develop')
      for (const [path, content] of Object.entries(files)) {
        writeFileSync(join(seed, path), content)
      }
      git(seed, 'add', '.')
      git(seed, 'commit', '-q', '-m', message)
      git(seed, 'push', '-q', 'origin', 'develop')
    }

    function setup() {
      const dir = realTmpDir('picker-update-')
      const { repo, seed } = makeRepoWithOriginDevelop(dir)
      const logs = { build: join(dir, 'build.log') }
      const opts = {
        repo,
        liveDir: join(dir, 'live'),
        quietMs: 0,
        build: appendLine(logs.build, 'build'),
        // Stands in for the node import of launchd/update.ts: a checkout holding BROKEN cannot load.
        loadCheck: 'test ! -e BROKEN',
      }
      return { repo, seed, opts, logs, liveDir: opts.liveDir }
    }

    it('puts the live worktree back on its commit and reports build-failed when the new commit cannot load, then builds the next commit that loads', () => {
      const { seed, opts, logs, liveDir } = setup()
      updateLive(runner, opts)
      const good = git(liveDir, 'rev-parse', 'HEAD').trim()

      pushFiles(seed, 'unloadable updater', { BROKEN: 'x\n' })
      const broken = git(seed, 'rev-parse', 'HEAD').trim()
      expect(updateLive(runner, opts)).toEqual({ status: 'build-failed', sha: broken })
      expect(git(liveDir, 'rev-parse', 'HEAD').trim()).toBe(good)
      expect(readFileSync(join(liveDir, 'dist/.built-sha'), 'utf8').trim()).toBe(good)
      expect(countLines(logs.build)).toBe(1)
      expect(readUpdaterState(liveDir)).toMatchObject({ phase: 'failed', target: broken, live: good })

      git(seed, 'rm', '-q', 'BROKEN')
      writeFileSync(join(seed, 'updater.ts'), 'export {}\n')
      git(seed, 'add', '.')
      git(seed, 'commit', '-q', '-m', 'fix updater')
      git(seed, 'push', '-q', 'origin', 'develop')
      const fixed = git(seed, 'rev-parse', 'HEAD').trim()
      expect(updateLive(runner, opts)).toEqual({ status: 'built', sha: fixed })
      expect(git(liveDir, 'rev-parse', 'HEAD').trim()).toBe(fixed)
      expect(countLines(logs.build)).toBe(2)
    })

    it('probes the unloadable commit again on the next tick without building it', () => {
      const { seed, opts, logs, liveDir } = setup()
      updateLive(runner, opts)
      const good = git(liveDir, 'rev-parse', 'HEAD').trim()
      pushFiles(seed, 'unloadable updater', { BROKEN: 'x\n' })

      expect(updateLive(runner, opts).status).toBe('build-failed')
      expect(updateLive(runner, opts).status).toBe('build-failed')
      expect(git(liveDir, 'rev-parse', 'HEAD').trim()).toBe(good)
      expect(countLines(logs.build)).toBe(1)
    })
  })
})
