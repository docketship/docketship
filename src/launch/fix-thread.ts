import { createHash } from 'node:crypto'
import { z } from 'zod'
import { BATCH_CHECK_COMMANDS, batchLogName } from '../core/batch-check-commands.js'
import { collapseContexts, isFailedConclusion } from '../core/checks.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import type { GitHubPort } from '../ports/index.js'
import type { WorktreeTarget } from './worktree.js'
import { renderTemplate } from '../templates/templates.js'

import { errorFirstLine } from '../util/errors.js'
// INBOX-8 (#27, reqts/inbox-8-fix-button.md): the worktree target and first message of a Fix thread.
// Checks and merged PRs are read through `gh` when the owner clicks Fix, never in the poll loop.

const PR_ID = /^pr:(.+)#(\d+)$/
const ENV_ID = /^env:([^@]+)@(.+)$/

/**
 * INBOX-8: a PR row's own head branch (fetched from origin), or a new `fix/<env-branch>-<sha7>` branch from the env's sha.
 * docketship#703: a story or epic row has no override; the runner uses its default per-button `fix` worktree.
 */
export function fixTarget(option: ActionTarget): WorktreeTarget | undefined {
  if (option.kind === 'error') {
    const slug = option.id.replace(/^error:/, '')
    return { branch: `fix/error-${slug}`, dirName: `fix-error-${slug}` }
  }
  if (option.kind === 'pr') {
    if (option.headRef === undefined || option.prNumber === undefined) throw new Error(`pr row ${option.id} has no head branch to fix`)
    return { branch: option.headRef, dirName: `fix-pr-${option.prNumber}`, remote: true }
  }
  if (option.kind === 'env') {
    if (option.branch === undefined || option.sha === undefined) throw new Error(`env row ${option.id} has no branch or sha to fix`)
    const sha7 = option.sha.slice(0, 7)
    return { branch: `fix/${option.branch}-${sha7}`, dirName: `fix-${option.branch.replace(/\//g, '-')}-${sha7}`, from: option.sha }
  }
  return undefined
}

type Read<T> = { ok: true; value: T } | { ok: false; error: string }

async function read<T>(fetch: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await fetch() }
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issue = error.issues[0]
      return { ok: false, error: issue === undefined ? 'unexpected response shape' : `${issue.path.join('.') || 'response'}: ${issue.message}` }
    }
    return { ok: false, error: errorFirstLine(error) }
  }
}

const CheckRunsSchema = z.object({
  check_runs: z.array(
    z.object({ name: z.string(), conclusion: z.string().nullable(), started_at: z.string().nullish(), completed_at: z.string().nullish(), html_url: z.string().nullish(), details_url: z.string().nullish() }),
  ),
})
const PullSchema = z.object({ head: z.object({ sha: z.string().min(1) }) })
const MergedSchema = z.array(z.object({ number: z.number(), title: z.string(), url: z.string() }))

interface FailedCheck {
  name: string
  url: string | null
}

/**
 * docketship#4280: only the newest run of each check name counts (`collapseContexts`, #1927), so a cancelled run that a newer run of the same check on this head replaced is not a failing check.
 * `collapseContexts` also drops the names on `IGNORED_CHECKS`.
 */
