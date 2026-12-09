#!/usr/bin/env node
/**
 * launchd/update.ts
 *
 * Run directly with `node launchd/update.ts` (Node 24 strips
 * types itself at runtime, so this file sticks to erasable TS syntax, node: builtins,
 * and the dependency-free `src/producer/common/git.ts` (the repo's one git runner), no import from
 * `src/` or any package, and never needs a build step to run itself).
 *
 * Invoked every two minutes by the com.docketship.docketship-update launchd job
 * (this directory's .plist.template) so the hub and agent jobs always run
 * the latest `origin/develop` build, instead of whatever worktree they were installed
 * from (PICKER-21: on 2026-09-26 the live bridge
 * was still serving a stale PICKER-14 feature branch).
 *
 * Keeps a detached worktree at `<repo>/.worktrees/picker-live` checked out on
 * whatever commit `ref` resolves to, builds it there, and only kickstarts the loaded
 * docketship-hub, docketship-agent and docketship-frame jobs after a successful build. A failed build leaves `.built-sha`
 * and the running jobs untouched, so KeepAlive keeps serving the last good build
 * instead of crash-looping a broken one.
 *
 * #575: 46 develop merges on 2026-10-10 cost 46 installs, builds and restarts. A new sha now waits
 * until `origin/develop` has held it for a quiet period (the first build never waits), `pnpm install`
 * runs only when `pnpm-lock.yaml` changed since the built sha, a diff that touches only `reqts/`,
 * `docs/`, `tests/` or `*.md` records the sha as built without a build or a kickstart, and the install
 * and build run under `taskpolicy -b` so they yield to the threads' own test runs.
 *
 * #589: the update job runs this file from the live worktree, so a checkout whose `update.ts` or
 * `src/producer/common/git.ts` cannot load would end every later tick at import time. After the checkout
 * the updater imports the new `update.ts` in a child node; on failure it puts the worktree back on
 * the commit it was on and reports `build-failed`, so the next tick can still fetch the fix.
 *
 * #585: the quiet period restarts on every new sha, so merges 4 minutes apart postponed the build for the whole
 * stretch. A maximum wait, counted from the first `waiting` record after the last build, now ends it.
 *
 * #1235: the `unchanged` path now checks the worktree out and rebuilds `dist` (no install, no kickstart), so the
 * hourly sweep's `dist/cli.js`, `--version` and `HEAD` name `origin/develop` instead of the last source merge.
 *
 * #2177: on 2026-11-06 one machine's `taskpolicy -b pnpm install` got 1.76 s of CPU in 93 minutes at load average 135, and the tick
 * waited on it with no limit, so five merges deployed nothing. The steps now run under `nice -n 10` (the priority #1741 measured at
 * load 50 and up), the plist's `ProcessType` is `Standard`, and every install, build and load-check step has a timeout: a step that
 * hits it is killed with its whole process group (SIGKILL, because the stuck `pnpm-native` ignored SIGTERM), logged, and retried on the next tick.
 *
 * #2866: `vite.config.ts` bakes `SENTRY_DSN` into the page bundle, and the plist template carries no secrets, so a re-rendered plist dropped it.
 * The build step now gets `SENTRY_DSN` from `DOCKETSHIP_SENTRY_DSN` in `~/.config/docketship/env` when its own environment has none.
 *
 * reqts/updater-green-ci.md: on 2026-11-19 the quiet period alone put a red develop build live for hours. After the quiet period the updater now reads the `gate`
 * check run of the sha (`gh api`, injected as `ciGate`): `success` builds, a pending or unreadable gate returns `waiting` (the maximum wait never overrides it), and a
 * failed gate returns `ci-red` and keeps serving the current build. `PICKER_REQUIRE_CI=0` skips the read.
 *
 * #4284: on 2026-11-27 a `playwright-core` bump to 1.64.1 left Macbook without Chromium 1248, and `verify-daily` recorded 17 of 17 features as `harness`. After every dependency install
 * the updater now runs `playwright-core install chromium` with `PLAYWRIGHT_SKIP_BROWSER_GC=1` (the install is a no-op when the revision is present, and the variable keeps older revisions).
 * A failed browser install is logged and retried on the next build, and never stops the hub's build.
 *
 * #4784: for 74 minutes on 2026-11-28 a new develop commit replaced the target before its gate finished, and the updater built nothing. A pending gate on the
 * newest commit now builds the newest older commit, after the running build, whose gate passed.
 */
import { execSync, spawnSync, type SpawnSyncOptions } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { GitCommandError, SLOW_GIT_TIMEOUT_MS, nodeGitRunner, type GitRunner } from '../src/producer/common/git.ts'
import { readUpdaterState, UPDATER_MAX_WAIT_MS, writeUpdaterState, writeUpdaterTick, type UpdaterPhase, type UpdaterState } from '../src/producer/common/updater-state.ts'

