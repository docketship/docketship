// docketship#951: the real observer behind `verify-daily`. It puts the `origin/develop` head of the repo's checkout in a scratch worktree, builds it,
// starts that build's sandbox, reads the page once with `drive snapshot`, and removes the sandbox and the worktree. A step that fails after the
// worktree exists becomes a `snapshot: { error }`, so the feature files are still checked for drift. A flux checkout (`scripts/flux-ctl`) is observed through its
// read-only journeys alone (docketship#4171). A checkout with neither a flux script nor the picker's `ACTION_SPEC` has no feature map (docketship#4172). Most tests inject `observe`; tests/integration/verify-daily-flux-journeys.test.ts runs this one on fake ports.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { retryHalfWrittenWorktree, retryLostRefLock, SLOW_GIT_TIMEOUT_MS } from '../producer/common/git.js'
import { ports } from '../ports/index.js'
import type { RegistryProject } from '../config/registry.js'
import type { DriveSnapshot } from '../sandbox/drive-snapshot.js'
import type { DailyObservation } from '../cli/commands/verify-daily-cli.js'
import { parseActionOps, parseSubcommands } from './feature-map.js'
import { FLUX_CTL, FLUX_JOURNEY_ARGS, parseFluxJourneys, type FluxJourneyRun } from './flux-journeys.js'
import { readFeatureNames } from './journeys.js'

const BRANCH = 'develop'
const SHORT_MS = 120_000
const BUILD_MS = 600_000

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''

async function git(dir: string, args: string[], timeoutMs = SHORT_MS): Promise<string> {
  return (await ports().git.run(['-C', dir, ...args], { timeoutMs })).stdout.trim()
}

/** A failed child's first message line is its command line; the last stderr lines say why it failed. */
function childFailure(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr
  const why = typeof stderr === 'string' ? stderr.trim().split('\n').slice(-2).join(' / ') : ''
  return why === '' ? message(error) : why
}

/** Installs and builds the worktree, starts its sandbox, reads the page and stops the sandbox. Any failure is the returned `error`. */
async function driveSandbox(scratch: string, log: (line: string) => void): Promise<DriveSnapshot | { error: string }> {
  const cli = join(scratch, 'dist', 'cli.js')
  const node = (args: string[], timeoutMs = SHORT_MS) => ports().env.run(process.execPath, [cli, ...args], { cwd: scratch, timeoutMs })
  let stateDir: string | undefined
  try {
    await ports().env.run('pnpm', ['install', '--frozen-lockfile'], { cwd: scratch, timeoutMs: BUILD_MS })
    await ports().env.run('pnpm', ['build'], { cwd: scratch, timeoutMs: BUILD_MS })
    stateDir = (JSON.parse((await node(['sandbox', 'up', '--json'])).stdout) as { stateDir: string }).stateDir
    const snapshot = JSON.parse((await node(['drive', 'snapshot', '--dir', stateDir])).stdout) as DriveSnapshot
    if (!Array.isArray(snapshot.rows)) throw new Error('drive snapshot printed no rows array')
    return snapshot
  } catch (error) {
    return { error: childFailure(error) }
  } finally {
    if (stateDir !== undefined) {
      try {
        await node(['sandbox', 'down', '--dir', stateDir])
      } catch (error) {
        log(`verify-daily: sandbox down failed for ${stateDir}: ${message(error)}`)
      }
    }
  }
}

/** docketship#4171: runs flux's read-only journeys once in the checkout. A checkout with no `scripts/flux-ctl` has none, and a non-zero exit still prints the JSON the parse reads. */
async function runFluxJourneys(scratch: string, env: NodeJS.ProcessEnv): Promise<FluxJourneyRun | undefined> {
  const script = join(scratch, FLUX_CTL)
  if (!existsSync(script)) return undefined
  try {
    const done = await ports().env.run(script, FLUX_JOURNEY_ARGS, { cwd: scratch, env, timeoutMs: BUILD_MS })
    return parseFluxJourneys({ stdout: done.stdout, stderr: done.stderr, code: 0 })
  } catch (error) {
    const failed = error as { stdout?: unknown; stderr?: unknown; code?: unknown }
    return parseFluxJourneys({
      stdout: typeof failed.stdout === 'string' ? failed.stdout : '',
      stderr: typeof failed.stderr === 'string' ? failed.stderr : message(error),
      code: typeof failed.code === 'number' ? failed.code : null,
    })
  }
}