async function failingChecks(gh: Pick<GitHubPort, 'run'>, repo: string, sha: string): Promise<FailedCheck[]> {
  const runs = CheckRunsSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`])).stdout))
  const newest = collapseContexts(
    runs.check_runs.map((run) => ({ __typename: 'CheckRun', name: run.name, conclusion: run.conclusion, startedAt: run.started_at ?? null, completedAt: run.completed_at ?? null, url: run.html_url ?? run.details_url ?? null })),
  )
  return newest.filter((run) => isFailedConclusion(run.conclusion)).map((run) => ({ name: run.name, url: run.url }))
}

/** docketship#888: the failing log a Fix thread starts from, so the thread need not run `gh run view` itself. */
const LOG_LINES = 200
const JOB_URL = /\/actions\/runs\/(\d+)\/job\/(\d+)/

async function failingLogLines(gh: Pick<GitHubPort, 'run'> | undefined, repo: string | undefined, checks: Read<FailedCheck[]>): Promise<string[]> {
  if (!checks.ok || repo === undefined) return []
  const out: string[] = []
  for (const check of checks.value) {
    const job = JOB_URL.exec(check.url ?? '')
    if (job?.[1] === undefined || job[2] === undefined) continue
    const log = await read(async () => (gh === undefined ? noGh() : (await gh.run(['run', 'view', job[1] as string, '--repo', repo, '--job', job[2] as string, '--log-failed'])).stdout))
    out.push('', `${check.name} log (last ${LOG_LINES} lines):`, ...(log.ok ? log.value.trimEnd().split('\n').slice(-LOG_LINES) : [`could not read the log: ${log.error}`]))
  }
  return out
}

const NO_GH = 'no gh runner is wired on this bridge'
const noGh = (): never => {
  throw new Error(NO_GH)
}

function checksLines(result: Read<FailedCheck[]>): string[] {
  if (!result.ok) return [`Failing checks: could not read the failing checks: ${result.error}`]
  if (result.value.length === 0) return ['Failing checks: none reported by the check-runs API.']
  return ['Failing checks:', ...result.value.map((check) => `- ${check.name}: ${check.url ?? 'no log URL'}`)]
}

/** INBOX-8: the first message for a PR row's Fix thread. */
/** docketship#2433: the first message for a PR held on open `ai-review` findings: fix each listed finding, push, and post an updated findings block at the new head sha. */
function findingsMessage(option: ActionTarget, findings: NonNullable<ActionTarget['aiFindings']>): string {
  const list = findings.open.map((f) => `- ${f.id} (${f.level}): ${f.title}`).join('\n')
  return renderTemplate('fix-ai-findings', {
    prUrl: option.prUrl ?? option.url ?? option.id,
    title: option.title,
    headRef: option.headRef ?? 'the head branch',
    headSha: option.headSha ?? 'the current head',
    procedure: findings.procedure,
    levels: findings.levels.join(', '),
    findings: list,
    exampleId: findings.open[0]?.id ?? 'f1',
    exampleLevel: findings.levels[0] ?? 'M',
  })
}

/** docketship#5151: where the whole output of the red batch checks is. `batch-logs` sits in the state directory of the machine that ran the batch (the directory that holds `picker.db`). */
function batchFailedLine(option: ActionTarget, repo: string | undefined): string {
  const sha = option.batchCandidateSha
  const names = Object.keys(BATCH_CHECK_COMMANDS)
  const logs =
    sha === undefined
      ? `one file per red check, named \`<check>-<candidate sha>.log\` (for example \`${batchLogName('batch/test', '<candidate sha>')}\`); the hub did not record the candidate sha, so run \`ls -t batch-logs | head\` there and open the newest file of the red check`
      : `the candidate sha is ${sha}; one file per red check: ${names.map((name) => `\`batch-logs/${batchLogName(name, sha)}\``).join(', ')} (a check that passed has no file)`
  return `A merge batch blamed this pull request: it failed the batch run. Its own checks pass because the batch checks run on a candidate that merges it with the pull requests ahead of it (a \`docketship/batch/<id>\` branch the lane deletes when the batch ends, with no GitHub Actions run). The agent that ran the checks kept each red check's whole output in \`batch-logs/\` of its docketship state directory: ${logs}. Read that log first for the failing test. Then reproduce it locally: \`git merge origin/${option.baseRef ?? 'develop'}\` into this branch and run the repo's batch checks${repo === undefined ? '' : ` (${repo})`}, fix what fails, and push to ${option.headRef ?? 'the head branch'}.`
}

