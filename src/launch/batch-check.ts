// docketship#4685 (reqts/merge-batch.md): the local runner of the `checks.batch` checks of a merge batch's candidate sha. The hub pushes `docketship/batch/<id>`; this repo's pipeline runs only on develop,
// main and PR heads, and the epic bars new Actions minutes, so the agent that holds the checkout runs each named check in a scratch worktree of the candidate sha and posts one commit status per name.
// The status context is the name in `checks.batch`, the key the lane reads on the candidate (`rollupVerdict` over the sha's contexts).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { BATCH_CHECK_COMMANDS, batchLogName } from '../core/batch-check-commands.js'
import { checkoutEnv, ghRead, type DoneCheckIo } from '../done-check/done-check.js'
import { policyFrom, REPO_FILE_PATH } from '../policy/repo-file.js'

/** How long one batch check's command may run. The lane's own `test_timeout` (default 45m) starts when the candidate is built, so the longest check stays under it. */
const BATCH_CHECK_TIMEOUT_MS = 40 * 60_000

export interface BatchCheckRun {
  passed: boolean
  /** The candidate sha the run was at. */
  sha: string
  description: string
  /** The final state posted for each name, in the order of `checks.batch`. */
  results: ReadonlyArray<{ context: string; state: 'success' | 'failure' | 'error'; description: string; /** docketship#5151: where the whole output of a red check was written; absent for a check that passed or when no log directory was given. */ logFile?: string }>
}

const post = (io: DoneCheckIo, repo: string, sha: string, context: string, state: 'pending' | 'success' | 'failure' | 'error', description: string, signal?: AbortSignal) =>
  ghRead(io, ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${context}`, '-f', `description=${description.slice(0, 140)}`], signal)

const tailOf = (output: string): string => output.trim().split('\n').slice(-1)[0]?.trim() ?? ''

/** docketship#5151: the first test file a vitest run reports as failing (` FAIL  tests/unit/a.test.ts > suite > name`), or null. */
const FAILING_FILE_RE = /^\s*FAIL\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)/m
const firstFailingFile = (output: string): string | null => FAILING_FILE_RE.exec(output)?.[1] ?? null

/**
 * Runs every `checks.batch` check of the checkout of `sha` and posts its statuses: `pending` for all names first (so the lane reads the batch as running at once), then `success`, `failure` or `error` as each
 * command ends. A failed check does not stop the later ones; the batch reads red on the first failure either way and every name reports. An aborted run (the hub dropped the batch) posts nothing more and rejects with the signal's reason.
 */
export async function runBatchCheck(repo: string, sha: string, io: DoneCheckIo, opts: { signal?: AbortSignal; timeoutMs?: number; /** docketship#5151: where a red check's whole output is written, as `batchLogName(check, sha)`. Absent: no log is kept. */ logDir?: string } = {}): Promise<BatchCheckRun> {
  const { signal } = opts
  if (io.checkoutAt === undefined) throw new Error('this machine cannot check out a pushed commit')
  const checkout = await io.checkoutAt(sha, signal)
  try {
    const file = path.join(checkout.dir, REPO_FILE_PATH)
    const parsed = existsSync(file) ? policyFrom(repo, readFileSync(file, 'utf8')) : { invalid: `${REPO_FILE_PATH} is missing from ${sha.slice(0, 7)}` }
    if ('invalid' in parsed) return { passed: false, sha, description: `${REPO_FILE_PATH} at ${sha.slice(0, 7)}: ${parsed.invalid}`, results: [] }
    const names = parsed.policy.checks?.batch ?? []
    if (names.length === 0) return { passed: false, sha, description: `${REPO_FILE_PATH} at ${sha.slice(0, 7)} names no checks.batch check`, results: [] }
    for (const name of names) await post(io, repo, sha, name, 'pending', 'queued on the candidate branch', signal)
    const { env, nodeMissing, cleanup } = checkoutEnv(checkout.dir, io)
    const results: Array<BatchCheckRun['results'][number]> = []
    try {
      for (const name of names) {
        signal?.throwIfAborted()
        const command = BATCH_CHECK_COMMANDS[name]
        const done = async (state: 'success' | 'failure' | 'error', description: string, logFile?: string): Promise<void> => {
          results.push({ context: name, state, description, ...(logFile === undefined ? {} : { logFile }) })
          await post(io, repo, sha, name, state, description, signal)
        }
        if (command === undefined) {
          await done('error', `no command is known for ${name}`)
          continue
        }
        if (nodeMissing !== null) {
          await done('error', nodeMissing)
          continue
        }
        // docketship#5151: `result.output` holds only the last lines, so every line is kept as it arrives and a red check writes them all to its log.
        const lines: string[] = []
        const result = await io.exec(command, { cwd: checkout.dir, env, input: '', timeoutMs: opts.timeoutMs ?? BATCH_CHECK_TIMEOUT_MS, onLine: (line) => void lines.push(line), ...(signal === undefined ? {} : { signal }) })
        // An abort kills the command, which reads as a failed exit; the run stops here instead of posting that.
        signal?.throwIfAborted()
        if (result.code === 0) {
          await done('success', 'passed on the candidate')
          continue
        }
        const logFile = writeLog(opts.logDir, batchLogName(name, sha), lines, result.output)
        const failing = firstFailingFile(lines.length > 0 ? lines.join('\n') : result.output)
        const reason = result.timedOut === true ? `timed out: ${command}` : `exit ${result.code ?? 'none'}: ${failing === null ? tailOf(result.output) || command : `first failing test ${failing}`}`
        await done('failure', reason, logFile)
      }
    } finally {
      cleanup()
    }
    const failing = results.filter((r) => r.state !== 'success').map((r) => r.context)
    return { passed: failing.length === 0, sha, description: failing.length === 0 ? `${results.length} batch checks passed` : `not passing: ${failing.join(', ')}`, results }
  } finally {
    await checkout.cleanup()
  }
}

/** docketship#5151: writes `lines` (or, when the runner gave none, the output tail) to `dir/name`; returns the path, or undefined when no directory was given or the write failed (a log that cannot be written must not change the status the lane reads). */
function writeLog(dir: string | undefined, name: string, lines: readonly string[], fallback: string): string | undefined {
  if (dir === undefined) return undefined
  try {
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    writeFileSync(file, `${lines.length > 0 ? lines.join('\n') : fallback.trimEnd()}\n`)
    return file
  } catch {
    return undefined
  }
}