export interface UpdateOptions {
  /** Main checkout to fetch and resolve `ref` against. Default: the first entry of `git worktree list --porcelain`, run from the current working directory (always the main checkout, regardless of which worktree this runs from). */
  repo?: string
  /** Detached worktree the built hub and agent run from. Default: `<repo>/.worktrees/picker-live`. */
  liveDir?: string
  /** Ref to track. Default: `origin/develop`. */
  ref?: string
  /** Shell command run in `liveDir` to build the hub and agent. Default: `PICKER_BUILD_CMD`, else `nice -n 10 pnpm build`. A custom build replaces the install step too, unless `install` is also set. */
  build?: string
  /** Shell command run before `build` on the first build and when `pnpm-lock.yaml` changed since the built sha. Default: `PICKER_INSTALL_CMD`, else `nice -n 10 pnpm install --frozen-lockfile` (none when `build` is custom). */
  install?: string
  /** #4284: shell command run after `install` whenever `install` ran, and on the next build after a failure. Default: `PICKER_BROWSER_INSTALL_CMD`, else `nice -n 10 pnpm exec playwright-core install chromium` (none when `build` or `install` is custom). It runs with `PLAYWRIGHT_SKIP_BROWSER_GC=1`. */
  browserInstall?: string | null
  /** Shell command run in `liveDir` after the checkout; a nonzero exit puts the worktree back on its previous commit. Default: `PICKER_LOAD_CHECK_CMD`, else a node import of `launchd/update.ts` (none when `build` is custom). */
  loadCheck?: string | null
  /** How long `ref` must hold one sha before it is built. Default: `PICKER_QUIET_MS`, else 5 minutes. 0 builds at once. */
  quietMs?: number
  /** How long the updater may keep waiting, counted from the first `waiting` record after the last build, before it builds the current sha whatever the quiet period says. Default: `PICKER_MAX_WAIT_MS`, else 6 minutes. */
  maxWaitMs?: number
  /** Clock in epoch milliseconds. Default: `Date.now`. */
  now?: () => number
  /**
   * #2061: jobs to `launchctl kickstart -k` after a successful build, when `launchctl print gui/<uid>/<label>` exits 0 (the job is loaded). `launchctl` is the command run
   * (default `launchctl`). Absent or `null`: none, so a test never reaches the machine's launchd; the updater's own entry passes `defaultKickstart()`.
   */
  kickstart?: { launchctl: string; labels: readonly string[]; uid: number } | null
  /** Longest an install, build or load-check step may run before it is killed. Default: `PICKER_STEP_TIMEOUT_MS`, else 10 minutes. */
  stepTimeoutMs?: number
  /** #2177: how long `git worktree list --porcelain` may run when `repo` is not given. Default: 60 s. */
  repoListTimeoutMs?: number
  /** Environment the build runs in. Default: `process.env`. */
  env?: NodeJS.ProcessEnv
  /** #2866: file the page build's Sentry DSN is read from when `env` has no `SENTRY_DSN`. Absent: no file is read, so a test never reaches the machine's env file; the updater's own entry passes `defaultEnvFile()`, the file the hub reads `DOCKETSHIP_SENTRY_DSN` from. */
  envFile?: string
  /** Directory of the running node binary. Default: `dirname(process.execPath)`. */
  nodeDir?: string
  /**
   * reqts/updater-green-ci.md: reads the `gate` check run of a develop sha (`repo` is the main checkout, where `gh` resolves `{owner}/{repo}`). Absent or `null`: no CI read,
   * so a test never reaches the machine's `gh`; the updater's own entry passes `defaultCiGate()`. `PICKER_REQUIRE_CI=0` skips it whatever is passed.
   */
  ciGate?: ((sha: string, repo: string) => CiGate) | null
  /**
   * #4912: reads whether the hub's merge lane holds a batch in `testing`, `bisecting`, `green` or `landing`. A restart of the hub kills that batch's local checks, so a `busy` read holds the build and
   * the kickstart (phase `waiting`) until the batch's lane `test_timeout` has passed since the hold began. `idle` and `error` build as before. Absent or `null`: no read, so a test
   * never reaches the hub; the updater's own entry passes `defaultLaneHold()`. A diff that touches only `NON_RUNTIME_PATH` files never kickstarts and is never held.
   */
  laneHold?: (() => LaneHold) | null
}

/** #4912: the merge lane as the updater needs it. `busy` names a batch a restart would cut off (`HELD_BATCH_STATES`) and the lane's `test_timeout`; `error` is a lookup that failed (hub down, no response). */
export type LaneHold = { state: 'idle' } | { state: 'busy'; batchId: string; testTimeoutMs: number } | { state: 'error'; detail: string }

/**
 * What the `gate` check run says about a sha. `detail` continues the sentence "CI gate ...": `is in_progress`, `has no check run yet`, `concluded failure`.
 * `error` is a lookup that failed (gh missing, offline, unauthenticated, unreadable output); the updater treats it as pending.
 */
export type CiGate = { state: 'success' } | { state: 'pending'; detail: string } | { state: 'red'; detail: string } | { state: 'error'; detail: string }

export type UpdateStatus = 'skipped' | 'up-to-date' | 'waiting' | 'unchanged' | 'built' | 'build-failed' | 'ci-red'

export interface UpdateResult {
  status: UpdateStatus
  sha: string
}

const BUILT_SHA_RELATIVE = join('dist', '.built-sha')
const DEFAULT_QUIET_MS = 5 * 60_000
const DEFAULT_MAX_WAIT_MS = UPDATER_MAX_WAIT_MS
/** #2177: a clean install and build take a few minutes on a quiet machine; ten minutes leaves room for a loaded one. */
const DEFAULT_STEP_TIMEOUT_MS = 10 * 60_000
/** #2177: a `git worktree list` slower than this skips the tick; the next tick retries. */
export const REPO_LIST_TIMEOUT_MS = 60_000
/** #2177: present in `liveDir` from the start of an install until it succeeds. */
const INSTALL_INCOMPLETE_MARKER = '.updater-install-incomplete'
/** #4284: present in `liveDir` from the start of a Chromium install until it succeeds. */
const BROWSER_INCOMPLETE_MARKER = '.updater-browser-incomplete'
const LOCKFILE = 'pnpm-lock.yaml'
/** #4912: present in `liveDir` from the first tick that held the build for a batch until a build or an idle lane; it holds the ISO instant the hold began. */
const BATCH_HOLD_MARKER = '.updater-batch-hold'
/** #4912: batch states a hub restart would cut off: local checks run in `testing` and `bisecting`, and `green` and `landing` merge the candidate. */
const HELD_BATCH_STATES: ReadonlySet<string> = new Set(['testing', 'bisecting', 'green', 'landing'])
/** #4912: the lane's `test_timeout` when the hub reports none (`merge-batch.ts` default). */
const DEFAULT_LANE_TEST_TIMEOUT_MS = 45 * 60_000
/** Paths whose change cannot alter the running hub or agent: specs, docs, tests and markdown anywhere. */
const NON_RUNTIME_PATH = /^(reqts|docs|tests)\/|\.md$/