async function prMessage(option: ActionTarget, gh: Pick<GitHubPort, 'run'> | undefined): Promise<string> {
  if (option.aiFindings !== undefined) return findingsMessage(option, option.aiFindings)
  const match = PR_ID.exec(option.id)
  const repo = match?.[1]
  const number = match?.[2]
  const base = option.baseRef ?? 'its base branch'
  const merge =
    option.mergeable === 'CONFLICTING' ? `conflicts with ${base}` : option.mergeable === 'MERGEABLE' ? `no conflicts with ${base}` : 'mergeability not computed yet'
  const checks = await read(async () => {
    if (gh === undefined || repo === undefined || number === undefined) return noGh()
    const pull = PullSchema.parse(JSON.parse((await gh.run(['api', `repos/${repo}/pulls/${number}`])).stdout))
    return failingChecks(gh, repo, pull.head.sha)
  })
  const logs = await failingLogLines(gh, repo, checks)
  return [
    `Fix pull request #${option.prNumber ?? number} "${option.title}": ${option.prUrl ?? option.url ?? option.id}`,
    ...(option.closes ?? []).map((story) => `Story: https://github.com/${story.id.replace('#', '/issues/')}`),
    `Head: ${option.headRef ?? 'unknown'}`,
    `Base: ${base}`,
    `Merge state: ${merge}`,
    `Diff: run \`git diff origin/${option.baseRef ?? 'develop'}...HEAD\` for the change under review.`,
    ...checksLines(checks),
    ...logs,
    ...(option.reviewDecision === 'CHANGES_REQUESTED' ? ['Changes requested by review: read the review comments on the pull request and address each one.'] : []),
    // docketship#3983: a queue failure runs on the queue's temporary branch, so the PR's own checks do not show it.
    ...(option.queueEjected === true ? [`GitHub removed this pull request from the merge queue. A queue failure does not show in the pull request's own checks: read the failed merge_group run (\`gh run list --repo ${repo ?? '<owner/repo>'} --event merge_group\`, the queue branch is \`gh-readonly-queue/${option.baseRef ?? 'develop'}/pr-${number ?? '<number>'}-<sha>\`), fix what it failed on, and push to ${option.headRef ?? 'the head branch'}.`] : []),
    // docketship#4085: the PR passed its own checks and failed the batch checks on a candidate that merges it with the PRs ahead of it, so its own checks do not show the failure.
    // docketship#5151: the batch checks run on the agent's machine, so no Actions run exists; the agent keeps each red check's whole output in a log named for the check and the candidate sha.
    ...(option.batchFailed === true ? [batchFailedLine(option, repo)] : []),
    `Read the pull request's comments and reviews (\`gh pr view ${option.prNumber ?? number ?? ''} --repo ${repo ?? '<owner/repo>'} --comments\`); address each one that asks for a change and has no answer.`,
    '',
    `This worktree is on the pull request's own head branch, so pushes update the PR. Resolve the merge state and the failing checks above, run the tests, and push to ${option.headRef ?? 'the head branch'}. Do not open a new pull request.`,
    ...(option.mergeable === 'CONFLICTING' ? [`The branch conflicts with ${base}: rebase onto origin/${option.baseRef ?? 'develop'} and push with \`git push --force-with-lease\`.`] : []),
  ].join('\n')
}

