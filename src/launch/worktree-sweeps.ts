// docketship#2365: the worktree sweeps the bridge runs on timers, shared with the agent so each machine runs the same rules. `createWorktreeCleanup` builds the
// per-project judge (`cleanupFinishedWorktrees` with its guards: a live thread's, a dirty, an unpushed (unless its PR merged), an open-PR, an open-issue, a locked and a detached
// worktree stay, and only the project's `.worktrees/` and T3's thread roots are judged). The two pass functions walk the tracked projects.
import type { GitRunner } from '../producer/common/git.js'
import { cleanupFinishedWorktrees, type PrInfo } from '../cli/commands/worktree-cleanup-cli.js'
import { errorMessage } from '../util/errors.js'

export interface TrackedProject {
  dir: string
  repo: string
}

interface GhRunner {
  run(args: string[]): Promise<{ stdout: string }>
}

export interface CleanupSummary {
  removed: number
  kept: number
  removedWorktrees: Array<{ dir: string; branch: string | null; why: string }>
}

/** The GitHub reads the judge needs. */
export interface CleanupReads {
  listPrs(repo: string): Promise<PrInfo[]>
  closedIssues(repo: string): Promise<Set<number>>
  /** Throws when unreadable, which skips the project. */
  openIssues(repo: string): Promise<Set<number>>
}

/** The reads as `gh` answers them. */
export function ghCleanupReads(gh: GhRunner): CleanupReads {
  return {
    listPrs: (r) => json<PrInfo[]>(gh, ['pr', 'list', '--repo', r, '--state', 'all', '--limit', '10000', '--json', 'headRefName,state,headRefOid']),
    closedIssues: async (r) => new Set((await json<{ number: number }[]>(gh, ['issue', 'list', '--repo', r, '--state', 'closed', '--limit', '10000', '--json', 'number'])).map((row) => row.number)),
    openIssues: async (r) => new Set((await json<{ number: number }[]>(gh, ['issue', 'list', '--repo', r, '--state', 'open', '--limit', '10000', '--json', 'number'])).map((row) => row.number)),
  }
}

export interface WorktreeCleanupDeps {
  git: GitRunner
  reads: CleanupReads
  /** Worktree paths of the unsettled T3 threads; throws when unreadable, which skips the project. */
  liveWorktrees(): string[]
  /** The directories that hold the project's T3 thread worktrees. */
  roots(projectDir: string): string[]
  warn(message: string): void
}

const json = async <T>(gh: GhRunner, args: string[]): Promise<T> => JSON.parse((await gh.run(args)).stdout) as T

/** The per-project cleanup the bridge's worktree sweep calls: removes the finished stories' clean worktrees under `root`'s `.worktrees/` and T3's roots. */
export function createWorktreeCleanup(deps: WorktreeCleanupDeps): (root: string, repo: string) => Promise<CleanupSummary> {
  const { reads } = deps
  return async (root, repo) => {
    const swept = await cleanupFinishedWorktrees({
      repoDir: root,
      repo,
      roots: deps.roots(root),
      apply: true,
      git: deps.git,
      listPrs: reads.listPrs,
      // A read that fails keeps every worktree whose only finished signal is a closed issue; a merged PR still removes.
      closedIssues: async (r) => {
        try {
          return await reads.closedIssues(r)
        } catch (error: unknown) {
          deps.warn(`worktree sweep: closed issues of ${r} not read, keeping issue-closed worktrees: ${errorMessage(error)}`)
          return new Set<number>()
        }
      },
      // A story whose PR said `Refs` stays open and a later thread resumes in its worktree; a read that fails skips the project rather than guess which stories are open.
      openIssues: reads.openIssues,
      liveWorktrees: deps.liveWorktrees,
    })
    return { removed: swept.removed, kept: swept.kept, removedWorktrees: swept.outcomes.filter((outcome) => outcome.outcome === 'removed') }
  }
}

export interface WorktreeSweepPassDeps {
  projects(): TrackedProject[]
  cleanup(root: string, repo: string): Promise<{ removed: number; removedWorktrees?: ReadonlyArray<{ dir: string; branch: string | null; why: string }> | undefined }>
  now(): number
  warn(message: string): void
}

/** One pass over every tracked project; a project that fails is logged and the pass goes on. */
export async function runWorktreeSweepPass(deps: WorktreeSweepPassDeps): Promise<void> {
  let projects: TrackedProject[]
  try {
    projects = deps.projects()
  } catch (error: unknown) {
    deps.warn(`worktree sweep skipped, registry unreadable: ${errorMessage(error)}`)
    return
  }
  for (const { dir, repo } of projects) {
    try {
      const result = await deps.cleanup(dir, repo)
      if (result.removed > 0) deps.warn(`removed finished worktrees in ${dir}: ${result.removed}`)
      // A thread that resumes in a removed folder fails with "workspace folder no longer exists"; this line says which sweep removed it, and when.
      for (const removed of result.removedWorktrees ?? []) deps.warn(`${new Date(deps.now()).toISOString()} worktree sweep removed ${removed.dir} (${removed.branch ?? 'detached HEAD'}: ${removed.why})`)
    } catch (error: unknown) {
      deps.warn(`worktree sweep failed in ${dir}: ${errorMessage(error)}`)
    }
  }
}

export interface DoneCheckSweepPassDeps {
  projects(): TrackedProject[]
  sweep(repoDir: string): Promise<{ removed: readonly string[] }>
  warn(message: string): void
}

/** One pass of the stale done-check worktree sweep over every tracked project. */
export async function runDoneCheckSweepPass(deps: DoneCheckSweepPassDeps): Promise<void> {
  let projects: TrackedProject[]
  try {
    projects = deps.projects()
  } catch (error: unknown) {
    deps.warn(`done-check sweep skipped, registry unreadable: ${errorMessage(error)}`)
    return
  }
  for (const { dir } of projects) {
    try {
      const swept = await deps.sweep(dir)
      if (swept.removed.length > 0) deps.warn(`removed stale done-check worktrees in ${dir}: ${swept.removed.length}`)
    } catch (error: unknown) {
      deps.warn(`done-check sweep failed in ${dir}: ${errorMessage(error)}`)
    }
  }
}