/** docketship#4285: the remote has no `develop` branch, so there is nothing to drive. */
export class MissingBranchError extends Error {
  constructor(readonly branch: string) {
    super(`the remote has no ${branch} branch`)
  }
}

/** Fetches `origin/develop`. When the fetch fails, one `ls-remote` tells a missing branch (empty answer) from any other failure, which is rethrown as the fetch's own error. */
async function fetchBranch(dir: string): Promise<void> {
  try {
    await retryLostRefLock(`the verify-daily fetch of origin/${BRANCH} in ${dir}`, () => git(dir, ['fetch', 'origin', BRANCH]))
  } catch (fetchError) {
    let listed: string
    try {
      listed = await git(dir, ['ls-remote', '--heads', 'origin', BRANCH])
    } catch {
      throw fetchError
    }
    if (listed === '') throw new MissingBranchError(BRANCH)
    throw fetchError
  }
}

/** `ref` absent: fetches and drives `origin/develop`. A `ref` is driven as given, with no fetch (a check of a branch before it merges). */
export async function observeDevelopHead(project: RegistryProject, _repo: string, log: (line: string) => void = () => undefined, ref?: string, env: NodeJS.ProcessEnv = ports().env.all()): Promise<DailyObservation> {
  if (ref === undefined) await fetchBranch(project.dir)
  const scratch = mkdtempSync(join(tmpdir(), 'docketship-verify-daily-'))
  await retryHalfWrittenWorktree(`the verify-daily scratch worktree of ${project.dir}`, () => git(project.dir, ['worktree', 'add', '--detach', scratch, ref ?? `refs/remotes/origin/${BRANCH}`]))
  try {
    const head = await git(scratch, ['rev-parse', 'HEAD'])
    // docketship#4171: a checkout with `scripts/flux-ctl` is flux, which has no picker sandbox or `ACTION_SPEC` to drive. Its observation is its read-only journeys.
    const flux = await runFluxJourneys(scratch, env)
    if (flux !== undefined) return { head, features: [], source: { actions: [], subcommands: [] }, snapshot: { error: 'a flux checkout has no picker sandbox' }, journeys: flux }
    // docketship#4172: a registry repo that is not docketship has neither file; reading them would end the run in ENOENT.
    if (!existsSync(join(scratch, 'src', 'core', 'action-spec.ts')) || !existsSync(join(scratch, 'src', 'cli', 'commands.ts'))) {
      return { head, features: [], source: { actions: [], subcommands: [] }, snapshot: { error: 'the checkout has no picker feature map' }, noFeatureMap: true }
    }
    const featuresDir = join(scratch, 'verify', 'features')
    const features = readFeatureNames(featuresDir).map((feature) => ({ feature, text: readFileSync(join(featuresDir, `${feature}.md`), 'utf8') }))
    const source = {
      actions: parseActionOps(readFileSync(join(scratch, 'src', 'core', 'action-spec.ts'), 'utf8')),
      subcommands: parseSubcommands(readFileSync(join(scratch, 'src', 'cli', 'commands.ts'), 'utf8')),
    }
    return { head, features, source, snapshot: await driveSandbox(scratch, log) }
  } finally {
    try {
      await git(project.dir, ['worktree', 'remove', '--force', scratch], SLOW_GIT_TIMEOUT_MS)
    } catch (error) {
      log(`verify-daily: could not remove the scratch worktree ${scratch}: ${message(error)}`)
    }
  }
}
