import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { git, gitWithEnv } from '../helpers/git-fixture.js'
import { tmpDir } from '../helpers/tmp.js'

// 2026-10-17: a hook gets tested through a real `git push` from a scratch clone with a scratch
// remote, never by invoking the hook file (a linked worktree's git exports GIT_DIR to the hook).

const root = fileURLToPath(new URL('../..', import.meta.url))
const hookSource = join(root, '.githooks', 'pre-push')

function tempDir(prefix: string): string {
  const dir = tmpDir(prefix)
  return dir
}
function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

/**
 * Stubs for the two Nodes the hook must tell apart: the shell's `node` (prints `shellNodeMajor`)
 * and the `pnpm` shim, whose `exec node` prints `pnpmNodeMajor` (or fails when `pnpmWorks` is false).
 */
function writeStubs(dir: string, shellNodeMajor: string, pnpmNodeMajor: string, pnpmWorks = true): string {
  const stubs = join(dir, 'stubs')
  mkdirSync(stubs)
  // Each call appends its arguments to $PNPM_LOG, and fails when they contain $PNPM_FAIL (`install`, `typecheck`, `test:affected`).
  const record = 'echo "$*" >> "$PNPM_LOG"\ncase "$*" in *"${PNPM_FAIL:-NO_SUCH_ARG}"*) exit 1 ;; esac\n'
  const pnpmBody = pnpmWorks
    ? `#!/bin/sh\nif [ "$1" = exec ] && [ "$2" = node ]; then echo "${pnpmNodeMajor}"; exit 0; fi\n${record}exit 0\n`
    : `#!/bin/sh\nif [ "$1" = exec ] && [ "$2" = node ]; then exit 1; fi\n${record}exit 0\n`
  writeExecutable(join(stubs, 'pnpm'), pnpmBody)
  writeExecutable(join(stubs, 'node'), `#!/bin/sh\necho "${shellNodeMajor}"\n`)
  return stubs
}

/**
 * A scratch remote with a `develop` branch, a clone of it holding `.nvmrc` (`24`) and a `node_modules`
 * dir, and the real hook installed; the first push seeds `origin/develop` (the hook exits early on it,
 * because the base is not fetched yet). Returns the env a second push runs the hook under.
 */
function scratchClone(
  dir: string,
  shellNodeMajor: string,
  pnpmNodeMajor: string,
  pnpmWorks = true,
  withNodeModules = true,
): { clone: string; env: NodeJS.ProcessEnv; pnpmLog: string } {
  const hooks = join(dir, 'hooks')
  mkdirSync(hooks)
  copyFileSync(hookSource, join(hooks, 'pre-push'))
  chmodSync(join(hooks, 'pre-push'), 0o755)
  const stubs = writeStubs(dir, shellNodeMajor, pnpmNodeMajor, pnpmWorks)
  const remote = join(dir, 'remote.git')
  git(dir, 'init', '-q', '--bare', remote)
  git(dir, '--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/develop')
  const clone = join(dir, 'clone')
  git(dir, 'clone', '-q', remote, clone)
  git(clone, 'checkout', '-q', '-b', 'develop')
  git(clone, 'config', 'user.email', 'fixture@example.com')
  git(clone, 'config', 'user.name', 'Fixture')
  writeFileSync(join(clone, '.nvmrc'), '24\n')
  if (withNodeModules) mkdirSync(join(clone, 'node_modules'))
  git(clone, 'add', '.')
  git(clone, 'commit', '-q', '-m', 'seed')
  git(clone, 'config', 'core.hooksPath', hooks)
  const pnpmLog = join(dir, 'pnpm.log')
  writeFileSync(pnpmLog, '')
  const env = { ...process.env, PATH: `${stubs}:${process.env.PATH ?? ''}`, PNPM_LOG: pnpmLog }
  // The remote has no develop yet, so the hook could not fetch it; the seed push skips the hook.
  gitWithEnv(clone, env, 'push', '-q', '--no-verify', 'origin', 'develop')
  return { clone, env, pnpmLog }
}

/** A second real push, whose pre-push hook runs fully. */
function tryPush(clone: string, env: NodeJS.ProcessEnv): { status: number | null; stderr: string } {
  writeFileSync(join(clone, 'file.txt'), 'second\n')
  git(clone, 'add', '.')
  git(clone, 'commit', '-q', '-m', 'second')
  const run = spawnSync('git', ['push', 'origin', 'develop'], { cwd: clone, env, encoding: 'utf8' })
  return { status: run.status, stderr: run.stderr }
}

