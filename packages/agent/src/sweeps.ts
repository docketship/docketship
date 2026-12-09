// docketship#2365: the worktree sweeps the bridge runs on timers, run by each agent for its own machine. The rules are the bridge's (`src/launch/worktree-sweeps.ts`,
// `cleanupFinishedWorktrees`, `sweepDoneCheckWorktrees`), so the agent removes only what the bridge would: a clean worktree of a finished story under a tracked
// project's `.worktrees/` or T3's thread roots, and a stale `done-check-*` scratch worktree. A live thread's, dirty, unpushed (unless its PR merged), open-PR, open-issue, locked and
// detached worktree stays, and a project whose live threads cannot be read is skipped.
import { sweepDoneCheckWorktrees } from '../../../src/done-check/done-check-sweep.js'
import { sweepDoneCheckFluxStacks, type FluxStackSweepDeps } from '../../../src/done-check/done-check-flux-sweep.js'
import { errorMessage } from '../../../src/util/errors.js'
import type { GitRunner } from '../../../src/producer/common/git.js'
import type { PrInfo } from '../../../src/cli/commands/worktree-cleanup-cli.js'
import { createWorktreeCleanup, runDoneCheckSweepPass, runWorktreeSweepPass, type TrackedProject } from '../../../src/launch/worktree-sweeps.js'

/** The bridge's worktree sweep interval. */
export const WORKTREE_SWEEP_EVERY_MS = 10 * 60_000

export interface AgentSweepOptions {
  /** The tracked projects: registry checkouts with a GitHub tracker. Throws when the registry cannot be read. */
  projects(): TrackedProject[]
  git: GitRunner
  /** The GitHub reads and thread lists the judge needs; each is the bridge's own read. */
  cleanup: {
    listPrs(repo: string): Promise<PrInfo[]>
    closedIssues(repo: string): Promise<Set<number>>
    openIssues(repo: string): Promise<Set<number>>
    liveWorktrees(): string[]
    roots(projectDir: string): string[]
  }
  /** True when a run still holds the post-merge claim for this merge sha, so its scratch worktree stays. */
  claimed(sha: string): Promise<boolean>
  now(): number
  warn(message: string): void
  /** Milliseconds between worktree sweeps. 0 runs none on a timer (the caller drives `sweepWorktrees`). Default 10 minutes. */
  worktreeIntervalMs?: number
  /** docketship#4442: how to find and stop the flux stack of a gone done-check scratch dir. Absent: the done-check sweep stops no stacks. */
  fluxStacks?: FluxStackSweepDeps
  /** Run the done-check sweep once at start, as the bridge does. Default true. */
  doneCheckAtStart?: boolean
}

export interface AgentSweeps {
  /** One pass of the finished-story worktree sweep; one at a time, a call during a pass does nothing. */
  sweepWorktrees(): Promise<void>
  /** One pass of the stale done-check worktree sweep. */
  sweepDoneChecks(): Promise<void>
  stop(): void
}

/** Starts the sweeps: the done-check sweep once and the worktree sweep now and every interval, as the bridge does. Returns the handle that stops them. */
export function startAgentSweeps(options: AgentSweepOptions): AgentSweeps {
  const { warn } = options
  const cleanup = createWorktreeCleanup({ git: options.git, reads: options.cleanup, liveWorktrees: options.cleanup.liveWorktrees, roots: options.cleanup.roots, warn })
  let running = false
  const sweepWorktrees = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      await runWorktreeSweepPass({ projects: options.projects, cleanup, now: options.now, warn })
    } finally {
      running = false
    }
  }
  let doneChecksRunning = false
  const sweepDoneChecks = async (): Promise<void> => {
    if (doneChecksRunning) return
    doneChecksRunning = true
    try {
      await passDoneChecks()
    } finally {
      doneChecksRunning = false
    }
  }
  const passDoneChecks = async (): Promise<void> => {
    await runDoneCheckSweepPass({ projects: options.projects, sweep: (repoDir) => sweepDoneCheckWorktrees({ git: options.git, now: options.now, claimed: options.claimed, warn }, repoDir), warn })
    // After the worktree pass, so a stack whose scratch dir that pass just removed is stopped in the same sweep.
    if (options.fluxStacks === undefined) return
    try {
      const stopped = await sweepDoneCheckFluxStacks(options.fluxStacks)
      if (stopped.stoppedPids.length + stopped.removedContainers.length > 0) warn(`stopped flux stacks of gone done-check dirs: ${stopped.stoppedPids.length} processes, ${stopped.removedContainers.length} containers`)
    } catch (error: unknown) {
      warn(`done-check flux sweep failed: ${errorMessage(error)}`)
    }
  }
  const every = options.worktreeIntervalMs ?? WORKTREE_SWEEP_EVERY_MS
  let timer: ReturnType<typeof setInterval> | undefined
  if (every > 0) {
    timer = setInterval(() => {
      void sweepWorktrees()
      // docketship#4442: a leaked flux stack is two days old before anyone looks, so the stack sweep runs on the timer, not only at start.
      void sweepDoneChecks()
    }, every)
    timer.unref()
    void sweepWorktrees()
  }
  if (options.doneCheckAtStart !== false) void sweepDoneChecks()
  return { sweepWorktrees, sweepDoneChecks, stop: () => (timer === undefined ? undefined : clearInterval(timer)) }
}
