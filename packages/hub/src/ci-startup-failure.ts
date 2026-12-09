// reqts/self-healing.md invariant `ci-startup-failure`: on 2026-11-09 GitHub Actions ended every workflow run of three new PRs as `failure` with zero jobs, and the PRs sat with no test or gate check.
// The event is a webhook `check_suite completed` delivery (`onCheckSuiteCompleted` of the hub's github; the App subscribes to `check_suite`, not `workflow_run`). A failed suite on a PR head lists the
// workflow runs of that sha through the hub's `gh`; a failed run whose jobs list has `total_count` 0 never started, and `gh run rerun <id>` restarts it, in the heal runner (once per PR per 24 h, `key`
// the runs). One rerun per run id. It writes only while the hub holds the github lease. It owns no timer and never throws.
import { HEAL_INVARIANTS } from '../../../src/core/heal.ts'
import { prKeyOf } from '../../../src/core/model.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { HubHeal } from './heal.ts'

export interface FinishedCheckSuite {
  repo: string
  headSha: string
  conclusion: string
  /** The numbers of the PRs whose head is this sha. Empty for a suite on a plain branch push. */
  pullRequests: readonly number[]
}

export interface CiStartupFailureOptions {
  heal: Pick<HubHeal, 'run'>
  /** The hub's `gh`. */
  gh: Pick<GitHubPort, 'run'>
  /** True while the store names this hub the github class's owner. Absent: the caller vouches for it. */
  holds?: () => Promise<boolean>
  warn?: (message: string) => void
}

export interface CiStartupFailure {
  /** Reruns each failed run of the suite's head sha that has no jobs. A failure is logged and never thrown. */
  onCheckSuiteCompleted(suite: FinishedCheckSuite): Promise<void>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createCiStartupFailure(options: CiStartupFailureOptions): CiStartupFailure {
  const warn = options.warn ?? (() => undefined)
  /** The run ids this hub process already rerun (the heal runner's 24 h cap covers a restart). */
  const rerun = new Set<string>()
  return {
    async onCheckSuiteCompleted(suite) {
      if (suite.conclusion !== 'failure' || suite.pullRequests.length === 0) return
      try {
        if (options.holds !== undefined && !(await options.holds())) return
        const listed = JSON.parse((await options.gh.run(['api', `repos/${suite.repo}/actions/runs?head_sha=${suite.headSha}`], { repo: suite.repo })).stdout) as { workflow_runs?: Array<{ id?: unknown; conclusion?: unknown }> }
        const stuck: number[] = []
        for (const run of listed.workflow_runs ?? []) {
          if (run.conclusion !== 'failure' || typeof run.id !== 'number' || rerun.has(`${suite.repo}#${run.id}`)) continue
          const jobs = JSON.parse((await options.gh.run(['api', `repos/${suite.repo}/actions/runs/${run.id}/jobs`], { repo: suite.repo })).stdout) as { total_count?: unknown }
          if (jobs.total_count === 0) stuck.push(run.id)
        }
        if (stuck.length === 0) return
        for (const id of stuck) rerun.add(`${suite.repo}#${id}`)
        // The heal runner caps one repair per PR per 24 h, so one repair reruns every zero-job run of the head.
        await options.heal.run(
          { subject: prKeyOf(suite.repo, suite.pullRequests[0] as number), invariant: 'ci-startup-failure', cause: stuck.map((id) => `run:${id}`).join(','), reversal: HEAL_INVARIANTS['ci-startup-failure']?.reversal ?? '' },
          async () => {
            for (const id of stuck) await options.gh.run(['run', 'rerun', String(id), '--repo', suite.repo], { repo: suite.repo })
          },
        )
      } catch (error) {
        warn(`hub heal: ci-startup-failure for ${suite.repo}@${suite.headSha.slice(0, 7)} failed: ${errorText(error)}`)
      }
    },
  }
}
