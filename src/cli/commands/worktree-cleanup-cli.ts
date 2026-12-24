// #654, #659. Wired as `docketship worktree-cleanup <repo dir> <owner/repo> [--root <dir>]... [--idle-days <n>] [--apply]`: removes the clean worktrees of
// finished stories under `<repo dir>/.worktrees/` and under each `--root` (T3 puts thread worktrees in `~/.t3/worktrees/<repo>/`).
// A dry run (no `--apply`) prints the removal list and removes nothing. The bridge also runs `cleanupFinishedWorktrees` itself on a timer,
// so a merged story's worktrees go without anyone typing the command (#1115).
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { storyNumberOfBranch } from '../../core/story-branch.js'
import { ports } from '../../ports/index.js'
import { defaultT3DbPath, queryLiveWorktreePaths, queryThreadWorktreePaths, withT3Db } from '../../t3/db.js'
import { nodeGitRunner, SLOW_GIT_TIMEOUT_MS, type GitRunner } from '../../launch/worktree.js'
import { errorMessage } from '../../util/errors.js'
const USAGE = 'usage: docketship worktree-cleanup <repo dir> <owner/repo> [--root <dir>]... [--idle-days <n>] [--apply]\n'
/** The checkout the picker runs from; a cleanup never touches it. */
const PICKER_LIVE = 'picker-live'
/** A worktree idle longer than this is removed even when its story is not finished (#1234). */
const DEFAULT_IDLE_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
const GH_LIMIT = '10000'
const GH_MAX_BUFFER = 64 * 1024 * 1024

export interface PrInfo {
  headRefName: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  headRefOid: string
}

export interface WorktreeCleanupIo {
  out(text: string): void
  err(text: string): void
  git?: GitRunner
  /** Every PR of the repo, any state. Default: `gh pr list --state all`. */
  listPrs?(repo: string): Promise<PrInfo[]>
  /** Numbers of the repo's closed issues. Default: `gh issue list --state closed`. */
  closedIssues?(repo: string): Promise<Set<number>>
  /** Numbers of the repo's open issues. Default: `gh issue list --state open`. A read that fails stops the cleanup with exit 1. */
  openIssues?(repo: string): Promise<Set<number>>
  /** Worktree paths of the unsettled T3 threads. Default: `readLiveWorktreePaths()` on T3's state db. */
  liveWorktrees?(): string[]
  /** Epoch milliseconds. Default: the ports clock. */
  now?(): number
}

/** Worktree paths of the T3 threads that are neither settled, archived nor deleted. Throws when the db is unreadable: a cleanup must not guess which threads are live. */
export function readLiveWorktreePaths(dbPath = defaultT3DbPath()): string[] {
  if (!existsSync(dbPath)) throw new Error(`T3 state db not found at ${dbPath}; cannot tell which threads are live`)
  const rows = withT3Db(dbPath, queryLiveWorktreePaths, { timeout: 1000 })
  return rows.flatMap((row) => (typeof row.worktree_path === 'string' ? [row.worktree_path] : []))
}

/** Every worktree path a T3 thread row names, settled or not. Empty when the db is missing or unreadable: a sweep may then skip only T3's roots. */
export function readThreadWorktreePaths(dbPath = defaultT3DbPath()): string[] {
  if (!existsSync(dbPath)) return []
  try {
    const rows = withT3Db(dbPath, queryThreadWorktreePaths, { timeout: 1000 })
    return rows.flatMap((row) => (typeof row.worktree_path === 'string' ? [row.worktree_path] : []))
  } catch {
    return []
  }
}

/**
 * The directories that hold a project's T3 thread worktrees: T3's convention (`~/.t3/worktrees/<project>`) plus the parent of every
 * worktree path a T3 thread names, so a project T3 named differently is still swept. A missing db costs only the convention.
 */
export function t3WorktreeRoots(projectDir: string, dbPath = defaultT3DbPath()): string[] {
  const roots = new Set([join(ports().env.home(), '.t3', 'worktrees', basename(projectDir))])
  for (const path of readThreadWorktreePaths(dbPath)) roots.add(dirname(path))
  return [...roots]
}

async function ghJson(args: string[]): Promise<unknown> {
  const { stdout } = await ports().github.run(args, { maxBuffer: GH_MAX_BUFFER })
  return JSON.parse(stdout)
}

async function ghListPrs(repo: string): Promise<PrInfo[]> {
  const rows = (await ghJson(['pr', 'list', '--repo', repo, '--state', 'all', '--limit', GH_LIMIT, '--json', 'headRefName,state,headRefOid'])) as PrInfo[]
  return rows
}

