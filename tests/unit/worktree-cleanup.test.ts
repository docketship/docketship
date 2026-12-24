import { describe, expect, it } from 'vitest'
import { cleanupFinishedWorktrees, type PrInfo, type WorktreeCleanupOptions } from '../../src/cli/commands/worktree-cleanup-cli.js'
import type { GitRunner } from '../../src/launch/worktree.js'

// docketship#361: a detached-HEAD worktree and a numeric-epic story branch were kept forever. A scripted git runner stands in for `git`.
const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 23)
const REPO = '/repo'

interface FakeWorktree {
  name: string
  /** `null` is a detached HEAD. */
  branch: string | null
  head?: string
  locked?: string
  dirty?: boolean
  /** True when HEAD is on no remote-tracking ref. */
  unpushed?: boolean
  /** Days since the worktree's last commit and reflog entry. Default 30. */
  idleDays?: number
}

const dirOf = (wt: FakeWorktree): string => `${REPO}/.worktrees/${wt.name}`

function porcelain(worktrees: FakeWorktree[]): string {
  const main = `worktree ${REPO}\nHEAD 0000000\nbranch refs/heads/main\n`
  const linked = worktrees.map((wt) => {
    const lines = [`worktree ${dirOf(wt)}`, `HEAD ${wt.head ?? 'aaaaaaa'}`, wt.branch === null ? 'detached' : `branch refs/heads/${wt.branch}`]
    if (wt.locked !== undefined) lines.push(`locked ${wt.locked}`)
    return `${lines.join('\n')}\n`
  })
  return [main, ...linked].join('\n')
}

function fakeRepo(worktrees: FakeWorktree[]): { git: GitRunner; removed: string[]; calls: string[][] } {
  const removed: string[] = []
  const calls: string[][] = []
  const byDir = new Map(worktrees.map((wt) => [dirOf(wt), wt]))
  const git: GitRunner = {
    runSync() {
      throw new Error('this fake scripts run() only')
    },
    async run(args, cwd) {
      calls.push(args)
      const wt = byDir.get(cwd)
      const ok = (stdout = '') => ({ stdout, stderr: '' })
      const verb = args.join(' ')
      if (verb === 'worktree list --porcelain') return ok(porcelain(worktrees))
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removed.push(args[2] as string)
        return ok()
      }
      if (wt === undefined) throw new Error(`unscripted git ${verb} in ${cwd}`)
      if (verb === 'status --porcelain') return ok(wt.dirty === true ? ' M file.ts\n' : '')
      if (verb === 'rev-list -1 HEAD --not --remotes') return ok(wt.unpushed === true ? `${wt.head ?? 'aaaaaaa'}\n` : '')
      if (verb === 'rev-parse HEAD') return ok(`${wt.head ?? 'aaaaaaa'}\n`)
      if (args[0] === 'merge-base') throw new Error('not an ancestor')
      if (args[0] === 'log') return ok(`${Math.floor((NOW - (wt.idleDays ?? 30) * DAY_MS) / 1000)}\n`)
      throw new Error(`unscripted git ${verb} in ${cwd}`)
    },
  }
  return { git, removed, calls }
}

function options(git: GitRunner, extra: { prs?: PrInfo[]; closed?: number[]; open?: number[]; live?: string[]; idleDays?: number } = {}): WorktreeCleanupOptions {
  return {
    repoDir: REPO,
    repo: 'o/r',
    apply: true,
    git,
    listPrs: async () => extra.prs ?? [],
    closedIssues: async () => new Set(extra.closed ?? []),
    openIssues: async () => new Set(extra.open ?? []),
    liveWorktrees: () => extra.live ?? [],
    now: () => NOW,
    ...(extra.idleDays === undefined ? {} : { idleDays: extra.idleDays }),
  }
}

describe('detached-HEAD worktrees', () => {
  it('removes a clean, unlocked, non-live detached worktree idle longer than idleDays, whose HEAD is a PR head', async () => {
    const wt: FakeWorktree = { name: 'review-1', branch: null, head: 'cafe123', unpushed: true, idleDays: 8 }
    const { git, removed } = fakeRepo([wt])
    const prs: PrInfo[] = [{ headRefName: 'story/E1-1-x', state: 'OPEN', headRefOid: 'cafe123' }]
    const result = await cleanupFinishedWorktrees(options(git, { prs }))

    expect(result.outcomes).toEqual([{ dir: dirOf(wt), branch: null, why: 'idle 8 days', outcome: 'removed' }])
    expect(removed).toEqual([dirOf(wt)])
  })

  it('removes a clean detached worktree whose commit is on a remote-tracking ref', async () => {
    const wt: FakeWorktree = { name: 'review-2', branch: null, idleDays: 10 }
    const { git, removed } = fakeRepo([wt])
    const result = await cleanupFinishedWorktrees(options(git))

    expect(result.outcomes[0]).toMatchObject({ branch: null, why: 'idle 10 days', outcome: 'removed' })
    expect(removed).toEqual([dirOf(wt)])
  })

  it('keeps a detached worktree with uncommitted changes, a live thread, a lock, or a commit no PR and no remote ref holds', async () => {
    const dirty: FakeWorktree = { name: 'd-dirty', branch: null, dirty: true }
    const live: FakeWorktree = { name: 'd-live', branch: null }
    const locked: FakeWorktree = { name: 'd-locked', branch: null, locked: 'busy' }
    const local: FakeWorktree = { name: 'd-local', branch: null, unpushed: true, head: 'beef456' }
    const { git, removed } = fakeRepo([dirty, live, locked, local])
    const result = await cleanupFinishedWorktrees(options(git, { live: [dirOf(live)] }))

    const why = Object.fromEntries(result.outcomes.map((o) => [o.dir.split('/').pop(), o.why]))
    expect(why).toEqual({ 'd-dirty': 'uncommitted changes', 'd-live': 'live thread', 'd-locked': 'locked: busy', 'd-local': 'unpushed commits' })
    expect(removed).toEqual([])
  })

  it('keeps a detached worktree idle less than idleDays and says so', async () => {
    const wt: FakeWorktree = { name: 'review-3', branch: null, idleDays: 3 }
    const { git, removed } = fakeRepo([wt])
    const result = await cleanupFinishedWorktrees(options(git))

    expect(result.outcomes).toEqual([{ dir: dirOf(wt), branch: null, why: 'detached HEAD, idle under 7 days', outcome: 'kept' }])
    expect(removed).toEqual([])
  })
})