/**
 * #575 put the install and build under `taskpolicy -b` so they yield to the threads' test runs. #2177: background QoS starved the install at a load average
 * of 135 (1.76 s of CPU in 93 minutes), so the steps use `nice -n 10`, which still yields but is always scheduled.
 */
export function defaultInstallCmd(): string {
  return 'nice -n 10 pnpm install --frozen-lockfile'
}

/** #4284: `playwright-core install chromium` downloads the revision the installed `playwright-core` names and does nothing when it is already in the browser cache. */
export function defaultBrowserInstallCmd(): string {
  return 'nice -n 10 pnpm exec playwright-core install chromium'
}

export function defaultBuildCmd(): string {
  return 'nice -n 10 pnpm build'
}

/** An error from `runStep` that carries the step's output, so `buildFailureDetail` can log its tail. */
class StepError extends Error {
  stdout: string
  constructor(message: string, stdout: string) {
    super(message)
    this.stdout = stdout
  }
}

/**
 * #2177: runs one shell step in its own process group and kills the whole group with SIGKILL when `timeoutMs` passes.
 * `execSync`'s timeout signals only the shell, which leaves a grandchild (pnpm's native child) running, and the output goes to a
 * temp file because a grandchild holding a pipe open would keep `spawnSync` from returning after the kill.
 */
export function runStep(label: string, command: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): void {
  const dir = mkdtempSync(join(tmpdir(), 'picker-update-step-'))
  const outPath = join(dir, 'output')
  const fd = openSync(outPath, 'w')
  try {
    // `detached` is honoured by `spawnSync` (it makes the child a process-group leader) but missing from @types/node's SpawnSyncOptions.
    const spawnOptions: SpawnSyncOptions & { detached: boolean } = {
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
      stdio: ['ignore', fd, fd],
      detached: true,
      timeout: opts.timeoutMs,
      killSignal: 'SIGKILL',
    }
    const result = spawnSync('/bin/sh', ['-c', command], spawnOptions)
    if (result.pid !== undefined) {
      try {
        process.kill(-result.pid, 'SIGKILL')
      } catch {
        // The group is already gone.
      }
    }
    const output = readFileSync(outPath, 'utf8')
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
      throw new StepError(`${label} step timed out after ${opts.timeoutMs} ms and was killed: ${command}`, output)
    }
    if (result.error !== undefined) throw new StepError(`${label} step could not start: ${result.error.message}`, output)
    if (result.status !== 0) throw new StepError(`${label} step failed (${result.signal ?? `exit ${result.status}`}): ${command}`, output)
  } finally {
    closeSync(fd)
    rmSync(dir, { recursive: true, force: true })
  }
}

/** #589: imports the checked-out updater with the node that runs this one. `-e` leaves `process.argv[1]` unset, so the import does not run `main`. */
export function defaultLoadCheckCmd(nodePath: string = process.execPath): string {
  return `'${nodePath}' --input-type=module -e "await import('./launchd/update.ts')"`
}

/** Files that differ between two commits, or null when git cannot say (an unknown commit). Callers then treat everything as changed. */
function changedFiles(git: GitRunner, repo: string, from: string, to: string): string[] | null {
  try {
    return git
      .runSync(['diff', '--name-only', '--no-renames', from, to], repo)
      .stdout.split('\n')
      .filter((line) => line !== '')
  } catch {
    return null
  }
}

function envNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/** The main checkout is always the first entry of `git worktree list --porcelain`, from any of its worktrees. */
export function defaultRepo(git: GitRunner, timeoutMs: number = REPO_LIST_TIMEOUT_MS): string {
  // One machine's log had 86 ticks end here: a 61-worktree repo can leave `worktree list` longer than the 30 s default. #2177: it waits 60 s, and runUpdateTick logs and skips the tick on a timeout.
  const porcelain = git.runSync(['worktree', 'list', '--porcelain'], process.cwd(), { timeoutMs }).stdout
  const worktreeLine = porcelain.split('\n').find((line) => line.startsWith('worktree '))
  if (worktreeLine === undefined) throw new Error('git worktree list --porcelain returned no worktree entry')
  return worktreeLine.slice('worktree '.length)
}

const LABEL_PREFIX = 'com.docketship.'

/** The user's LaunchAgents directory, where each installer writes its plist. */
function defaultAgentsDir(): string {
  return join(homedir(), 'Library', 'LaunchAgents')
}

/**
 * #2348: a job's label is `com.docketship.<name>`, and a machine that installed it earlier may run it under another reverse-DNS prefix.
 * Returns the default label first, then every other `com.*.<name>.plist` in `agentsDir`, so an update still restarts the job the machine runs.
 */
export function installedLabels(name: string, agentsDir: string = defaultAgentsDir()): string[] {
  const labels = [`${LABEL_PREFIX}${name}`]
  let files: string[] = []
  try {
    files = readdirSync(agentsDir)
  } catch {
    return labels
  }
  for (const file of files.sort()) {
    const label = file.endsWith('.plist') ? file.slice(0, -'.plist'.length) : ''
    if (label.startsWith('com.') && label.endsWith(`.${name}`) && !labels.includes(label)) labels.push(label)
  }
  return labels
}

/** #2061, #3633: the hub, agent and wall frame jobs the updater kickstarts after a build, for the machines that run them. A job that is not loaded is skipped. */
export function defaultKickstart(uid: number = process.getuid?.() ?? 0, agentsDir: string = defaultAgentsDir()): NonNullable<UpdateOptions['kickstart']> {
  return { launchctl: 'launchctl', labels: [...installedLabels('docketship-hub', agentsDir), ...installedLabels('docketship-agent', agentsDir), ...installedLabels('docketship-frame', agentsDir)], uid }
}

/** Kickstarts each loaded label. A failure is logged and skipped: the build is already recorded. */
function kickstartLoaded(kickstart: NonNullable<UpdateOptions['kickstart']>): void {
  for (const label of kickstart.labels) {
    const target = `gui/${kickstart.uid}/${label}`
    try {
      execSync(`${kickstart.launchctl} print ${target}`, { stdio: 'pipe' })
    } catch {
      continue
    }
    try {
      execSync(`${kickstart.launchctl} kickstart -k ${target}`, { stdio: 'pipe' })
      logLine(`kickstarted ${label}`)
    } catch (error) {
      logLine(`kickstart of ${label} failed: ${buildFailureDetail(error)}`, true)
    }
  }
}