async function ghClosedIssues(repo: string): Promise<Set<number>> {
  const rows = (await ghJson(['issue', 'list', '--repo', repo, '--state', 'closed', '--limit', GH_LIMIT, '--json', 'number'])) as { number: number }[]
  return new Set(rows.map((row) => row.number))
}

async function ghOpenIssues(repo: string): Promise<Set<number>> {
  const rows = (await ghJson(['issue', 'list', '--repo', repo, '--state', 'open', '--limit', GH_LIMIT, '--json', 'number'])) as { number: number }[]
  return new Set(rows.map((row) => row.number))
}

interface Entry {
  dir: string
  branch: string | null
  locked: string | null
  prunable: boolean
}

function parseWorktrees(porcelain: string): Entry[] {
  return porcelain
    .split(/\n\n+/)
    .map((block) => block.split('\n'))
    .flatMap((lines) => {
      const dir = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length)
      if (dir === undefined) return []
      const branch = lines.find((l) => l.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? null
      const lock = lines.find((l) => l === 'locked' || l.startsWith('locked '))
      return [{ dir, branch, locked: lock === undefined ? null : lock.slice('locked'.length).trim() || 'no reason given', prunable: lines.some((l) => l.startsWith('prunable')) }]
    })
}

/**
 * The issue number a branch names, else null: `story/E615-654-title` (any prefix: `answer/`, `unblock/`), `story/288-2066-title` (a numeric epic, #361),
 * a bare `unblock/151-title`, and a `story/` branch that {@link storyNumberOfBranch} reads (`story/GETS-361-...`, `story/141-...`, docketship#364). A legacy ladder id under `unblock/` (`unblock/7-31-...`) is not a GitHub issue number.
 */
function issueOfBranch(branch: string): number | null {
  const match = /^[a-z]+\/E\d+-(\d+)-/.exec(branch) ?? /^story\/\d+-(\d+)-\D/.exec(branch) ?? /^(?!story\/)[a-z]+\/(\d+)-\D/.exec(branch)
  return match === null ? storyNumberOfBranch(branch) : Number(match[1])
}

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function firstLine(error: unknown): string {
  const text = errorMessage(error)
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? text
}

/** Why a worktree's story is finished, or null when it is not: an open PR on the branch wins over a merged or closed one, and a closed issue counts when no PR is open. */
function finishedReason(branch: string, prs: PrInfo[], closedIssues: Set<number>): string | null {
  if (prs.some((pr) => pr.state === 'OPEN')) return null
  if (prs.some((pr) => pr.state === 'MERGED')) return 'PR merged'
  if (prs.some((pr) => pr.state === 'CLOSED')) return 'PR closed'
  const issue = issueOfBranch(branch)
  return issue !== null && closedIssues.has(issue) ? `issue #${issue} closed` : null
}

/** True when HEAD holds a commit that no remote-tracking ref has and that no PR head on the branch contains. */
async function hasUnpushedCommits(git: GitRunner, dir: string, prs: PrInfo[]): Promise<boolean> {
  const missing = (await git.run(['rev-list', '-1', 'HEAD', '--not', '--remotes'], dir)).stdout.trim()
  if (missing === '') return false
  const head = (await git.run(['rev-parse', 'HEAD'], dir)).stdout.trim()
  for (const pr of prs) {
    if (pr.headRefOid === head) return false
    const contained = await git.run(['merge-base', '--is-ancestor', head, pr.headRefOid], dir).then(() => true, () => false)
    if (contained) return false
  }
  return true
}

/** Seconds since the epoch of the newest of HEAD's commit and HEAD's newest reflog entry, or null when neither reads. Never index or file mtimes: `git status` touches the index. */
async function lastActivitySeconds(git: GitRunner, dir: string): Promise<number | null> {
  const read = async (args: string[]): Promise<number | null> => {
    try {
      const n = Number((await git.run(args, dir)).stdout.trim())
      return Number.isFinite(n) && n > 0 ? n : null
    } catch {
      return null
    }
  }
  const times = [await read(['log', '-1', '--format=%ct']), await read(['log', '-g', '-1', '--format=%ct', 'HEAD'])]
  const known = times.filter((t): t is number => t !== null)
  return known.length === 0 ? null : Math.max(...known)
}