/** INBOX-8: the first message for an env row's Fix thread. */
async function envMessage(option: ActionTarget, gh: Pick<GitHubPort, 'run'> | undefined): Promise<string> {
  const match = ENV_ID.exec(option.id)
  const repo = match?.[1]
  const branch = option.branch ?? match?.[2]
  const sha = option.sha
  const target = fixTarget(option)
  const checks = await read(async () => {
    if (gh === undefined || repo === undefined || sha === undefined) return noGh()
    return failingChecks(gh, repo, sha)
  })
  const merged = await read(async () => {
    if (gh === undefined || repo === undefined || branch === undefined) return noGh()
    const out = (await gh.run(['pr', 'list', '--repo', repo, '--base', branch, '--state', 'merged', '--limit', '5', '--json', 'number,title,url'])).stdout
    return MergedSchema.parse(JSON.parse(out))
  })
  const mergedLines = !merged.ok
    ? [`Last five PRs merged into ${branch}: could not read the merged PRs: ${merged.error}`]
    : merged.value.length === 0
      ? [`Last five PRs merged into ${branch}: none.`]
      : [`Last five PRs merged into ${branch}:`, ...merged.value.map((pr) => `- #${pr.number} ${pr.title} ${pr.url}`)]
  return [
    `Fix the failing checks on ${branch}.`,
    `Branch: ${branch}`,
    `Sha: ${sha}`,
    ...checksLines(checks),
    ...mergedLines,
    '',
    `This worktree is on the new branch ${target?.branch}, started from ${sha}. Find the change that broke ${branch}, fix it, run the tests, and open a pull request against ${branch}.`,
  ].join('\n')
}

/** docketship#703: the first message for a story or epic row held for a data finding. */
function issueMessage(option: ActionTarget): string {
  return [
    `Fix the data on ${option.rung} "${option.title}": ${option.url ?? option.id}`,
    `Finding: ${option.blockedReason ?? 'none recorded'}`,
    '',
    `The issue is held until this finding is repaired. Repair the issue's data (for example link the issue under its epic, or correct its blocked_by links) by editing the issue. Do not open a pull request unless the repair needs a code change.`,
  ].join('\n')
}

/** docketship#1375: the body of `POST /api/errors/fix`, the toast the page showed. */
const ErrorFixBodySchema = z.object({ key: z.string().min(1), text: z.string().min(1), detail: z.string().optional(), investigate: z.boolean().optional() })
export type ErrorFixBody = z.infer<typeof ErrorFixBodySchema>

/** docketship#1375: a row-less Fix target for an error toast. One toast key names one worktree, so a second press finds the first press's thread. */
export function errorFixTarget(body: ErrorFixBody, project: string): ActionTarget {
  const slug = createHash('sha1').update(body.key).digest('hex').slice(0, 8)
  const oneLine = body.text.replace(/\s+/g, ' ').trim()
  return {
    id: `error:${slug}`,
    project,
    rung: 'story',
    kind: 'error',
    title: oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine,
    status: 'active',
    parentId: null,
    blockedBy: [],
    errorText: body.text,
    ...(body.detail === undefined ? {} : { errorDetail: body.detail }),
    ...(body.investigate === true ? { errorInvestigate: true } : {}),
  }
}

/** docketship#1375: the first message for an error toast's Fix thread. */
function fixThreadMessage(option: ActionTarget): string {
  const target = fixTarget(option)
  if (option.errorInvestigate === true) {
    return [
      `Investigate what the Docketship page shows: ${option.errorText ?? option.title}`,
      ...(option.errorDetail === undefined ? [] : [`Detail:`, option.errorDetail]),
      '',
      `Find what changed: merges, launches, failures, or a change in how the number is counted. Report what changed in this thread, with the evidence. Open no pull request; if the cause needs a code change, say what it is and stop.`,
    ].join('\n')
  }
  return [
    `Fix the error the Docketship page shows: ${option.errorText ?? option.title}`,
    ...(option.errorDetail === undefined ? [] : [`Detail:`, option.errorDetail]),
    '',
    `This worktree is on the new branch ${target?.branch}, started from the base branch. Find what in the Docketship source raises this error, fix it, run the tests, and open a pull request. When the cause is outside the code (a stopped service, a revoked token, a registry entry), say which and stop without a pull request.`,
  ].join('\n')
}

export function fixMessage(option: ActionTarget, gh: Pick<GitHubPort, 'run'> | undefined): Promise<string> {
  if (option.kind === 'error') return Promise.resolve(fixThreadMessage(option))
  if (option.kind === 'pr') return prMessage(option, gh)
  if (option.kind === 'env') return envMessage(option, gh)
  return Promise.resolve(issueMessage(option))
}
