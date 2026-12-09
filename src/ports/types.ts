// #1069: the six ports production code reaches outside systems through. The real implementations live in `src/adapters/`,
// `createPorts` (compose.ts) builds them, and `ports()` (index.ts) returns the installed set. `pnpm lint` fails on direct I/O
// anywhere else under `src/` (reqts/ports-and-adapters.md).
import type { DatabaseSync, DatabaseSyncOptions } from 'node:sqlite'

export type { DatabaseSync, DatabaseSyncOptions }

/** How a port runs a program. */
export interface RunOptions {
  cwd?: string
  /** The child's whole environment. Absent: the bridge's own. */
  env?: NodeJS.ProcessEnv
  /** Kills the child after this many milliseconds. Absent: no limit. */
  timeoutMs?: number
  /** The most stdout or stderr bytes kept before the child is killed. Absent: Node's default (1 MiB). */
  maxBuffer?: number
  /**
   * docketship#4039: keep only the last this-many lines of stdout and of stderr, each stream counted on its own, and report the lines dropped as `cutLines`.
   * `maxBuffer` still counts every byte a stream printed, so a program past it is killed as before. Absent: the whole output is kept.
   */
  tailLines?: number
  /** docketship#4373: called with each line of stdout and of stderr as it arrives, without its newline, so a caller reads the lines `tailLines` drops. */
  onLine?: (line: string) => void
  /** Written to the child's stdin, which is then closed. Absent: stdin closes empty, so a program that reads it cannot hang. */
  input?: string
  /**
   * docketship#2559: aborting kills the child and every process it started (its process group), and the run rejects with a `RunError` whose `killed` is true. An already-aborted signal starts nothing.
   * Absent: the child is not put in its own group and nothing can stop it but `timeoutMs`.
   */
  signal?: AbortSignal
}

export interface RunResult {
  stdout: string
  stderr: string
  /** docketship#4039: the lines `tailLines` dropped from the front of stdout and stderr together. Absent when the run kept everything. */
  cutLines?: number
}

/** A program that did not start, exited non-zero, timed out or ended on a signal. The fields mirror Node's `execFile` error. */
export class RunError extends Error {
  override name = 'RunError'
  readonly stdout: string
  readonly stderr: string
  /** The exit status, or the spawn error code (`ENOENT`). Absent when the child timed out or ended on a signal. */
  readonly code: number | string | undefined
  /** True when the child was killed on its `timeoutMs`. */
  readonly killed: boolean
  readonly signal: string | null
  /** docketship#4039: the lines `tailLines` dropped from stdout and stderr together; 0 when nothing was dropped. */
  readonly cutLines: number

  // Explicit fields: `node --experimental-strip-types` rejects constructor parameter properties.
  constructor(message: string, detail: { stdout?: string; stderr?: string; code?: number | string; killed?: boolean; signal?: string | null; cutLines?: number } = {}) {
    super(message)
    this.stdout = detail.stdout ?? ''
    this.stderr = detail.stderr ?? ''
    this.code = detail.code
    this.killed = detail.killed ?? false
    this.signal = detail.signal ?? null
    this.cutLines = detail.cutLines ?? 0
  }
}

/** One program behind a port. `run` is async and `runSync` blocks; both reject or throw a `RunError` on failure. */
export interface Program {
  run(args: readonly string[], opts?: RunOptions): Promise<RunResult>
  runSync(args: readonly string[], opts?: RunOptions): RunResult
}

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** How the GitHub port runs `gh`: `RunOptions`, plus the repo a read is about. */
export interface GhRunOptions extends RunOptions {
  /** `owner/name`. A bridge holding a GitHub App broker runs the read under that repo's installation token (`createGhPort`); other ports ignore it. */
  repo?: string
}

/** GitHub: the `gh` binary, and HTTP to GitHub's API, the docketship relay. */
export interface GitHubPort extends Program {
  run(args: readonly string[], opts?: GhRunOptions): Promise<RunResult>
  runSync(args: readonly string[], opts?: GhRunOptions): RunResult
  fetch: Fetch
}

/** The `git` binary. */
export interface GitPort extends Program {}

/** T3: a T3 server's HTTP API, T3's sqlite files, and the T3 desktop app on this machine. */
export interface T3Port {
  fetch: Fetch
  openDb(path: string, options?: DatabaseSyncOptions): DatabaseSync
  app: {
    /** Runs `open <args>` (`open -a <app> <url>` focuses a thread). */
    open(args: readonly string[]): Promise<void>
    /** HTTP to the desktop app's remote debugging port. */
    fetch: Fetch
  }
}

/** docketship's own stored state: the sqlite files under its state directory (`picker.db`, the audit ledger). */
export interface StatePort {
  openDb(path: string, options?: DatabaseSyncOptions): DatabaseSync
}

/** The time source. */
export interface Clock {
  /** Epoch milliseconds. */
  now(): number
  /** Runs `fn` once after `ms`; the returned function cancels it. */
  setTimeout(fn: () => void, ms: number): () => void
}

/** The machine the bridge runs on: environment variables, other local programs, and HTTP to every host that is not GitHub or T3. */
export interface Env {
  get(name: string): string | undefined
  /** Every variable, read at the call. */
  all(): NodeJS.ProcessEnv
  /** The home directory, where other tools keep their config (OpenCode's OpenRouter key). */
  home(): string
  run(file: string, args: readonly string[], opts?: RunOptions): Promise<RunResult>
  runSync(file: string, args: readonly string[], opts?: RunOptions): RunResult
  /** Starts a long-lived child that outlives this process, its output appended to `logPath`; returns its pid. */
  spawnDetached(file: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv; logPath: string }): number
  fetch: Fetch
}

export interface Ports {
  github: GitHubPort
  git: GitPort
  t3: T3Port
  state: StatePort
  clock: Clock
  env: Env
}