export interface WorktreeCleanupOptions {
  repoDir: string
  repo: string
  /** Extra worktree roots beside `<repoDir>/.worktrees/`, e.g. `t3WorktreeRoots(repoDir)`. */
  roots?: readonly string[]
  /** True removes the worktrees; false only lists them. */
  apply: boolean
  git: GitRunner
  /** Every PR of the repo, any state. */
  listPrs(repo: string): Promise<PrInfo[]>
  /** Numbers of the repo's closed issues. */
  closedIssues(repo: string): Promise<Set<number>>
  /** Numbers of the repo's open issues. A worktree whose story issue is open stays, since a PR that says `Refs` leaves the story open for a later thread. Throws when unreadable, so no open story's worktree is guessed removable. Absent: no open-issue check. */
  openIssues?(repo: string): Promise<Set<number>>
  /** Worktree paths of the unsettled T3 threads. Throws when they cannot be read, so no live worktree is guessed removable. */
  liveWorktrees(): string[]
  /** Days of idleness after which an unfinished worktree is removed too. Default `DEFAULT_IDLE_DAYS`. */
  idleDays?: number
  /** Epoch milliseconds. Default: the ports clock. */
  now?(): number
}

interface WorktreeCleanupOutcome {
  dir: string
  branch: string | null
  why: string
  outcome: 'removed' | 'would-remove' | 'kept'
}

export interface WorktreeCleanupResult {
  outcomes: WorktreeCleanupOutcome[]
  removed: number
  kept: number
  wouldRemove: number
}

/** The verdict and the removal for every worktree under `repoDir/.worktrees/` and `roots`; nothing is printed here. */
export async function cleanupFinishedWorktrees(options: WorktreeCleanupOptions): Promise<WorktreeCleanupResult> {
  const { git, repoDir, repo, apply } = options
  const idleDays = options.idleDays ?? DEFAULT_IDLE_DAYS
  const now = (options.now ?? (() => ports().clock.now()))()
  const live = new Set(options.liveWorktrees().map(realPath))
  const prs = await options.listPrs(repo)
  const closedIssues = await options.closedIssues(repo)
  const openIssues = (await options.openIssues?.(repo)) ?? new Set<number>()
  const prsByBranch = new Map<string, PrInfo[]>()
  for (const pr of prs) prsByBranch.set(pr.headRefName, [...(prsByBranch.get(pr.headRefName) ?? []), pr])

  const worktreeRoots = new Set([join(realPath(repoDir), '.worktrees'), ...(options.roots ?? []).map(realPath)])
  const entries = parseWorktrees((await git.run(['worktree', 'list', '--porcelain'], repoDir)).stdout)
  const result: WorktreeCleanupResult = { outcomes: [], removed: 0, kept: 0, wouldRemove: 0 }
  for (const entry of entries) {
    if (!worktreeRoots.has(dirname(realPath(entry.dir))) || basename(entry.dir) === PICKER_LIVE) continue
    const verdict = await judge(git, entry, { prs, prsByBranch, closedIssues, openIssues, live, idleDays, now })
    if (verdict.action === 'keep') {
      result.kept++
      result.outcomes.push({ dir: entry.dir, branch: entry.branch, why: verdict.why, outcome: 'kept' })
    } else if (!apply) {
      result.wouldRemove++
      result.outcomes.push({ dir: entry.dir, branch: entry.branch, why: verdict.why, outcome: 'would-remove' })
    } else {
      try {
        await git.run(['worktree', 'remove', entry.dir], repoDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
        result.removed++
        result.outcomes.push({ dir: entry.dir, branch: entry.branch, why: verdict.why, outcome: 'removed' })
      } catch (error) {
        result.kept++
        result.outcomes.push({ dir: entry.dir, branch: entry.branch, why: firstLine(error), outcome: 'kept' })
      }
    }
  }
  return result
}

export async function runWorktreeCleanup(argv: string[], io: WorktreeCleanupIo): Promise<number> {
  const positional: string[] = []
  const extraRoots: string[] = []
  let apply = false
  let idleDays: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === '--apply') apply = true
    else if (arg === '--idle-days') {
      const value = argv[++i]
      const days = value === undefined ? Number.NaN : Number(value)
      if (!Number.isFinite(days) || days < 0) {
        io.err(USAGE)
        return 2
      }
      idleDays = days
    } else if (arg === '--root') {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--')) {
        io.err(USAGE)
        return 2
      }
      extraRoots.push(value)
    } else if (arg.startsWith('--')) {
      io.err(USAGE)
      return 2
    } else positional.push(arg)
  }
  const [repoDir, repo, ...extra] = positional
  if (repoDir === undefined || repo === undefined || extra.length > 0) {
    io.err(USAGE)
    return 2
  }
  const git = io.git ?? nodeGitRunner()
  try {
    const result = await cleanupFinishedWorktrees({
      repoDir,
      repo,
      ...(extraRoots.length === 0 ? {} : { roots: extraRoots }),
      apply,
      ...(idleDays === undefined ? {} : { idleDays }),
      ...(io.now === undefined ? {} : { now: io.now }),
      git,
      listPrs: io.listPrs ?? ghListPrs,
      closedIssues: io.closedIssues ?? ghClosedIssues,
      openIssues: io.openIssues ?? ghOpenIssues,
      liveWorktrees: io.liveWorktrees ?? (() => readLiveWorktreePaths()),
    })
    for (const outcome of result.outcomes) {
      const label = `${outcome.branch ?? 'detached HEAD'}: ${outcome.why}`
      if (outcome.outcome === 'kept') io.out(`keep ${outcome.dir} (${label})\n`)
      else if (outcome.outcome === 'would-remove') io.out(`remove ${outcome.dir} (${label})\n`)
      else io.out(`removed ${outcome.dir} (${label})\n`)
    }
    io.out(apply ? `removed ${result.removed}, kept ${result.kept}\n` : `would remove ${result.wouldRemove}, keep ${result.kept}\n`)
    return 0
  } catch (error) {
    io.err(`${firstLine(error)}\n`)
    return 1
  }
}

