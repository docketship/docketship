// docketship#3844: a PR whose check failed while `develop` itself was red keeps that red after `develop` is fixed, because a re-run reuses the old merge ref. The hub brings
// such a PR up to date with its base (GitHub's update-branch) so the check runs on a new head, in place of a Fix thread.
// The hub reads develop's rollup only (an `env` snapshot), so it records its own sightings: `develop-red` on the first tick that reads the branch red, `develop-green` on the first
// tick that reads it green again. A PR's failing check counts as caused by develop when the check ran inside one of those windows.
import { mergeHoldListHolds, isPromotionPr } from '../core/facts.js'
import { DEFAULT_FIX_SKIP_CHECKS, doneWhenUnrunnableOnlyHead, processWaitOf } from '../core/process-checks.js'
import type { AutomationRecord, EnvSnapshot, IssueFacts, PrSnapshot, RepoPolicy, Row, SubjectKey } from '../core/model.js'

export const DEVELOP_RED_RULE = 'develop-red'
export const DEVELOP_GREEN_RULE = 'develop-green'
export const STALE_RED_RULE = 'stale-red-update'

/** The branch the rule watches. */
export const WATCHED_BRANCH = 'develop'

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** A span the hub saw `develop` red: `start` is its first sight, `end` the first sight of green after it (null while still red). */
interface RedWindow {
  start: number
  end: number | null
}

/** The windows recorded for `repo`, oldest first. A `develop-green` closes the newest open window. */
function redWindowsOf(automation: readonly AutomationRecord[], repo: string): RedWindow[] {
  const marks = automation.filter((r) => (r.rule === DEVELOP_RED_RULE || r.rule === DEVELOP_GREEN_RULE) && sameRepo(r.threadId, repo) && r.key === WATCHED_BRANCH).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const windows: RedWindow[] = []
  for (const mark of marks) {
    const at = Date.parse(mark.at)
    if (mark.rule === DEVELOP_RED_RULE) {
      if (windows.length === 0 || windows[windows.length - 1]!.end !== null) windows.push({ start: at, end: null })
    } else if (windows.length > 0 && windows[windows.length - 1]!.end === null) windows[windows.length - 1]!.end = at
  }
  return windows
}

/** A develop sighting the hub records this tick: `red` opens a window, `green` closes the open one. */
export interface DevelopSight {
  repo: string
  kind: 'red' | 'green'
}

/** The sightings to record for the repos whose develop head reads a different colour than the last record: red with no open window, green with one. Pending reads change nothing. */
export function developSights(envs: readonly EnvSnapshot[], automation: readonly AutomationRecord[]): DevelopSight[] {
  const sights: DevelopSight[] = []
  for (const env of envs) {
    if (env.branch !== WATCHED_BRANCH) continue
    const windows = redWindowsOf(automation, env.repo)
    const open = windows.length > 0 && windows[windows.length - 1]!.end === null
    if (env.checks === 'failure' && !open) sights.push({ repo: env.repo, kind: 'red' }) // env read: a branch's checks, not a PR head
    else if (env.checks === 'success' && open) sights.push({ repo: env.repo, kind: 'green' }) // env read: a branch's checks, not a PR head
  }
  return sights
}

/** One update-branch for a PR whose red check predates a fixed develop. */
export interface StaleRedPick {
  key: SubjectKey
  repo: string
  number: number
  headSha: string
  /** The develop head the update brings the PR to; the once-per-(PR, develop sha) record is keyed by it. */
  developSha: string
}

export interface StaleRedInput {
  rows: readonly Row[]
  prs: readonly PrSnapshot[]
  issues: readonly IssueFacts[]
  envs: readonly EnvSnapshot[]
  automation: readonly AutomationRecord[]
  /** The repo's autostart gate and merge-hold lists; undefined for a repo with no `autostart`. */
  policyOf: (repo: string) => { autostart: unknown; mergeHold: RepoPolicy['mergeHold'] } | undefined
  /** reqts/fix-skips-process-checks.md: the repo's `fix.skip_checks`. Absent: the default list. A head failing only those checks is not updated, since the update moves the head sha and resets them. */
  fixSkipChecksOf?: (repo: string) => readonly string[]
}

/**
 * The red PR rows the hub updates this tick. A pick is idle (no running thread), non-draft, red on checks alone (a conflict needs a Fix), not stacked, not a promotion PR, not matched by the repo's
 * `merge_hold`, in a repo with `autostart`; its failing checks ran inside a closed develop window, develop reads green now, and the PR has no `stale-red-update` record for this develop sha.
 * The record's value is the head sha the update ran on, or `failed`. With `spent: 'hold'` a PR whose record names its current head is picked too, for the Fix scan to leave alone.
 */
export function pickStaleReds(input: StaleRedInput, spent: 'skip' | 'hold' = 'skip'): StaleRedPick[] {
  const picks: StaleRedPick[] = []
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const windowsByRepo = new Map<string, RedWindow[]>()
  for (const row of input.rows) {
    if (row.kind !== 'pr' || row.state.kind !== 'idle' || row.state.facts.kind !== 'red') continue
    const why = row.state.facts.why
    if (!why.includes('checks') || why.includes('conflict') || why.includes('stale-status') || row.state.facts.stackedOn !== undefined) continue
    const pr = prOf.get(row.key)
    if (pr === undefined || pr.headSha === null || pr.checksAt === undefined || isPromotionPr(pr)) continue
    const env = input.envs.find((e) => sameRepo(e.repo, pr.repo) && e.branch === pr.baseRef && e.branch === WATCHED_BRANCH)
    if (env === undefined || env.checks !== 'success') continue // env read: a branch's checks, not a PR head
    const policy = input.policyOf(pr.repo)
    if (policy === undefined || policy.autostart == null) continue
    if (processWaitOf(pr, why, input.fixSkipChecksOf?.(pr.repo) ?? DEFAULT_FIX_SKIP_CHECKS) !== null) continue
    // docketship#4328: a branch update cannot give an unrunnable Done-when item a command.
    if (doneWhenUnrunnableOnlyHead(pr, why)) continue
    const closed = pr.closes.flatMap((key) => issueOf.get(key) ?? [])
    if (mergeHoldListHolds(pr, policy.mergeHold, closed).length > 0) continue
    const repoKey = pr.repo.toLowerCase()
    let windows = windowsByRepo.get(repoKey)
    if (windows === undefined) windowsByRepo.set(repoKey, (windows = redWindowsOf(input.automation, pr.repo)))
    const failedAt = Date.parse(pr.checksAt)
    if (!windows.some((w) => w.end !== null && w.start <= failedAt && failedAt < w.end)) continue
    const done = input.automation.find((r) => r.rule === STALE_RED_RULE && r.threadId === row.key && r.key === env.sha)
    // `hold`: the update ran on this head and the snapshot still shows the old head, so the Fix scan keeps off it until GitHub's read catches up.
    if (done !== undefined && !(spent === 'hold' && done.value === pr.headSha)) continue
    picks.push({ key: row.key, repo: pr.repo, number: pr.number, headSha: pr.headSha, developSha: env.sha })
  }
  return picks
}