function logLine(message: string, isError = false): void {
  const line = `${new Date().toISOString()} ${message}`
  if (isError) console.error(line)
  else console.log(line)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const BUILD_OUTPUT_TAIL_LINES = 40

/** execSync's error message carries the command and stderr only; pnpm prints its ERR_PNPM_* codes to stdout. */
function buildFailureDetail(error: unknown): string {
  const streams = typeof error === 'object' && error !== null ? ['stdout' in error ? error.stdout : '', 'stderr' in error ? error.stderr : ''] : []
  const output = streams.map((stream) => (stream === undefined || stream === null ? '' : String(stream))).join('\n')
  const tail = output.trim().split('\n').slice(-BUILD_OUTPUT_TAIL_LINES).join('\n')
  return tail === '' ? errorMessage(error) : `${errorMessage(error)}\n${tail}`
}

/**
 * The vite-plus node shim prepends its runtime bin dir to PATH for every child and sets
 * VP_PATH_INJECTED_TOOLS. A `corepack enable` run under another node can drop a `pnpm`
 * symlink into that dir, shadowing the configured pnpm (2026-10-06: pnpm 10.20.0 over
 * 12.9.1 aborted every install with ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY). Moving
 * that dir to the end of PATH keeps node, npm, and npx resolvable and lets the
 * configured pnpm win.
 */
export function buildEnv(env: NodeJS.ProcessEnv, nodeDir: string): NodeJS.ProcessEnv {
  if (env.VP_PATH_INJECTED_TOOLS === undefined || env.PATH === undefined) return env
  const entries = env.PATH.split(delimiter)
  const rest = entries.filter((entry) => entry !== nodeDir)
  if (rest.length === entries.length) return env
  return { ...env, PATH: [...rest, nodeDir].join(delimiter) }
}

const ENV_FILE_LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/

/** #2866: the default env file, the one the hub reads (`src/config/env-file.ts`; this file imports nothing from it, see the header). */
export function defaultEnvFile(): string {
  return join(homedir(), '.config', 'docketship', 'env')
}

/** `key`'s value in the `KEY=VALUE` file at `path` (comments skipped, one pair of quotes removed), or undefined when the file is unreadable or the value is empty. */
function envFileValue(path: string, key: string): string | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
  let value: string | undefined
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('#')) continue
    const match = ENV_FILE_LINE.exec(line)
    if (match === null || match[1] !== key) continue
    const raw = match[2] ?? ''
    value = /^(["']).*\1$/.test(raw) && raw.length >= 2 ? raw.slice(1, -1) : raw
  }
  return value === '' ? undefined : value
}

/**
 * #2866: the environment a build step runs in: `buildEnv`, plus `SENTRY_DSN` for `vite build` (`vite.config.ts` `__SENTRY_DSN__`).
 * The DSN comes from the step's own `SENTRY_DSN`, else `DOCKETSHIP_SENTRY_DSN` in `envFile`. With neither, the build still runs and one line names the missing DSN.
 */
function buildStepEnv(opts: UpdateOptions): NodeJS.ProcessEnv {
  const env = buildEnv(opts.env ?? process.env, opts.nodeDir ?? dirname(process.execPath))
  if (env.SENTRY_DSN !== undefined && env.SENTRY_DSN !== '') return env
  const dsn = opts.envFile === undefined ? undefined : envFileValue(opts.envFile, 'DOCKETSHIP_SENTRY_DSN')
  if (dsn === undefined) {
    logLine('no Sentry DSN for the page build: SENTRY_DSN is unset and DOCKETSHIP_SENTRY_DSN is not in the env file; building without one')
    return env
  }
  return { ...env, SENTRY_DSN: dsn }
}

/** Completed conclusions that mean the gate failed. Any other completed conclusion (`skipped`, `neutral`, `stale`, `action_required`) never counts as a pass: pipeline.yml's gate runs on every develop push, so it never concludes `skipped` there. */
const RED_CONCLUSIONS: readonly string[] = ['failure', 'timed_out', 'cancelled', 'startup_failure']

/** #4784: how many older commits one tick asks about. Each is one `gh api` call, and a tick runs every two minutes. */
const MAX_OLDER_GATE_READS = 30

/** #4784: the newest first-parent commit between `builtSha` and `targetSha` (both excluded) whose gate passed, or null. A failed lookup ends the walk, because the next read runs the same `gh`. */
function newestPassedBefore(git: GitRunner, repo: string, builtSha: string, targetSha: string, ciGate: (sha: string, repo: string) => CiGate): string | null {
  let listed: string
  try {
    listed = git.runSync(['rev-list', '--first-parent', '--ancestry-path', `${builtSha}..${targetSha}`], repo, { timeoutMs: SLOW_GIT_TIMEOUT_MS }).stdout
  } catch (error) {
    logLine(`cannot list the commits between ${builtSha} and ${targetSha}: ${errorMessage(error)}`, true)
    return null
  }
  const older = listed.split('\n').filter((sha) => sha !== '' && sha !== targetSha)
  for (const sha of older.slice(0, MAX_OLDER_GATE_READS)) {
    const gate = ciGate(sha, repo)
    if (gate.state === 'success') return sha
    if (gate.state === 'error') {
      logLine(`${sha}: the CI gate lookup failed (${gate.detail}); reading no older gate on this tick`)
      return null
    }
  }
  return null
}