interface JudgeInputs {
  prs: PrInfo[]
  prsByBranch: Map<string, PrInfo[]>
  closedIssues: Set<number>
  openIssues: Set<number>
  live: Set<string>
  idleDays: number
  now: number
}

/** Milliseconds since the last activity in `dir`; 0 when no time reads, so an unreadable worktree never counts as idle. */
async function idleMillis(git: GitRunner, dir: string, now: number): Promise<number> {
  const last = await lastActivitySeconds(git, dir)
  return last === null ? 0 : now - last * 1000
}

async function judge(git: GitRunner, entry: Entry, inputs: JudgeInputs): Promise<{ action: 'remove' | 'keep'; why: string }> {
  const { prs, prsByBranch, closedIssues, openIssues, live, idleDays, now } = inputs
  const keep = (why: string) => ({ action: 'keep' as const, why })
  if (entry.locked !== null) return keep(`locked: ${entry.locked}`)
  if (entry.prunable) return keep('directory missing')
  // #361: a detached HEAD (a review thread's `git checkout FETCH_HEAD`) names no branch, so it has no PR, issue or finished story; the guards and idleness decide.
  const { branch } = entry
  const branchPrs = branch === null ? [] : (prsByBranch.get(branch) ?? [])
  const finished = branch === null ? null : finishedReason(branch, branchPrs, closedIssues)
  const issue = branch === null ? null : issueOfBranch(branch)
  if (finished !== null && issue !== null && openIssues.has(issue)) return keep(`issue #${issue} still open`)
  if (live.has(realPath(entry.dir))) return keep('live thread')
  try {
    if ((await git.run(['status', '--porcelain'], entry.dir)).stdout.trim() !== '') return keep('uncommitted changes')
    // A detached HEAD counts as pushed when a PR's head is exactly that commit (a review thread checked out the PR head); no ancestry scan over every PR.
    const head = branch === null ? (await git.run(['rev-parse', 'HEAD'], entry.dir)).stdout.trim() : null
    const pushedPrs = branch === null ? prs.filter((pr) => pr.headRefOid === head) : branchPrs
    if (await hasUnpushedCommits(git, entry.dir, pushedPrs)) {
      // #5329: a merged story's leftover commits are most often the pre-rebase copy of what the PR pushed. `git worktree remove`
      // keeps `refs/heads/<branch>`, so the commits stay reachable and the worktree's files go.
      if (finished === 'PR merged') return { action: 'remove', why: `PR merged; unpushed commits stay on branch ${branch}` }
      // #361: the same holds for a closed story issue once the worktree has sat idle past the threshold.
      if (issue !== null && finished === `issue #${issue} closed` && (await idleMillis(git, entry.dir, now)) > idleDays * DAY_MS) {
        return { action: 'remove', why: `${finished}; unpushed commits stay on branch ${branch}` }
      }
      return keep('unpushed commits')
    }
    if (finished !== null) return { action: 'remove', why: finished }
    // #1234: not finished, but every guard passed; remove it when it has sat idle longer than the threshold (an open PR's branch is on GitHub).
    const idleMs = await idleMillis(git, entry.dir, now)
    if (idleMs > idleDays * DAY_MS) return { action: 'remove', why: `idle ${Math.floor(idleMs / DAY_MS)} days` }
  } catch (error) {
    return keep(firstLine(error))
  }
  return keep(branch === null ? `detached HEAD, idle under ${idleDays} days` : 'story not finished')
}

export function worktreeCleanupMain(argv: string[]): Promise<number> {
  return runWorktreeCleanup(argv, { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) })
}
