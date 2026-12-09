import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DONE_CHECK_STALE_MS, sweepDoneCheckWorktrees } from '../../src/done-check/done-check-sweep.js'
import type { GitRunner } from '../../src/producer/common/git.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#1690: a bridge killed mid-run leaves its `done-check-*` scratch worktrees registered in the project repo. The bridge
// start removes the stale ones with `git worktree remove --force` and deletes their scratch dirs, and keeps a claimed or fresh one.

const NOW = Date.parse('2026-11-03T12:00:00Z')
const REPO = '/repo/docketship'
const SHA = (n: number) => String(n).repeat(40).slice(0, 40)

/** A scratch dir named like done-check's (`<tmp>/<prefix>XXXXXX/wt`), last touched `ageMs` before NOW. */
function scratch(prefix: string, ageMs: number): { scratch: string; dir: string } {
  const root = tmpDir(prefix)
  const dir = path.join(root, 'wt')
  fs.mkdirSync(dir)
  const touched = new Date(NOW - ageMs)
  fs.utimesSync(root, touched, touched)
  return { scratch: root, dir }
}

const porcelain = (entries: Array<{ dir: string; sha: string }>): string =>
  [`worktree ${REPO}\nHEAD ${SHA(9)}\nbranch refs/heads/develop\n`, ...entries.map((e) => `worktree ${e.dir}\nHEAD ${e.sha}\ndetached\n`)].join('\n')

function harness(entries: Array<{ dir: string; sha: string }>, claimedShas: string[] = []) {
  const calls: string[][] = []
  const git: GitRunner = {
    run: async (args) => {
      calls.push(args)
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain(entries), stderr: '' }
      return { stdout: '', stderr: '' }
    },
    runSync: () => ({ stdout: '', stderr: '' }),
  }
  const warnings: string[] = []
  const deps = { git, now: () => NOW, claimed: async (sha: string) => claimedShas.includes(sha), warn: (m: string) => void warnings.push(m) }
  return { deps, calls, warnings }
}

const removals = (calls: string[][]) => calls.filter((c) => c[0] === 'worktree' && c[1] === 'remove').map((c) => c.slice(2))

describe('sweepDoneCheckWorktrees', () => {
  it('removes a stale done-check worktree with `worktree remove --force` and deletes its scratch dir', async () => {
    const old = scratch('done-check-at-', DONE_CHECK_STALE_MS + 60_000)
    const { deps, calls } = harness([{ dir: old.dir, sha: SHA(1) }])
    const result = await sweepDoneCheckWorktrees(deps, REPO)
    expect(removals(calls)).toEqual([['--force', old.dir]])
    expect(fs.existsSync(old.scratch)).toBe(false)
    expect(result.removed).toEqual([old.dir])
  })

  it('removes a stale PR-head worktree (`done-check-` prefix) the same way', async () => {
    const old = scratch('done-check-', DONE_CHECK_STALE_MS + 1)
    const { deps, calls } = harness([{ dir: old.dir, sha: SHA(2) }])
    await sweepDoneCheckWorktrees(deps, REPO)
    expect(removals(calls)).toEqual([['--force', old.dir]])
  })

  it('keeps a worktree younger than the longest run', async () => {
    const fresh = scratch('done-check-at-', DONE_CHECK_STALE_MS - 60_000)
    const { deps, calls } = harness([{ dir: fresh.dir, sha: SHA(3) }])
    const result = await sweepDoneCheckWorktrees(deps, REPO)
    expect(removals(calls)).toEqual([])
    expect(fs.existsSync(fresh.scratch)).toBe(true)
    expect(result.kept).toHaveLength(1)
  })

  it('keeps an old worktree whose merge sha another bridge still claims in the shared store', async () => {
    const claimed = scratch('done-check-at-', DONE_CHECK_STALE_MS * 3)
    const { deps, calls } = harness([{ dir: claimed.dir, sha: SHA(4) }], [SHA(4)])
    await sweepDoneCheckWorktrees(deps, REPO)
    expect(removals(calls)).toEqual([])
    expect(fs.existsSync(claimed.scratch)).toBe(true)
  })

  it('removes the stale ones and keeps the claimed one in the same sweep', async () => {
    const a = scratch('done-check-at-', DONE_CHECK_STALE_MS * 2)
    const b = scratch('done-check-at-', DONE_CHECK_STALE_MS * 2)
    const c = scratch('done-check-at-', DONE_CHECK_STALE_MS * 2)
    const { deps, calls } = harness([{ dir: a.dir, sha: SHA(5) }, { dir: b.dir, sha: SHA(5) }, { dir: c.dir, sha: SHA(6) }], [SHA(6)])
    await sweepDoneCheckWorktrees(deps, REPO)
    expect(removals(calls)).toEqual([['--force', a.dir], ['--force', b.dir]])
  })

  it('leaves a worktree that is not a done-check scratch worktree, however old', async () => {
    const other = tmpDir('story-LOOP-')
    const dir = path.join(other, 'wt')
    fs.mkdirSync(dir)
    const old = new Date(NOW - DONE_CHECK_STALE_MS * 10)
    fs.utimesSync(other, old, old)
    const { deps, calls } = harness([{ dir, sha: SHA(7) }, { dir: path.join(REPO, '.worktrees', 'done-check-notes'), sha: SHA(8) }])
    await sweepDoneCheckWorktrees(deps, REPO)
    expect(removals(calls)).toEqual([])
    expect(fs.existsSync(other)).toBe(true)
  })

  it('still deletes the scratch dir when `git worktree remove` fails, and warns', async () => {
    const old = scratch('done-check-at-', DONE_CHECK_STALE_MS + 1)
    const { deps, warnings } = harness([{ dir: old.dir, sha: SHA(1) }])
    deps.git.run = async (args) => {
      if (args[1] === 'list') return { stdout: porcelain([{ dir: old.dir, sha: SHA(1) }]), stderr: '' }
      throw new Error('fatal: not a working tree')
    }
    await sweepDoneCheckWorktrees(deps, REPO)
    expect(fs.existsSync(old.scratch)).toBe(false)
    expect(warnings.join('\n')).toContain('not a working tree')
  })
})
