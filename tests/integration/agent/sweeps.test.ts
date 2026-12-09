// docketship#2365: each agent runs the bridge's worktree sweep and stale done-check worktree sweep for its own machine. The git runner is injected and every
// directory is a temp dir; no real git runs and no gh runs.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { startAgentSweeps } from '../../../packages/agent/src/index.js'
import { DONE_CHECK_STALE_MS } from '../../../src/done-check/done-check-sweep.js'
import type { GitRunner } from '../../../src/producer/common/git.js'
import { intentClaimed, INTENT_FRESH_MS } from '../../../packages/agent/src/sweeps-live.js'
import { tmpDir } from '../../helpers/tmp.js'

const NOW = Date.parse('2026-11-07T12:00:00Z')
const SHA = (n: number): string => String(n).repeat(40).slice(0, 40)

interface Wt {
  name: string
  branch: string | null
  dirty?: boolean
}

function setup(worktrees: Wt[], opts: { live?: string[]; prs?: Array<{ headRefName: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; headRefOid: string }>; scratchAgeMs?: number; claimed?: string[] } = {}) {
  const repoDir = tmpDir('agent-sweep-repo-')
  const outside = tmpDir('agent-sweep-outside-')
  const root = path.join(repoDir, '.worktrees')
  fs.mkdirSync(root)
  const dirOf = (w: Wt): string => (w.name.startsWith('outside-') ? path.join(outside, w.name) : path.join(root, w.name))
  for (const w of worktrees) fs.mkdirSync(dirOf(w))
  const scratchRoot = tmpDir('done-check-at-')
  fs.mkdirSync(path.join(scratchRoot, 'wt'))
  const touched = new Date(NOW - (opts.scratchAgeMs ?? DONE_CHECK_STALE_MS + 60_000))
  fs.utimesSync(scratchRoot, touched, touched)
  const calls: Array<{ args: string[]; cwd: string }> = []
  const porcelain = [
    `worktree ${repoDir}\nHEAD ${SHA(9)}\nbranch refs/heads/develop\n`,
    ...worktrees.map((w) => `worktree ${dirOf(w)}\nHEAD ${SHA(1)}\n${w.branch === null ? 'detached' : `branch refs/heads/${w.branch}`}\n`),
    `worktree ${path.join(scratchRoot, 'wt')}\nHEAD ${SHA(7)}\ndetached\n`,
  ].join('\n')
  const git: GitRunner = {
    run: async (args, cwd) => {
      calls.push({ args, cwd })
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' }
      if (args[0] === 'status') return { stdout: worktrees.find((w) => dirOf(w) === cwd)?.dirty === true ? ' M file.ts\n' : '', stderr: '' }
      return { stdout: '', stderr: '' }
    },
    runSync: () => ({ stdout: '', stderr: '' }),
  }
  const warnings: string[] = []
  const handle = startAgentSweeps({
    projects: () => [{ dir: repoDir, repo: 'acme/app' }],
    git,
    cleanup: { listPrs: async () => opts.prs ?? [], closedIssues: async () => new Set<number>(), openIssues: async () => new Set<number>(), liveWorktrees: () => (opts.live ?? []).map((n) => path.join(root, n)), roots: () => [] },
    claimed: async (sha) => (opts.claimed ?? []).includes(sha),
    now: () => NOW,
    warn: (m) => void warnings.push(m),
    worktreeIntervalMs: 0,
    doneCheckAtStart: false,
  })
  const removed = () => calls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'remove').map((c) => c.args.slice(2))
  return { handle, removed, dirOf, warnings, scratch: path.join(scratchRoot, 'wt'), scratchRoot }
}

const merged = (branch: string) => ({ headRefName: branch, state: 'MERGED' as const, headRefOid: SHA(1) })