/** Reads the output of `gh api repos/{owner}/{repo}/commits/<sha>/check-runs?check_name=gate&filter=latest`. The first run listed is the newest, so a re-run replaces the run it follows. */
export function parseGateCheckRuns(stdout: string): CiGate {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { state: 'error', detail: `gh printed output that is not JSON: ${stdout.trim().slice(0, 200)}` }
  }
  const runs = typeof parsed === 'object' && parsed !== null && 'check_runs' in parsed ? parsed.check_runs : undefined
  if (!Array.isArray(runs)) return { state: 'error', detail: `gh printed JSON with no check_runs list: ${stdout.trim().slice(0, 200)}` }
  const run: unknown = runs[0]
  if (run === undefined) return { state: 'pending', detail: 'has no check run yet' }
  const status = typeof run === 'object' && run !== null && 'status' in run ? String(run.status) : 'unknown'
  if (status !== 'completed') return { state: 'pending', detail: `is ${status}` }
  const conclusion = typeof run === 'object' && run !== null && 'conclusion' in run ? String(run.conclusion) : 'unknown'
  if (conclusion === 'success') return { state: 'success' }
  if (RED_CONCLUSIONS.includes(conclusion)) return { state: 'red', detail: `concluded ${conclusion}` }
  return { state: 'pending', detail: `finished with conclusion ${conclusion}, which is not a pass` }
}

/** The CI gate read over a command runner: `run(args, cwd)` returns `gh`'s stdout and throws when `gh` fails. */
export function ciGateFromRunner(run: (args: string[], cwd: string) => string): (sha: string, repo: string) => CiGate {
  return (sha, repo) => {
    try {
      return parseGateCheckRuns(run(['api', `repos/{owner}/{repo}/commits/${sha}/check-runs?check_name=gate&filter=latest`], repo))
    } catch (error) {
      return { state: 'error', detail: errorMessage(error) }
    }
  }
}

/** How long one `gh api` call may run before it counts as a failed lookup. */
const GH_TIMEOUT_MS = 30_000

/** The updater's own gate read: `gh` from PATH, run in the main checkout (the plist's PATH carries /opt/homebrew/bin). */
export function defaultCiGate(): (sha: string, repo: string) => CiGate {
  return ciGateFromRunner((args, cwd) => {
    const result = spawnSync('gh', args, { cwd, encoding: 'utf8', timeout: GH_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) throw new Error(`gh ${args[0] ?? ''} exited ${result.status ?? result.signal}: ${String(result.stderr).trim().slice(0, 300)}`)
    return String(result.stdout)
  })
}

/**
 * #4912: `laneHold` from a function that returns the body of `GET /api/merge-lane`. A lane batch in `testing`, `bisecting`, `green` or `landing` is `busy` (the first one found, with its lane's
 * `testTimeoutMs`, else 45 minutes); a body that does not parse, or a read that throws, is `error`.
 */
export function laneHoldFromRunner(read: () => string): () => LaneHold {
  return () => {
    try {
      const view: unknown = JSON.parse(read())
      const lanes = typeof view === 'object' && view !== null && 'lanes' in view && Array.isArray(view.lanes) ? (view.lanes as unknown[]) : null
      if (lanes === null) return { state: 'error', detail: 'the merge lane body has no lanes array' }
      for (const lane of lanes) {
        if (typeof lane !== 'object' || lane === null || !('batches' in lane) || !Array.isArray(lane.batches)) continue
        for (const batch of lane.batches as unknown[]) {
          if (typeof batch !== 'object' || batch === null || !('state' in batch) || !('id' in batch)) continue
          if (!HELD_BATCH_STATES.has(String(batch.state))) continue
          const timeout = 'testTimeoutMs' in lane && typeof lane.testTimeoutMs === 'number' && lane.testTimeoutMs > 0 ? lane.testTimeoutMs : DEFAULT_LANE_TEST_TIMEOUT_MS
          return { state: 'busy', batchId: String(batch.id), testTimeoutMs: timeout }
        }
      }
      return { state: 'idle' }
    } catch (error) {
      return { state: 'error', detail: errorMessage(error) }
    }
  }
}

/** #4912: the updater's own lane read: `/usr/bin/curl` (the PATH copy can be anaconda's) to `GET /api/merge-lane` on `DOCKETSHIP_HUB_URL` with `DOCKETSHIP_API_TOKEN` (else `DOCKETSHIP_HUB_TOKEN`) from `envFile`. The token goes to curl on stdin, never in argv or a log. */
export function defaultLaneHold(envFile: string = defaultEnvFile()): () => LaneHold {
  return laneHoldFromRunner(() => {
    const url = envFileValue(envFile, 'DOCKETSHIP_HUB_URL')
    const token = envFileValue(envFile, 'DOCKETSHIP_API_TOKEN') ?? envFileValue(envFile, 'DOCKETSHIP_HUB_TOKEN')
    if (url === undefined || token === undefined) throw new Error('no hub URL or token in the env file')
    const result = spawnSync('/usr/bin/curl', ['-sS', '--fail', '--max-time', '15', '-H', '@-', `${url.replace(/\/+$/, '')}/api/merge-lane`], { input: `Authorization: Bearer ${token}\n`, encoding: 'utf8', timeout: GH_TIMEOUT_MS })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) throw new Error(`curl exited ${result.status ?? result.signal}: ${String(result.stderr).trim().slice(0, 300)}`)
    return String(result.stdout)
  })
}

/** docketship#539: best effort, because verify-live reads this and an unwritable file must not stop an update. */
function recordState(liveDir: string, target: string, phase: UpdaterPhase, live: string | null, error?: string, atMs: number = Date.now(), sinceMs?: number): void {
  try {
    writeUpdaterState(liveDir, {
      target,
      phase,
      live,
      ...(error === undefined ? {} : { error }),
      at: new Date(atMs).toISOString(),
      ...(sinceMs === undefined ? {} : { since: new Date(sinceMs).toISOString() }),
    })
  } catch (writeError) {
    logLine(`cannot write updater state: ${errorMessage(writeError)}`, true)
  }
}

/** A red gate: nothing is checked out or built, the running build keeps serving, and the first tick for the sha logs it as an error. */
function holdForRedGate(liveDir: string, sha: string, detail: string, previous: UpdaterState | null, builtSha: string | null, nowMs: number): UpdateResult {
  const running = previous?.live ?? builtSha
  const message = `${sha}: CI gate ${detail}; not building it, the bridge keeps running ${running ?? 'no build'}`
  const alreadyRecorded = previous?.phase === 'ci-red' && previous.target === sha
  if (!alreadyRecorded) recordState(liveDir, sha, 'ci-red', running, `CI gate ${detail}`, nowMs)
  logLine(message, !alreadyRecorded)
  return { status: 'ci-red', sha }
}

