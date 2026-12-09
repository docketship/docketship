// docketship#4566: a repo's `pre_merge` command, run by the merge lane before it merges. flux requires `scripts/merge-audit.sh <pr>` for every automatic merge, and the lane merged 95 flux PRs
// without running it. The command and the files it reads come from the PR's base branch tip, so a PR cannot edit the check that gates its own merge.
import { z } from 'zod'
import type { GitHubPort } from '../ports/index.js'
import { MergeRefusedError } from './merge-pr.js'
import { REPO_FILE_PATH, policyFrom } from '../policy/repo-file.js'
import { errorMessage } from '../util/errors.js'

/** The lines of a failed command's output a refusal carries (the row log shows them). */
const PRE_MERGE_TAIL_LINES = 20
const DEFAULT_TIMEOUT_MS = 5 * 60_000
const NOT_FOUND = /HTTP 404|Not Found/

/** One lane merge the hook gates: the PR, its base branch and the head sha the lane will merge. */
interface PreMergeRun {
  repo: string
  number: number
  base: string
  headSha: string
}

/** Resolves when the merge may go out; rejects with a retryable {@link MergeRefusedError} when it may not. */
export type PreMerge = (run: PreMergeRun) => Promise<void>

interface PreMergeDeps {
  /** Reads on the App installation token (the merger's reads). */
  gh: Pick<GitHubPort, 'run'>
  /** A scratch checkout of `sha` of `repo`, which the hook removes when the command ends. */
  checkoutAt(repo: string, sha: string): Promise<{ dir: string; cleanup(): Promise<void> }>
  /** Runs `command` in `cwd` with `env` added to the machine's own; `code` is null when the command was killed or never exited. */
  exec(command: string, opts: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<{ code: number | null; output: string; timedOut?: boolean }>
}

const BranchSchema = z.object({ commit: z.object({ sha: z.string().min(1) }) })

const tailOf = (output: string): string => output.trimEnd().split('\n').slice(-PRE_MERGE_TAIL_LINES).join('\n')

export function createPreMerge({ gh, checkoutAt, exec }: PreMergeDeps): PreMerge {
  /** A failed read, checkout or run clears on its own (a GitHub blip, a busy disk), so the lane asks again on a later pass. */
  const retry = (message: string): MergeRefusedError => new MergeRefusedError(message, { retryable: true })

  return async ({ repo, number, base, headSha }) => {
    let tip: string
    try {
      tip = BranchSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/branches/${encodeURIComponent(base)}`], { repo })).stdout)).commit.sha
    } catch (error) {
      throw retry(`pre_merge: could not read the tip of ${base} for #${number}: ${errorMessage(error)}`)
    }
    let text: string
    try {
      text = (await gh.run(['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${repo}/contents/${REPO_FILE_PATH}?ref=${tip}`], { repo })).stdout
    } catch (error) {
      if (NOT_FOUND.test(errorMessage(error))) return
      throw retry(`pre_merge: could not read ${REPO_FILE_PATH} at ${tip.slice(0, 7)} for #${number}: ${errorMessage(error)}`)
    }
    const parsed = policyFrom(repo, text)
    // A file the schema rejects may hold a `pre_merge` the lane cannot read, so it is not a file with the key unset (docketship#4603). The file is on the base branch, so a later pass reads the fixed file.
    if ('invalid' in parsed) throw retry(`pre_merge: ${parsed.invalid} at ${tip.slice(0, 7)}, so the lane cannot tell whether #${number} needs a pre_merge command; no merge sent`)
    const preMerge = parsed.policy.pre_merge
    if (preMerge === undefined) return

    const timeoutMs = preMerge.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number.parseInt(preMerge.timeout, 10) * 60_000
    const limit = `${timeoutMs / 60_000}m`
    const command = `${preMerge.cmd} ${number}`
    let checkout: Awaited<ReturnType<PreMergeDeps['checkoutAt']>>
    try {
      checkout = await checkoutAt(repo, tip)
    } catch (error) {
      throw retry(`pre_merge: could not check out ${tip.slice(0, 7)} of ${base} for #${number}: ${errorMessage(error)}`)
    }
    try {
      let result: Awaited<ReturnType<PreMergeDeps['exec']>>
      try {
        result = await exec(command, { cwd: checkout.dir, env: { DOCKETSHIP_PR: String(number), DOCKETSHIP_REPO: repo, DOCKETSHIP_HEAD_SHA: headSha, DOCKETSHIP_BASE: base, DOCKETSHIP_BASE_SHA: tip }, timeoutMs })
      } catch (error) {
        throw retry(`pre_merge: \`${command}\` could not start for #${number}: ${errorMessage(error)}`)
      }
      if (result.code === 0) return
      const why = result.timedOut === true ? `timed out after ${limit}` : result.code === null ? 'was stopped before it exited' : `failed (exit ${result.code})`
      throw retry(`pre_merge: \`${command}\` ${why} for #${number}\n${tailOf(result.output)}`)
    } finally {
      await checkout.cleanup().catch(() => undefined)
    }
  }
}
