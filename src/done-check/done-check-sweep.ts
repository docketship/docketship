// docketship#1690: a bridge killed mid-run leaves its `done-check` scratch worktrees (`<tmp>/done-check-XXXXXX/wt`, `<tmp>/done-check-at-XXXXXX/wt`)
// registered in the project repo, and no live process is left to remove them (#1687 cleans up on every exit path a live process reaches). The bridge
// start sweeps them: a registered worktree whose scratch dir is older than the longest run, and whose merge sha no bridge claims, goes.
import { rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { SLOW_GIT_TIMEOUT_MS, type GitRunner } from '../producer/common/git.js'
import { errorMessage } from '../util/errors.js'

/** A scratch dir untouched this long belongs to no live run: git steps take up to 10 minutes each, `cmd:` items 10 each, and the claim lease covers a post-merge run past this. */
export const DONE_CHECK_STALE_MS = 60 * 60_000

const SCRATCH_RE = /^done-check-(at-)?[A-Za-z0-9]+$/

interface DoneCheckSweepDeps {
  git: GitRunner
  now(): number
  /** True when a bridge holds the in-flight post-merge claim for this merge sha. */
  claimed(sha: string): Promise<boolean>
  warn(message: string): void
}

interface DoneCheckSweepResult {
  /** The worktree dirs removed. */
  removed: string[]
  kept: Array<{ dir: string; why: string }>
}

interface Registered {
  dir: string
  sha: string
}

function parseWorktrees(porcelain: string): Registered[] {
  return porcelain.split('\n\n').flatMap((block) => {
    const lines = block.split('\n')
    const dir = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length)
    const sha = lines.find((l) => l.startsWith('HEAD '))?.slice('HEAD '.length)
    return dir === undefined || sha === undefined ? [] : [{ dir, sha }]
  })
}

/** The scratch dir that holds a done-check worktree at `dir`, or null when `dir` is not one. */
function scratchOf(dir: string): string | null {
  const scratch = path.dirname(dir)
  return path.basename(dir) === 'wt' && SCRATCH_RE.test(path.basename(scratch)) ? scratch : null
}

/** Removes the stale `done-check-*` worktrees registered in the git checkout `repoDir`, and their scratch dirs. */
export async function sweepDoneCheckWorktrees(deps: DoneCheckSweepDeps, repoDir: string): Promise<DoneCheckSweepResult> {
  const result: DoneCheckSweepResult = { removed: [], kept: [] }
  const listed = await deps.git.run(['worktree', 'list', '--porcelain'], repoDir)
  for (const { dir, sha } of parseWorktrees(listed.stdout)) {
    const scratch = scratchOf(dir)
    if (scratch === null) continue
    let touched: number
    try {
      touched = statSync(scratch).mtimeMs
    } catch {
      touched = Number.NEGATIVE_INFINITY
    }
    if (deps.now() - touched < DONE_CHECK_STALE_MS) {
      result.kept.push({ dir, why: 'younger than the longest run' })
      continue
    }
    if (await deps.claimed(sha)) {
      result.kept.push({ dir, why: `${sha.slice(0, 7)} is claimed in the shared store` })
      continue
    }
    try {
      await deps.git.run(['worktree', 'remove', '--force', dir], repoDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
    } catch (error) {
      deps.warn(`done-check sweep: git worktree remove ${dir} failed: ${errorMessage(error)}`)
    }
    rmSync(scratch, { recursive: true, force: true })
    result.removed.push(dir)
  }
  return result
}