/**
 * A gate that is pending (or unreadable): the sha stays `waiting`. An existing `waiting` record for the sha keeps its `at` and `since`, so the quiet period and the
 * maximum-wait window do not restart; it is rewritten only when a lookup error appears or clears, and the error is logged on the tick it appears (once per sha).
 */
function holdForPendingGate(liveDir: string, sha: string, gate: Extract<CiGate, { state: 'pending' | 'error' }>, previous: UpdaterState | null, builtSha: string | null, nowMs: number): UpdateResult {
  const running = previous?.live ?? builtSha
  const waitingForSha = previous?.phase === 'waiting' && previous.target === sha ? previous : null
  const lookupError = gate.state === 'error' ? gate.detail : undefined
  const errorChanged = waitingForSha !== null && waitingForSha.error !== lookupError
  if (waitingForSha === null || errorChanged) {
    const atMs = waitingForSha === null ? nowMs : Date.parse(waitingForSha.at)
    const windowSource = previous?.phase === 'waiting' ? (previous.since ?? previous.at) : undefined
    const windowParsed = windowSource === undefined ? Number.NaN : Date.parse(windowSource)
    recordState(liveDir, sha, 'waiting', running, lookupError, Number.isNaN(atMs) ? nowMs : atMs, Number.isNaN(windowParsed) ? nowMs : windowParsed)
  }
  const keeping = `not building it, the bridge keeps running ${running ?? 'no build'}`
  if (gate.state === 'error') {
    const firstTime = waitingForSha?.error === undefined
    logLine(firstTime ? `${sha}: the CI gate lookup failed (${gate.detail}); treating the gate as pending, ${keeping}` : `${sha}: the CI gate is still unreadable; ${keeping}`, firstTime)
  } else {
    logLine(`${sha}: CI gate ${gate.detail}; ${keeping}`)
  }
  return { status: 'waiting', sha }
}

/**
 * Runs one fetch-compare-build cycle. Returns `up-to-date` without building
 * when `liveDir`'s `.built-sha` already matches `ref`, `waiting` while `ref` has not held
 * its sha for the quiet period, `unchanged` (recording the sha, checking the worktree out,
 * and rebuilding `dist` with no install and no kickstart) when the diff touches only `reqts/`,
 * `docs/`, `tests/` or `*.md`, `build-failed` (leaving `.built-sha` and the running jobs
 * untouched) when the build command exits nonzero, `ci-red` (building nothing) when the sha's CI gate failed, and `waiting` while that gate is pending or unreadable, else `built` after writing `.built-sha` and kickstarting the loaded hub and agent jobs.
 * While the gate of `ref` is pending, the newest older commit after the running build whose gate passed takes its place, and the result names that commit (#4784).
 */