/** A second real push that must succeed; returns the hook's stderr. */
function pushAgain(clone: string, env: NodeJS.ProcessEnv): string {
  const run = tryPush(clone, env)
  expect(run.status, `push failed: ${run.stderr}`).toBe(0)
  return run.stderr
}

function pnpmCalls(pnpmLog: string): string[] {
  return readFileSync(pnpmLog, 'utf8').split('\n').filter(Boolean)
}

describe('the pre-push hook (docketship#1170)', () => {
  // devEngines.runtime (docketship#1131) makes `pnpm exec` run the .nvmrc Node, so the hook has no Node check left.
  it('prints no Node mismatch warning when pnpm exec and the shell run a different major from .nvmrc', () => {
    const dir = tempDir('pre-push-silent-')
    const { clone, env } = scratchClone(dir, '26', '26')
    const stderr = pushAgain(clone, env)
    expect(stderr).not.toContain('pre-push:')
    expect(stderr).not.toContain('results may differ')
  })

  // docketship#1370: derive-cold-start times wall-clock slices, so a busy machine fails it; the hook marks its run and the test skips there.
  it('runs test:affected with DOCKETSHIP_PRE_PUSH=1', () => {
    const dir = tempDir('pre-push-env-')
    const { clone, env } = scratchClone(dir, '24', '24')
    const seen = join(dir, 'seen')
    writeExecutable(join(dir, 'stubs', 'pnpm'), `#!/bin/sh\nif [ "$2" = test:affected ]; then echo "\${DOCKETSHIP_PRE_PUSH:-unset}" > "${seen}"; fi\nexit 0\n`)
    pushAgain(clone, env)
    expect(readFileSync(seen, 'utf8').trim()).toBe('1')
  })
})

describe('the pre-push hook with no node_modules (docketship#1378)', () => {
  it('runs pnpm install --frozen-lockfile before typecheck and test:affected', () => {
    const { clone, env, pnpmLog } = scratchClone(tempDir('pre-push-install-'), '24', '24', true, false)
    const stderr = pushAgain(clone, env)
    expect(stderr).not.toContain('Skipping the local checks')
    const calls = pnpmCalls(pnpmLog)
    expect(calls[0]).toBe('install --frozen-lockfile')
    expect(calls.slice(1)).toEqual(['--silent typecheck', '--silent lint', '--silent test:affected origin/develop --maxWorkers=2'])
  })

  it('does not install when node_modules exists', () => {
    const { clone, env, pnpmLog } = scratchClone(tempDir('pre-push-no-install-'), '24', '24')
    pushAgain(clone, env)
    expect(pnpmCalls(pnpmLog)).toEqual(['--silent typecheck', '--silent lint', '--silent test:affected origin/develop --maxWorkers=2'])
  })

  it.each([
    ['install', 'install --frozen-lockfile', false],
    ['typecheck', 'typecheck', true],
    ['test:affected', 'test:affected', true],
  ])('rejects the push when the stub %s fails', (_name, failing, withNodeModules) => {
    const { clone, env } = scratchClone(tempDir('pre-push-fail-'), '24', '24', true, withNodeModules)
    const run = tryPush(clone, { ...env, PNPM_FAIL: failing })
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain('failed to push')
  })

  it('fetches origin/develop when it is not fetched, then runs the checks', () => {
    const { clone, env, pnpmLog } = scratchClone(tempDir('pre-push-fetch-'), '24', '24')
    git(clone, 'update-ref', '-d', 'refs/remotes/origin/develop')
    const stderr = pushAgain(clone, env)
    expect(stderr).not.toContain('skipping')
    expect(git(clone, 'rev-parse', '--verify', 'refs/remotes/origin/develop')).toMatch(/^[0-9a-f]{40}/)
    expect(pnpmCalls(pnpmLog)).toEqual(['--silent typecheck', '--silent lint', '--silent test:affected origin/develop --maxWorkers=2'])
  })

  it('rejects the push when origin/develop is not fetched and the fetch fails', () => {
    const { clone, env } = scratchClone(tempDir('pre-push-fetch-fail-'), '24', '24')
    git(clone, 'update-ref', '-d', 'refs/remotes/origin/develop')
    git(clone, '--git-dir', join(clone, '..', 'remote.git'), 'branch', '-m', 'develop', 'trunk')
    const run = tryPush(clone, env)
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain('git fetch origin develop failed')
  })
})
