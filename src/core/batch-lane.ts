// docketship#4084 (reqts/merge-batch.md): what the merge batch decides without I/O: whether a repo batches, what an ended batch left behind for each of its PRs, how the batch checks read on a
// candidate sha, and why a PR waits on a batch. Pure: records, policy and `now` are arguments. The hub service (packages/hub/src/merge-batch.ts) does the reads and writes.
import { foldBatches, isOpenBatch, type BatchConfig, type BatchFold, type PrRef } from './batch-state.js'
import { rollupVerdict } from './checks.js'
import type { AutomationRecord, PrSnapshot, RepoPolicy } from './model.js'

/** How long the pause switch may stay on before a forming or green batch is abandoned (reqts/merge-batch.md, `pause_abandon`). */
const PAUSE_ABANDON_MS = 6 * 60 * 60_000
/** How long past its deadline an open batch may stay before a PR waiting on it counts as stalled. */
const OVERDUE_MS = 15 * 60_000

/** The batch settings of a repo, or null when it merges one PR at a time. Batching needs `merge_batch` and at least one `checks.batch` name: with no name there is no check a candidate must pass. */
export function batchSettingsOf(policy: RepoPolicy | undefined): (BatchConfig & { checks: string[] }) | null {
  const checks = policy?.checks?.batch
  if (policy?.mergeBatch === undefined || checks === undefined || checks.length === 0) return null
  return { ...policy.mergeBatch, pauseAbandonMs: PAUSE_ABANDON_MS, checks }
}

/** The ref a batch's candidate lives on, under `refs/heads/`. */
export const batchBranch = (id: string): string => `docketship/batch/${id}`

/** docketship#4085: the ref of the bisect probe that tests the first `prefix` PRs of a batch. It sits under `docketship/batch/` so the repo's `docketship/batch/**` push trigger runs the batch checks on it. */
export const probeBranch = (id: string, prefix: number): string => `${batchBranch(id)}-p${prefix}`

/** The repo and base of a `batch:<repo>:<base>:<id>` subject; null for any other subject. A repo name and a branch name hold no colon. */
export function batchTargetOf(subject: string): { repo: string; base: string } | null {
  const [prefix, repo, base, id, ...rest] = subject.split(':')
  return prefix === 'batch' && repo !== undefined && base !== undefined && id !== undefined && rest.length === 0 ? { repo, base } : null
}

/** True when `fold` is a batch of `repo` (and of `base`, when given). */
export function isBatchOf(fold: BatchFold, repo: string, base?: string): boolean {
  const target = batchTargetOf(fold.subject)
  return target !== null && target.repo.toLowerCase() === repo.toLowerCase() && (base === undefined || target.base === base)
}

/**
 * What the ended batches left for one PR head. `batchable`: it may join a batch. `solo`: it waited alone, or its batch's base failed the batch checks alone, so it takes the direct path. `conflicted`: its merge into a candidate conflicted, so it joins no
 * batch and takes the direct path once nothing else is batchable. `failed`: a batch blamed it (`blamed`, docketship#4085), or a second batch at this head failed its checks and ended before a bisect named a PR, so the lane may not merge it at this head.
 * docketship#5409: the first such batch blames no PR, so the PR re-forms once at the same head.
 */
type PrStanding = { standing: 'batchable' | 'solo' | 'conflicted' } | { standing: 'failed'; batchId: string; blamed: boolean }

/** `folds` is `foldBatches`' list, oldest first, so the newest ended batch that held this PR at this head wins. A push gives a new head, which no batch holds. */
export function standingOf(folds: readonly BatchFold[], repo: string, pr: PrRef): PrStanding {
  let found: PrStanding = { standing: 'batchable' }
  let timedOut = 0
  for (const fold of folds) {
    const state = fold.state
    // docketship#4085: a bisect blamed this head, so no batch or direct merge takes it again until a push gives it a new head.
    if (state.kind === 'landed' && state.guilty?.number === pr.number && state.guilty.headSha === pr.headSha && isBatchOf(fold, repo)) {
      found = { standing: 'failed', batchId: fold.id, blamed: true }
      continue
    }
    if (state.kind !== 'abandoned' || !isBatchOf(fold, repo) || !state.prs.some((p) => p.number === pr.number && p.headSha === pr.headSha)) continue
    if (state.red === true) found = ++timedOut > 1 ? { standing: 'failed', batchId: fold.id, blamed: false } : { standing: 'batchable' }
    // docketship#5244: a base that fails the batch checks alone tells nothing about a PR, so its PRs merge directly on their own green checks.
    else if (state.reason === 'single' || state.reason === 'base-red') found = { standing: 'solo' }
    else if (state.reason === 'conflict' && state.culprit?.number === pr.number) found = { standing: 'conflicted' }
    else found = { standing: 'batchable' }
  }
  return found
}

/** One check context of a candidate commit: a CheckRun (`name`, `status`, `conclusion`) or a commit status (`name` is its context, `state`). */
export interface CandidateContext {
  name: string
  status?: string | null
  conclusion?: string | null
  state?: string | null
  completedAt?: string | null
}

/** The batch checks on one candidate sha. Every name in `checks` must report and pass: a missing check is not a passing check. A failed one fails the batch at once. Other contexts do not count. */
export function batchVerdict(contexts: readonly CandidateContext[], checks: readonly string[]): 'pass' | 'fail' | 'pending' {
  const counted = contexts.filter((c) => checks.includes(c.name))
  const verdict = rollupVerdict(counted)
  if (verdict === 'failure') return 'fail'
  const reported = new Set(counted.map((c) => c.name))
  return verdict === 'success' && checks.every((name) => reported.has(name)) ? 'pass' : 'pending'
}

/** When an open batch is expected to have moved on: the form or test deadline, or `test_timeout` after the state it sits in. */
function dueBy(fold: BatchFold, config: BatchConfig): number {
  const state = fold.state
  if (state.kind === 'forming') return Date.parse(state.formedBy)
  if (state.kind === 'testing' || state.kind === 'bisecting') return Date.parse(state.testBy)
  return Date.parse(fold.at) + config.testTimeoutMs
}

/** Why the batch lane keeps this PR from the direct merge, for the stalled-merge check. `waiting` is true while an open batch is inside its time; absent, the row needs a look. Null: no batch holds it. */
export function batchWaitOf(records: readonly AutomationRecord[], policy: RepoPolicy | undefined, snap: PrSnapshot, now: Date): { reason: string; waiting?: true } | null {
  const config = batchSettingsOf(policy)
  if (config === null || snap.headSha === null) return null
  const folds = foldBatches(records)
  const open = folds.find((fold) => isOpenBatch(fold.state) && isBatchOf(fold, snap.repo, snap.baseRef))
  if (open !== undefined) {
    const overdue = now.getTime() > dueBy(open, config) + OVERDUE_MS
    return { reason: `merge batch ${open.id} on ${snap.baseRef} is ${open.state.kind}`, ...(overdue ? {} : { waiting: true as const }) }
  }
  const standing = standingOf(folds, snap.repo, { number: snap.number, headSha: snap.headSha })
  if (standing.standing !== 'failed') return null
  return { reason: standing.blamed ? `batch ${standing.batchId} blamed it for failing the batch checks: push a fix or press Merge` : `it was in batch ${standing.batchId}, which failed its checks and ran out of time bisecting: push a fix or press Merge` }
}