export function updateLive(git: GitRunner, opts: UpdateOptions = {}): UpdateResult {
  const repo = opts.repo ?? defaultRepo(git, opts.repoListTimeoutMs)
  const liveDir = opts.liveDir ?? join(repo, '.worktrees', 'picker-live')
  const ref = opts.ref ?? 'origin/develop'
  const customBuild = opts.build ?? process.env.PICKER_BUILD_CMD
  const build = customBuild ?? defaultBuildCmd()
  const install = opts.install ?? process.env.PICKER_INSTALL_CMD ?? (customBuild === undefined ? defaultInstallCmd() : null)
  const browserInstall = opts.browserInstall !== undefined ? opts.browserInstall : (process.env.PICKER_BROWSER_INSTALL_CMD ?? (customBuild === undefined && install === defaultInstallCmd() ? defaultBrowserInstallCmd() : null))
  const loadCheck = opts.loadCheck !== undefined ? opts.loadCheck : (process.env.PICKER_LOAD_CHECK_CMD ?? (customBuild === undefined ? defaultLoadCheckCmd() : null))
  const quietMs = opts.quietMs ?? envNumber(process.env.PICKER_QUIET_MS) ?? DEFAULT_QUIET_MS
  const maxWaitMs = opts.maxWaitMs ?? envNumber(process.env.PICKER_MAX_WAIT_MS) ?? DEFAULT_MAX_WAIT_MS
  const stepTimeoutMs = opts.stepTimeoutMs ?? envNumber(process.env.PICKER_STEP_TIMEOUT_MS) ?? DEFAULT_STEP_TIMEOUT_MS
  const nowMs = (opts.now ?? Date.now)()

  git.runSync(['fetch', 'origin', 'develop'], repo, { timeoutMs: SLOW_GIT_TIMEOUT_MS })

  if (!existsSync(liveDir)) {
    git.runSync(['worktree', 'add', '--detach', liveDir, ref], repo, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
  }

  const targetSha = git.runSync(['rev-parse', ref], repo, { timeoutMs: SLOW_GIT_TIMEOUT_MS }).stdout.trim()
  const builtShaPath = join(liveDir, BUILT_SHA_RELATIVE)
  const builtSha = existsSync(builtShaPath) ? readFileSync(builtShaPath, 'utf8').trim() : null

  const previous = readUpdaterState(liveDir)

  if (targetSha === builtSha) {
    const recorded = (previous?.phase === 'live' || previous?.phase === 'unchanged') && previous.target === targetSha
    if (!recorded) recordState(liveDir, targetSha, 'live', targetSha)
    logLine(`up to date ${targetSha}`)
    return { status: 'up-to-date', sha: targetSha }
  }

  // #575: wait until develop holds this sha for the quiet period. The first build has nothing to keep serving, and a retry of a failed sha already waited.
  const retryOfFailure = previous?.phase === 'failed' && previous.target === targetSha
  if (builtSha !== null && quietMs > 0 && !retryOfFailure) {
    const waitingBefore = previous?.phase === 'waiting' ? previous : null
    const firstSeen = waitingBefore?.target === targetSha ? Date.parse(waitingBefore.at) : Number.NaN
    const since = Number.isNaN(firstSeen) ? nowMs : firstSeen
    // #585: the wait window opens at the first `waiting` record after the last build and survives a new sha; a record without `since` (written before #585) opens it at its own `at`.
    const windowParsed = waitingBefore === null ? Number.NaN : Date.parse(waitingBefore.since ?? waitingBefore.at)
    const windowStart = Number.isNaN(windowParsed) ? nowMs : windowParsed
    if (nowMs - since < quietMs && nowMs - windowStart < maxWaitMs) {
      if (since === nowMs) recordState(liveDir, targetSha, 'waiting', previous?.live ?? builtSha, undefined, since, windowStart)
      logLine(`waiting for ${ref} to hold ${targetSha} for ${Math.round(quietMs / 1000)} s (${Math.round((nowMs - since) / 1000)} s so far, ${Math.round((nowMs - windowStart) / 1000)} s of at most ${Math.round(maxWaitMs / 1000)} s since the first merge)`)
      return { status: 'waiting', sha: targetSha }
    }
    if (nowMs - since < quietMs) logLine(`${ref} moved again within ${Math.round(quietMs / 1000)} s, but the ${Math.round(maxWaitMs / 1000)} s maximum wait is over; building ${targetSha}`)
  }

  // reqts/updater-green-ci.md: only a sha whose develop CI gate passed is built. This runs after the quiet period and ignores the maximum wait.
  let buildSha = targetSha
  if (opts.ciGate != null && (process.env.PICKER_REQUIRE_CI ?? '').trim() !== '0') {
    const gate = opts.ciGate(targetSha, repo)
    if (gate.state === 'red') return holdForRedGate(liveDir, targetSha, gate.detail, previous, builtSha, nowMs)
    if (gate.state !== 'success') {
      // #4784: while merges outpace CI, the newest gate is always pending, so an older commit that passed is built instead.
      const passed = gate.state === 'pending' && builtSha !== null ? newestPassedBefore(git, repo, builtSha, targetSha, opts.ciGate) : null
      if (passed === null) return holdForPendingGate(liveDir, targetSha, gate, previous, builtSha, nowMs)
      logLine(`${targetSha}: CI gate ${gate.detail}; building the older ${passed}, the newest commit after ${builtSha} whose gate passed`)
      buildSha = passed
    }
  }

  const changed = builtSha === null ? null : changedFiles(git, repo, builtSha, buildSha)

  // #575: a diff that cannot change the running hub or agent needs no install and no kickstart. It still checks the
  // worktree out and rebuilds dist (#1235), so HEAD, `.built-sha` and `dist/cli.js --version` all name this
  // commit and the hourly sweep's stale build is not what runs the cleanup.
  if (changed !== null && changed.every((path) => NON_RUNTIME_PATH.test(path))) {
    const running = previous?.live ?? builtSha
    const previousHead = git.runSync(['rev-parse', 'HEAD'], liveDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS }).stdout.trim()
    git.runSync(['checkout', '--detach', '--force', buildSha], liveDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
    try {
      runStep('build', build, { cwd: liveDir, env: buildStepEnv(opts), timeoutMs: stepTimeoutMs })
    } catch (error) {
      git.runSync(['checkout', '--detach', '--force', previousHead], liveDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
      const detail = buildFailureDetail(error)
      recordState(liveDir, buildSha, 'failed', builtSha, detail)
      logLine(`build failed for ${buildSha}: ${detail}`, true)
      return { status: 'build-failed', sha: buildSha }
    }
    mkdirSync(dirname(builtShaPath), { recursive: true })
    writeFileSync(builtShaPath, `${buildSha}\n`)
    recordState(liveDir, buildSha, 'unchanged', running)
    logLine(`unchanged ${buildSha}: ${changed.length} files, none outside reqts/, docs/, tests/ or *.md; rebuilt dist without an install or a kickstart, the hub and agent keep running ${running}`)
    return { status: 'unchanged', sha: buildSha }
  }

  // #4912: a hub restart kills the checks of a batch that is testing. Hold the build and the kickstart while one runs, for at most the lane's `test_timeout` counted from the first held tick.
  const holdMarker = join(liveDir, BATCH_HOLD_MARKER)
  if (opts.laneHold != null) {
    const lane = opts.laneHold()
    if (lane.state === 'busy') {
      let heldSince = nowMs
      try {
        const parsed = Date.parse(readFileSync(holdMarker, 'utf8').trim())
        if (!Number.isNaN(parsed)) heldSince = parsed
        else writeFileSync(holdMarker, `${new Date(nowMs).toISOString()}\n`)
      } catch {
        try {
          writeFileSync(holdMarker, `${new Date(nowMs).toISOString()}\n`)
        } catch {
          // The marker is advisory; without it the hold restarts each tick, which only delays the build.
        }
      }
      const heldMs = nowMs - heldSince
      if (heldMs <= lane.testTimeoutMs) {
        // An existing `waiting` record for the sha keeps its `at` and `since`, so the quiet period and the maximum-wait window do not restart.
        if (!(previous?.phase === 'waiting' && previous.target === buildSha)) recordState(liveDir, buildSha, 'waiting', previous?.live ?? builtSha, undefined, nowMs, nowMs)
        logLine(`holding ${buildSha}: merge batch ${lane.batchId} is testing, and a hub restart would kill its checks (${Math.round(heldMs / 1000)} s of at most ${Math.round(lane.testTimeoutMs / 1000)} s)`)
        return { status: 'waiting', sha: buildSha }
      }
      logLine(`merge batch ${lane.batchId} has held ${buildSha} for ${Math.round(heldMs / 1000)} s, past the lane test_timeout of ${Math.round(lane.testTimeoutMs / 1000)} s; building`)
    } else {
      if (lane.state === 'error') logLine(`cannot read the merge lane (${lane.detail}); building ${buildSha} as without a hold`)
      rmSync(holdMarker, { force: true })
    }
  }

  // A retry of a sha that already failed stays `failed` until a build succeeds, so verify-live does not wait on a build that keeps failing.
  if (!(previous?.phase === 'failed' && previous.target === buildSha)) recordState(liveDir, buildSha, 'building', builtSha)

  const previousHead = loadCheck === null ? null : git.runSync(['rev-parse', 'HEAD'], liveDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS }).stdout.trim()
  git.runSync(['checkout', '--detach', '--force', buildSha], liveDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS })

  // #589: the update job runs this file from `liveDir`. A checkout that cannot load would end every later tick at import time, so it goes back before the tick returns.
  if (loadCheck !== null && previousHead !== null) {
    try {
      runStep('load check', loadCheck, { cwd: liveDir, timeoutMs: stepTimeoutMs })
    } catch (error) {
      git.runSync(['checkout', '--detach', '--force', previousHead], liveDir, { timeoutMs: SLOW_GIT_TIMEOUT_MS })
      const detail = `update.ts does not load at ${buildSha}; the worktree is back on ${previousHead}\n${buildFailureDetail(error)}`
      recordState(liveDir, buildSha, 'failed', builtSha, detail)
      logLine(`load check failed for ${buildSha}: ${detail}`, true)
      return { status: 'build-failed', sha: buildSha }
    }
  }

  try {
    // #575: the lockfile decides the install; an unreadable diff installs, because it cannot rule the lockfile out.
    // #2177: an install that timed out or failed left node_modules half written, so the marker forces the next tick to install whatever the lockfile says.
    const installMarker = join(liveDir, INSTALL_INCOMPLETE_MARKER)
    const needsInstall = install !== null && (changed === null || changed.includes(LOCKFILE) || existsSync(installMarker))
    const stepEnv = buildStepEnv(opts)
    if (needsInstall) {
      writeFileSync(installMarker, `${buildSha}\n`)
      runStep('install', install, { cwd: liveDir, env: stepEnv, timeoutMs: stepTimeoutMs })
      rmSync(installMarker, { force: true })
    }
    // #4284: a Chromium install that failed earlier leaves its marker, so the next build tries it again.
    const browserMarker = join(liveDir, BROWSER_INCOMPLETE_MARKER)
    if (browserInstall !== null && (needsInstall || existsSync(browserMarker))) {
      writeFileSync(browserMarker, `${buildSha}\n`)
      try {
        runStep('browser install', browserInstall, { cwd: liveDir, env: { ...stepEnv, PLAYWRIGHT_SKIP_BROWSER_GC: '1' }, timeoutMs: stepTimeoutMs })
        rmSync(browserMarker, { force: true })
      } catch (error) {
        logLine(`browser install failed for ${buildSha}; building anyway and trying again on the next build: ${buildFailureDetail(error)}`, true)
      }
    }
    runStep('build', build, { cwd: liveDir, env: stepEnv, timeoutMs: stepTimeoutMs })
  } catch (error) {
    const detail = buildFailureDetail(error)
    recordState(liveDir, buildSha, 'failed', builtSha, detail)
    logLine(`build failed for ${buildSha}: ${detail}`, true)
    return { status: 'build-failed', sha: buildSha }
  }

  mkdirSync(dirname(builtShaPath), { recursive: true })
  writeFileSync(builtShaPath, `${buildSha}\n`)
  rmSync(holdMarker, { force: true })
  recordState(liveDir, buildSha, 'live', buildSha)
  logLine(`built ${buildSha}`)
  // The hub and agent run this dist: kickstart the ones launchd has loaded.
  if (opts.kickstart != null) kickstartLoaded(opts.kickstart)
  return { status: 'built', sha: buildSha }
}

