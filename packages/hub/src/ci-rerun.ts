// The hub's rerun of a PR head's failed CI jobs, for the launch class's no-push retry (automation-launch-rules.ts `fixRetries`). Every call goes through the hub's gh runner.
import { Conflict } from '@feathersjs/errors'
import type { GitHubPort } from '../../../src/ports/types.ts'

/** The conclusions of a finished workflow run that `gh run rerun --failed` has jobs to rerun for. */
const RERUNNABLE = new Set(['failure', 'timed_out', 'startup_failure'])
/** A run cancelled on the head (a concurrency group, a runner lost) has no failed job and no push will start it again, so it is rerun whole. */
const CANCELLED = 'cancelled'

/**
 * Lists the workflow runs of `headSha`, then reruns the failed jobs of each run that finished red (`gh run rerun <run-id> --failed`) and every job of each run cancelled on the head (`gh run rerun <run-id>`). Throws when no run on the head finished red, or when gh refuses a rerun,
 * so the rule records the try as failed. A run still in progress is left alone: GitHub refuses to rerun it.
 */
export function ciRerunWith(gh: Pick<GitHubPort, 'run'>): { rerunFailed(repo: string, headSha: string): Promise<void>; refreshChecks(repo: string, prNumber: number, headSha: string): Promise<void>; rerunRelease(repo: string, headSha: string, kind: 'ci' | 'smoke'): Promise<number> } {
  return {
    async rerunFailed(repo, headSha) {
      const listed = await gh.run(['run', 'list', '--repo', repo, '--commit', headSha, '--json', 'databaseId,status,conclusion', '--limit', '50'])
      const runs = JSON.parse(listed.stdout || '[]') as Array<{ databaseId?: number; status?: string; conclusion?: string | null }>
      const red = runs.flatMap((run) => (run.status === 'completed' && run.conclusion != null && (RERUNNABLE.has(run.conclusion) || run.conclusion === CANCELLED) && typeof run.databaseId === 'number' ? [{ id: run.databaseId, cancelled: run.conclusion === CANCELLED }] : []))
      if (red.length === 0) throw new Error(`no finished workflow run on ${headSha} of ${repo} failed`)
      for (const run of red) await gh.run(['run', 'rerun', String(run.id), ...(run.cancelled ? [] : ['--failed']), '--repo', repo])
    },
    /**
     * docketship#5083: the Stalled panel's Retry CI and Rerun smoke on a held release. `ci` reruns the failed jobs of each run on develop's head that finished red (the cancelled ones whole), as `rerunFailed` does;
     * `smoke` reruns each finished run on that head whose workflow is a smoke test (`/smoke/i`), whatever its conclusion, since a green one may predate the last merge. A run still going is left alone.
     * Answers how many runs it reran; throws a Conflict, and writes nothing, when no run on the head fits.
     */
    async rerunRelease(repo, headSha, kind) {
      const listed = await gh.run(['run', 'list', '--repo', repo, '--commit', headSha, '--json', 'databaseId,name,workflowName,status,conclusion', '--limit', '50'])
      const runs = JSON.parse(listed.stdout || '[]') as Array<{ databaseId?: number; name?: string; workflowName?: string; status?: string; conclusion?: string | null }>
      const finished = runs.flatMap((run) => (run.status === 'completed' && typeof run.databaseId === 'number' ? [{ id: run.databaseId, name: `${run.workflowName ?? ''} ${run.name ?? ''}`, conclusion: run.conclusion ?? '' }] : []))
      const chosen = kind === 'smoke'
        ? finished.filter((run) => /smoke/i.test(run.name)).map((run) => ({ id: run.id, whole: true }))
        : finished.filter((run) => RERUNNABLE.has(run.conclusion) || run.conclusion === CANCELLED).map((run) => ({ id: run.id, whole: run.conclusion === CANCELLED }))
      if (chosen.length === 0) {
        const at = `${headSha.slice(0, 7)} of ${repo}`
        if (kind === 'smoke') throw new Conflict(`no finished smoke run on ${at} to rerun`)
        // Live, 2026-12-22: a press while develop's Pipeline was running, and on a repo with no workflow, both read "no failed run"; each now names its own cause.
        const going = [...new Set(runs.filter((run) => run.status !== 'completed').map((run) => run.workflowName ?? run.name ?? 'a run'))]
        if (runs.length === 0) throw new Conflict(`${at} has no workflow run, so there is nothing to rerun`)
        if (going.length > 0) throw new Conflict(`CI on ${at} is still running (${going.join(', ')}), so there is no failed run to rerun yet`)
        throw new Conflict(`no finished workflow run on ${at} failed`)
      }
      for (const run of chosen) await gh.run(['run', 'rerun', String(run.id), ...(run.whole ? [] : ['--failed']), '--repo', repo])
      return chosen.length
    },
    /**
     * docketship#4112: starts a fresh `pull_request` run of every workflow on the PR by pushing an empty commit onto its head branch. `gh run rerun` cannot do this: a rerun keeps the first run's merge commit and
     * event payload, so it reads the workflow file the base branch had then and the PR body the PR had then. The new commit is a child of the live head and the ref moves by fast-forward only. Throws a Conflict,
     * and writes nothing, for a PR from a fork (no push access) and for a PR whose head is no longer `headSha` (the page's head).
     */
    async refreshChecks(repo, prNumber, headSha) {
      const read = await gh.run(['pr', 'view', String(prNumber), '--repo', repo, '--json', 'headRefName,headRefOid,isCrossRepository'])
      const pr = JSON.parse(read.stdout) as { headRefName?: string; headRefOid?: string; isCrossRepository?: boolean }
      if (pr.isCrossRepository === true) throw new Conflict(`#${prNumber} comes from a fork, so the hub cannot push a commit to start fresh checks`)
      if (typeof pr.headRefName !== 'string' || typeof pr.headRefOid !== 'string') throw new Conflict(`#${prNumber} has no head branch to push to`)
      if (pr.headRefOid !== headSha) throw new Conflict(`The head moved to ${pr.headRefOid.slice(0, 7)} since this page read it; its checks are already running on the new head`)
      const tree = (await gh.run(['api', `repos/${repo}/git/commits/${headSha}`, '--jq', '.tree.sha'])).stdout.trim()
      const created = (await gh.run(['api', `repos/${repo}/git/commits`, '-f', 'message=chore: re-run checks (empty commit)', '-f', `tree=${tree}`, '-f', `parents[]=${headSha}`, '--jq', '.sha'])).stdout.trim()
      await gh.run(['api', `repos/${repo}/git/refs/heads/${pr.headRefName}`, '-X', 'PATCH', '-f', `sha=${created}`, '-F', 'force=false'])
    },
  }
}
