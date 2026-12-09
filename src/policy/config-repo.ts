import { basename, dirname } from 'node:path'
import { GitCommandError, nodeGitRunner, SLOW_GIT_TIMEOUT_MS, type GitRunner } from '../producer/common/git.js'

/** VIEWS-8 (#373): the default config's clone could not rebase onto its upstream. `message` is git's own, and the rebase is aborted so the work tree is clean. */
export class ConfigRepoConflictError extends Error {
  override name = 'ConfigRepoConflictError'
}

/**
 * VIEWS-8 (#373): brings the clone holding the default config up to its upstream with `git pull --rebase`, so the commit that follows pushes as a fast-forward.
 * Call it before the file is read or written. A clone outside a git work tree, or on a branch with no upstream, is left alone.
 * A rebase that stops on a conflict is aborted and throws `ConfigRepoConflictError` carrying git's message; any other pull failure rethrows unchanged.
 */
export async function syncDefaultConfig(path: string, git: GitRunner = nodeGitRunner()): Promise<void> {
  const cwd = dirname(path)
  try {
    await git.run(['rev-parse', '--is-inside-work-tree'], cwd)
  } catch (error) {
    if (error instanceof GitCommandError) return
    throw error
  }
  if (!(await hasUpstream(git, cwd))) return
  await pullRebase(git, cwd)
}

async function pullRebase(git: GitRunner, cwd: string): Promise<void> {
  try {
    await git.run(['pull', '--rebase'], cwd, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error
    if (!(await abortRebase(git, cwd))) throw error
    throw new ConfigRepoConflictError([error.stdout.trim(), error.message].filter((part) => part !== '').join('\n'))
  }
}

/** VIEWS-436 (#436): git's wording when a push loses to another push (`! [rejected] ... (non-fast-forward)` or `(fetch first)`). */
const PUSH_RACE = /rejected|non-fast-forward|fetch first/i

/** `true` when a rebase was in progress and is now aborted; `false` when `git rebase --abort` found none. */
async function abortRebase(git: GitRunner, cwd: string): Promise<boolean> {
  try {
    await git.run(['rebase', '--abort'], cwd)
    return true
  } catch (error) {
    if (error instanceof GitCommandError) return false
    throw error
  }
}

/**
 * VIEWS-5 (#353): commits the default config file in the git work tree that holds it (git runs in the file's own directory), then pushes when the branch has an upstream,
 * so a second bridge can pull the change. A push another bridge beat is retried once after `git pull --rebase` (VIEWS-436). A file outside a git work tree is left as written (nothing to commit to).
 * Resolves `true` when a commit was made, `false` when there was nothing to commit to or no change to commit.
 */
export async function commitDefaultConfig(path: string, message: string, git: GitRunner = nodeGitRunner()): Promise<boolean> {
  const cwd = dirname(path)
  try {
    await git.run(['rev-parse', '--is-inside-work-tree'], cwd)
  } catch (error) {
    if (error instanceof GitCommandError) return false
    throw error
  }
  const file = basename(path)
  await git.run(['add', '--', file], cwd)
  if ((await git.run(['status', '--porcelain', '--', file], cwd)).stdout.trim() === '') return false
  await git.run(['commit', '-m', message, '--', file], cwd)
  if (await hasUpstream(git, cwd)) await pushWithRetry(git, cwd)
  return true
}

/**
 * VIEWS-436 (#436): pushes, and when another bridge's push landed after our `syncDefaultConfig`, runs `git pull --rebase` and pushes once more.
 * A second rejection or any other push failure rethrows git's error; a conflict in the retry's rebase throws `ConfigRepoConflictError`.
 */
async function pushWithRetry(git: GitRunner, cwd: string): Promise<void> {
  try {
    await git.run(['push'], cwd, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
  } catch (error) {
    if (!(error instanceof GitCommandError) || !PUSH_RACE.test(error.stderr)) throw error
    await pullRebase(git, cwd)
    await git.run(['push'], cwd, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
  }
}

async function hasUpstream(git: GitRunner, cwd: string): Promise<boolean> {
  try {
    await git.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], cwd)
    return true
  } catch (error) {
    if (error instanceof GitCommandError) return false
    throw error
  }
}