describe('numeric-epic story branches', () => {
  it('reads story/288-2066-foo as issue 2066 and removes a clean, non-live worktree whose issue is closed and idle longer than idleDays, keeping the branch', async () => {
    const wt: FakeWorktree = { name: '288-2066-foo', branch: 'story/288-2066-foo', unpushed: true, idleDays: 9 }
    const { git, removed, calls } = fakeRepo([wt])
    const result = await cleanupFinishedWorktrees(options(git, { closed: [2066] }))

    expect(result.outcomes[0]).toMatchObject({ branch: 'story/288-2066-foo', outcome: 'removed' })
    expect(result.outcomes[0]?.why).toContain('issue #2066 closed')
    expect(removed).toEqual([dirOf(wt)])
    expect(calls.some((args) => args[0] === 'branch' || args[0] === 'update-ref')).toBe(false)
  })

  it('removes a pushed worktree of a closed numeric-epic story without waiting out idleDays', async () => {
    const wt: FakeWorktree = { name: '288-2067-bar', branch: 'story/288-2067-bar', idleDays: 1 }
    const { git, removed } = fakeRepo([wt])
    const result = await cleanupFinishedWorktrees(options(git, { closed: [2067] }))

    expect(result.outcomes[0]).toMatchObject({ why: 'issue #2067 closed', outcome: 'removed' })
    expect(removed).toEqual([dirOf(wt)])
  })

  it('keeps a closed-issue worktree with unpushed commits while it is idle less than idleDays', async () => {
    const wt: FakeWorktree = { name: '288-2068-baz', branch: 'story/288-2068-baz', unpushed: true, idleDays: 2 }
    const { git, removed } = fakeRepo([wt])
    const result = await cleanupFinishedWorktrees(options(git, { closed: [2068] }))

    expect(result.outcomes[0]).toMatchObject({ why: 'unpushed commits', outcome: 'kept' })
    expect(removed).toEqual([])
  })

  it('keeps a dirty or live closed-issue worktree, and one whose issue is still open', async () => {
    const dirty: FakeWorktree = { name: '288-2069-dirty', branch: 'story/288-2069-dirty', dirty: true, idleDays: 30 }
    const live: FakeWorktree = { name: '288-2070-live', branch: 'story/288-2070-live', idleDays: 30 }
    const open: FakeWorktree = { name: '288-2071-open', branch: 'story/288-2071-open', idleDays: 30 }
    const { git, removed } = fakeRepo([dirty, live, open])
    const result = await cleanupFinishedWorktrees(options(git, { closed: [2069, 2070, 2071], open: [2071], live: [dirOf(live)] }))

    const why = Object.fromEntries(result.outcomes.map((o) => [o.branch, o.why]))
    expect(why).toEqual({
      'story/288-2069-dirty': 'uncommitted changes',
      'story/288-2070-live': 'live thread',
      'story/288-2071-open': 'issue #2071 still open',
    })
    expect(removed).toEqual([])
  })
})

// docketship#364: story/GETS-361-... and story/141-... branches named no issue, so closed-story worktrees stayed on disk.
describe('KEY-N and bare-number story branches', () => {
  it('removes a clean, non-live worktree on story/GETS-361-foo whose issue 361 is closed', async () => {
    const wt: FakeWorktree = { name: 'gets-361-foo', branch: 'story/GETS-361-foo', idleDays: 1 }
    const { git, removed } = fakeRepo([wt])
    const result = await cleanupFinishedWorktrees(options(git, { closed: [361] }))

    expect(result.outcomes[0]).toMatchObject({ branch: 'story/GETS-361-foo', why: 'issue #361 closed', outcome: 'removed' })
    expect(removed).toEqual([dirOf(wt)])
  })

  it('removes a clean, non-live worktree on story/141-foo whose issue 141 is closed', async () => {
    const wt: FakeWorktree = { name: '141-foo', branch: 'story/141-foo', idleDays: 1 }
    const { git, removed } = fakeRepo([wt])
    const result = await cleanupFinishedWorktrees(options(git, { closed: [141] }))

    expect(result.outcomes[0]).toMatchObject({ branch: 'story/141-foo', why: 'issue #141 closed', outcome: 'removed' })
    expect(removed).toEqual([dirOf(wt)])
  })

  it('keeps a recently active KEY-N or bare-number story worktree whose issue is not closed', async () => {
    const key: FakeWorktree = { name: 'gets-362-open', branch: 'story/GETS-362-open', idleDays: 1 }
    const bare: FakeWorktree = { name: '142-open', branch: 'story/142-open', idleDays: 1 }
    const { git, removed } = fakeRepo([key, bare])
    const result = await cleanupFinishedWorktrees(options(git, { closed: [361, 141] }))

    expect(result.outcomes.map((o) => o.outcome)).toEqual(['kept', 'kept'])
    expect(removed).toEqual([])
  })
})