describe('startAgentSweeps', () => {
  it('removes the clean worktree of a merged story and keeps a live, a dirty, an open-PR, a detached and an out-of-root worktree', async () => {
    const wts: Wt[] = [
      { name: 'done', branch: 'story/1-done' },
      { name: 'live', branch: 'story/2-live' },
      { name: 'dirty', branch: 'story/3-dirty', dirty: true },
      { name: 'open', branch: 'story/4-open' },
      { name: 'detached', branch: null },
      { name: 'outside-done', branch: 'story/5-outside' },
    ]
    const prs = [merged('story/1-done'), merged('story/2-live'), merged('story/3-dirty'), { headRefName: 'story/4-open', state: 'OPEN' as const, headRefOid: SHA(1) }, merged('story/5-outside')]
    const t = setup(wts, { live: ['live'], prs })
    await t.handle.sweepWorktrees()
    expect(t.removed()).toEqual([[t.dirOf(wts[0] as Wt)]])
    t.handle.stop()
  })

  it('removes a stale done-check worktree and its scratch dir, and keeps one whose merge sha is claimed or whose scratch dir is young', async () => {
    const stale = setup([])
    await stale.handle.sweepDoneChecks()
    expect(stale.removed()).toEqual([['--force', stale.scratch]])
    expect(fs.existsSync(stale.scratchRoot)).toBe(false)
    stale.handle.stop()

    const claimed = setup([], { claimed: [SHA(7)] })
    await claimed.handle.sweepDoneChecks()
    expect(claimed.removed()).toEqual([])
    expect(fs.existsSync(claimed.scratchRoot)).toBe(true)
    claimed.handle.stop()

    const young = setup([], { scratchAgeMs: 60_000 })
    await young.handle.sweepDoneChecks()
    expect(young.removed()).toEqual([])
    young.handle.stop()
  })

  it('skips a project and warns when the live-thread list cannot be read, removing nothing', async () => {
    const t = setup([{ name: 'done', branch: 'story/1-done' }], { prs: [merged('story/1-done')] })
    t.handle.stop()
    const repoDir = tmpDir('agent-sweep-unread-')
    const warnings: string[] = []
    const calls: string[][] = []
    const git: GitRunner = { run: async (args) => (calls.push(args), { stdout: `worktree ${repoDir}\nHEAD ${SHA(9)}\nbranch refs/heads/develop\n`, stderr: '' }), runSync: () => ({ stdout: '', stderr: '' }) }
    const handle = startAgentSweeps({
      projects: () => [{ dir: repoDir, repo: 'acme/app' }],
      git,
      cleanup: { listPrs: async () => [], closedIssues: async () => new Set<number>(), openIssues: async () => new Set<number>(), liveWorktrees: () => { throw new Error('T3 state db not found') }, roots: () => [] },
      claimed: async () => false,
      now: () => NOW,
      warn: (m) => void warnings.push(m),
      worktreeIntervalMs: 0,
      doneCheckAtStart: false,
    })
    await handle.sweepWorktrees()
    expect(warnings.join('\n')).toContain('worktree sweep failed')
    expect(calls.filter((c) => c[1] === 'remove')).toEqual([])
    handle.stop()
  })
  it('stops the flux stack of a gone done-check scratch dir in the done-check sweep, after the worktree pass, and not when no stack deps are given', async () => {
    const gone = path.join(tmpDir('gone-'), 'done-check-Gone42', 'wt')
    const repoDir = tmpDir('agent-sweep-stack-')
    const calls: string[] = []
    const git: GitRunner = { run: async (args) => (calls.push(`git ${args[0]}`), { stdout: `worktree ${repoDir}\nHEAD ${SHA(9)}\nbranch refs/heads/develop\n`, stderr: '' }), runSync: () => ({ stdout: '', stderr: '' }) }
    const terminated: number[] = []
    const removed: string[] = []
    const warnings: string[] = []
    const fluxStacks = {
      run: async (file: string, args: readonly string[]) => {
        calls.push(file)
        if (file === 'ps') return { stdout: `  4242      1   4242 ${gone}/.venv/bin/python -m uvicorn app.main:app\n` }
        if (args[0] === 'ps') return { stdout: `c0ffee\t${gone}\n` }
        removed.push(args.join(' '))
        return { stdout: '' }
      },
      terminate: (pid: number) => void terminated.push(pid),
      pathExists: (p: string) => fs.existsSync(p),
      warn: (m: string) => void warnings.push(m),
    }
    const base = { projects: () => [{ dir: repoDir, repo: 'acme/app' }], git, cleanup: { listPrs: async () => [], closedIssues: async () => new Set<number>(), openIssues: async () => new Set<number>(), liveWorktrees: () => [], roots: () => [] }, claimed: async () => false, now: () => NOW, warn: (m: string) => void warnings.push(m), worktreeIntervalMs: 0, doneCheckAtStart: false }
    const without = startAgentSweeps(base)
    await without.sweepDoneChecks()
    expect(terminated).toEqual([])
    const handle = startAgentSweeps({ ...base, fluxStacks })
    await handle.sweepDoneChecks()
    expect(terminated).toEqual([4242])
    expect(removed).toEqual(['rm -fv c0ffee'])
    expect(calls.indexOf('git')).toBeLessThan(calls.indexOf('ps'))
    expect(warnings.join('\n')).toContain('1 processes, 1 containers')
    handle.stop()
    without.stop()
  })
})

describe('intentClaimed', () => {
  const at = (ageMs: number): string => new Date(NOW - ageMs).toISOString()
  it('counts a fresh post-merge intent for the sha as a claim, and an old one, another sha or another rule as none', () => {
    const rec = (rule: string, key: string, ageMs: number) => ({ rule, key, at: at(ageMs) }) as Parameters<typeof intentClaimed>[0][number]
    expect(intentClaimed([rec('post-merge-intent', SHA(7), 60_000)], SHA(7), NOW)).toBe(true)
    expect(intentClaimed([rec('post-merge-intent', SHA(7), INTENT_FRESH_MS + 1)], SHA(7), NOW)).toBe(false)
    expect(intentClaimed([rec('post-merge-intent', SHA(6), 60_000)], SHA(7), NOW)).toBe(false)
    expect(intentClaimed([rec('post-merge', SHA(7), 60_000)], SHA(7), NOW)).toBe(false)
  })
})
