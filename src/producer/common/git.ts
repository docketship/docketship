import { ports, RunError, type RunOptions } from '../../ports/index.ts';

interface GitRunOptions {
  timeoutMs?: number;
  /** Written to git's stdin (`check-ignore --stdin -z`). Absent: stdin is empty. */
  input?: string;
  /** docketship#2559: aborting kills git and what it started; the call then throws a `GitCommandError` that says it was aborted. */
  signal?: AbortSignal;
}

interface GitResult {
  stdout: string;
  stderr: string;
}

/** Raw-argument git boundary. `run` is async, `runSync` serves synchronous callers. Both throw `GitCommandError` on a non-zero exit or a timeout. */
export interface GitRunner {
  run(args: string[], cwd: string, opts?: GitRunOptions): Promise<GitResult>;
  runSync(args: string[], cwd: string, opts?: GitRunOptions): GitResult;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** For fetch, push, worktree add, checkout and history scans. Callers of these set no timeout before the runner, so the 30s default would kill a slow network or a large tree. */
export const SLOW_GIT_TIMEOUT_MS = 600_000;

/** What a failed git process left behind, for a caller that reads a non-zero exit as an answer (`merge-tree` exits 1 with the conflicted paths on stdout). */
export interface GitFailureDetail {
  stdout?: string;
  /** The exit status. Absent when git never ran to one (spawn failure, timeout, signal). */
  code?: number;
  /** True when the runner killed git on its timeout. */
  timedOut?: boolean;
}

export class GitCommandError extends Error {
  override name = 'GitCommandError';

  readonly command: string;
  readonly stderr: string;
  readonly stdout: string;
  readonly code: number | undefined;
  /** True when git was killed on its `timeoutMs`; a caller that skips work on a slow git matches this, not the message. */
  readonly timedOut: boolean;

  // Explicit fields: `node --experimental-strip-types` rejects constructor parameter properties.
  constructor(command: string, stderr: string, detail: GitFailureDetail = {}) {
    super(`git ${command} failed: ${stderr.trim() === '' ? '(no stderr)' : stderr.trim()}`);
    this.command = command;
    this.stderr = stderr;
    this.stdout = detail.stdout ?? '';
    this.code = detail.code;
    this.timedOut = detail.timedOut ?? false;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...ports().env.all(), GIT_TERMINAL_PROMPT: '0' };
}

function runOptions(cwd: string, timeoutMs: number, opts: GitRunOptions | undefined): RunOptions {
  return { cwd, timeoutMs, env: gitEnv(), ...(opts?.input === undefined ? {} : { input: opts.input }), ...(opts?.signal === undefined ? {} : { signal: opts.signal }) };
}

/** A `GitRunner` backed by the real `git` binary through the git port. */
export function nodeGitRunner(): GitRunner {
  return {
    async run(args, cwd, opts) {
      const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      try {
        return await ports().git.run(args, runOptions(cwd, timeoutMs, opts));
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        if (opts?.signal?.aborted === true) throw new GitCommandError(args.join(' '), 'aborted');
        if (error.killed) throw new GitCommandError(args.join(' '), `timed out after ${timeoutMs}ms`, { timedOut: true });
        throw new GitCommandError(args.join(' '), error.stderr === '' ? error.message : error.stderr, { stdout: error.stdout, ...(typeof error.code === 'number' ? { code: error.code } : {}) });
      }
    },
    runSync(args, cwd, opts) {
      const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      try {
        return ports().git.runSync(args, runOptions(cwd, timeoutMs, opts));
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        if (error.killed) throw new GitCommandError(args.join(' '), `timed out after ${timeoutMs}ms`, { timedOut: true });
        if (typeof error.code === 'number') throw new GitCommandError(args.join(' '), error.stderr, { stdout: error.stdout, code: error.code });
        if (error.code === undefined && error.signal !== null) throw new GitCommandError(args.join(' '), `terminated by ${error.signal}`);
        throw new GitCommandError(args.join(' '), error.message);
      }
    },
  };
}

const GIT_RACE_ATTEMPTS = 3;

/** Runs `step` again, up to 3 attempts, when its error matches `race`: a collision with another git process in the same checkout. Any other error throws at once. */
async function retryGitRace<T>(race: RegExp, what: string, met: string, step: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await step();
    } catch (error) {
      if (n >= GIT_RACE_ATTEMPTS || !race.test(error instanceof Error ? error.message : String(error))) throw error;
      console.warn(`${what} ${met}; running it again (attempt ${n + 1} of ${GIT_RACE_ATTEMPTS})`);
      await new Promise((resolve) => setTimeout(resolve, 50 * n));
    }
  }
}

/** docketship#4406: git dies with this when it lists worktrees while another `worktree add` in the same checkout has created that worktree's `commondir` file but not yet written it. */
const HALF_WRITTEN_WORKTREE = /failed to read \S*worktrees\/[^/\s]+\/commondir/;

/** docketship#4406: runs `step` again, up to 3 attempts, when it dies on another `worktree add`'s half-written `commondir`. Any other error throws at once. */
export async function retryHalfWrittenWorktree<T>(what: string, step: () => Promise<T>): Promise<T> {
  return retryGitRace(HALF_WRITTEN_WORKTREE, what, "met another worktree add's half-written commondir", step);
}

/** docketship#4776: git dies with this when another git process in the same checkout holds a ref's lock, or moved the ref between this process's read and its write. */
const LOST_REF_LOCK = /cannot lock ref /;

/** docketship#4776: runs the fetch `step` again, up to 3 attempts, when it loses a ref lock. Any other error throws at once. */
export async function retryLostRefLock<T>(what: string, step: () => Promise<T>): Promise<T> {
  return retryGitRace(LOST_REF_LOCK, what, 'lost a ref lock to another git process', step);
}