/** Runs one cycle and records a heartbeat in `liveDir`: a tick that throws (a git timeout) writes its error, so the hub can tell the picker the updater is failing. */
export function runUpdateTick(git: GitRunner, opts: UpdateOptions = {}): UpdateResult {
  // #2177: the worktree list runs once per tick. A timeout logs, refreshes the heartbeat and skips the tick; the next tick retries.
  let repo: string | null = opts.repo ?? null
  if (repo === null) {
    try {
      repo = defaultRepo(git, opts.repoListTimeoutMs)
    } catch (error) {
      if (error instanceof GitCommandError && error.timedOut) {
        const seconds = Math.round((opts.repoListTimeoutMs ?? REPO_LIST_TIMEOUT_MS) / 1000)
        logLine(`skipping this tick: git worktree list --porcelain timed out after ${seconds} s`, true)
        const heartbeatDir = opts.liveDir ?? runningLiveDir()
        if (heartbeatDir !== null) writeTick(heartbeatDir, `git worktree list --porcelain timed out after ${seconds} s; the tick was skipped`)
        return { status: 'skipped', sha: '' }
      }
    }
  }
  const liveDir = opts.liveDir ?? (repo === null ? null : join(repo, '.worktrees', 'picker-live'))
  try {
    const result = updateLive(git, repo === null ? opts : { ...opts, repo })
    if (liveDir !== null) writeTick(liveDir, undefined)
    return result
  } catch (error) {
    if (liveDir !== null) writeTick(liveDir, error instanceof Error ? error.message : String(error))
    throw error
  }
}

/** The worktree this file runs from, when it is the picker-live one (the update job runs from there, #589); null for any other checkout. */
function runningLiveDir(): string | null {
  const dir = dirname(dirname(fileURLToPath(import.meta.url)))
  return basename(dir) === 'picker-live' ? dir : null
}

function writeTick(liveDir: string, error: string | undefined): void {
  try {
    writeUpdaterTick(liveDir, { at: new Date().toISOString(), ...(error === undefined ? {} : { error }) })
  } catch {
    // The heartbeat is advisory; a failed write never fails an update.
  }
}

export function main(): void {
  const result = runUpdateTick(nodeGitRunner(), { kickstart: defaultKickstart(), envFile: defaultEnvFile(), ciGate: defaultCiGate(), laneHold: defaultLaneHold() })
  if (result.status === 'build-failed') process.exitCode = 1
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main()
}
