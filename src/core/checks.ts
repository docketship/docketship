// docketship#1399: which check conclusions count as failed, and how a rollup of checks reads, are decided here and nowhere else.
import { fixNote } from '../../packages/contracts/src/index.ts'
import type { CheckTiers, Checks, PrSnapshot } from './model.js'

/**
 * Every CheckRun conclusion and StatusContext state GitHub reports for a check that did not pass. CANCELLED, STALE and ERROR count as
 * failed (the owner, 2026-11-02): a PR's status rollup lists only the current head's checks, so a CANCELLED entry in it is a run on the
 * current head, and a run a newer push superseded (#1313) never reaches this set.
 */
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ERROR', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'STALE'])

export function isFailedConclusion(conclusion: string | null | undefined): boolean {
  // GraphQL reports upper case; the REST check-runs list and webhooks report lower case.
  return conclusion !== null && conclusion !== undefined && FAILED_CONCLUSIONS.has(conclusion.toUpperCase())
}

/** One entry of a PR's status rollup: a CheckRun carries `status` and `conclusion`, a StatusContext carries `state`. */
interface RollupContext {
  status?: string | null
  conclusion?: string | null
  state?: string | null
  completedAt?: string | null
}

/**
 * docketship#46: a CheckRun has finished when its status is COMPLETED, or when it holds a conclusion and an end time. GitHub left `leak-scan` on docketship/docketship#42 at
 * `IN_PROGRESS` with `SUCCESS` and a `completedAt` (its workflow run read completed/success), and the merge lane waited 29 hours. A run with no conclusion, or a conclusion and no end time, has not finished.
 */
export function checkRunFinished(run: { status?: string | null; conclusion?: string | null; completedAt?: string | null }): boolean {
  return run.status === 'COMPLETED' || (!!run.conclusion && !!run.completedAt)
}

const PENDING_STATES: ReadonlySet<string> = new Set(['PENDING', 'EXPECTED'])

/** None for an empty rollup; failure when any check failed; pending when any check has not finished; else success. */
export function rollupVerdict(contexts: readonly RollupContext[]): Checks {
  if (contexts.length === 0) return 'none'
  if (contexts.some((c) => isFailedConclusion(c.conclusion ?? c.state))) return 'failure'
  const pending = contexts.some((c) => (c.status !== undefined && c.status !== null && !checkRunFinished(c)) || (c.state !== undefined && c.state !== null && PENDING_STATES.has(c.state)))
  return pending ? 'pending' : 'success'
}

/**
 * docketship#4081: a PR head's checks under the repo's check tiers. With `ready` set and the head's contexts read, only the contexts named in `ready` count: any failing one reads `failure`,
 * else a missing or unfinished one reads `pending` (a missing check is not a passing check), else `success`. A context in `batch` or in neither tier never counts on the PR head. Without
 * `ready`, without the contexts, or with an empty rollup (`none`), the rollup's own verdict stands.
 */
export function readyChecks(pr: Pick<PrSnapshot, 'checks' | 'checkContexts'>, tiers: CheckTiers | undefined): Checks {
  const ready = tiers?.ready
  if (ready === undefined || ready.length === 0 || pr.checkContexts === undefined || pr.checks === 'none') return pr.checks // tiered: inside readyChecks
  const named = new Set(ready)
  const counted = pr.checkContexts.filter((c) => named.has(c.name))
  const verdict = rollupVerdict(counted.map((c) => (c.state === null ? { status: c.conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion: c.conclusion } : { state: c.state })))
  if (verdict === 'failure') return 'failure'
  const reported = new Set(counted.map((c) => c.name))
  return verdict === 'pending' || ready.some((name) => !reported.has(name)) ? 'pending' : 'success'
}

/** docketship#54: how many of a PR head's required checks pass, fail and have not finished. With `checks.ready` set only the contexts it names count, as in `readyChecks`; otherwise every context counts. Null when the read carried no contexts. */
export function checkCounts(pr: Pick<PrSnapshot, 'checkContexts'>, tiers: CheckTiers | undefined): { passing: number; failing: number; pending: number; failingNames: string[] } | null {
  const all = pr.checkContexts
  if (all === undefined || all.length === 0) return null
  const ready = tiers?.ready
  const named = ready === undefined || ready.length === 0 ? null : new Set(ready)
  const counted = named === null ? all : all.filter((c) => named.has(c.name))
  const counts = { passing: 0, failing: 0, pending: 0, failingNames: [] as string[] }
  for (const c of counted) {
    const verdict = c.state === null ? (c.conclusion === null ? 'pending' : isFailedConclusion(c.conclusion) ? 'failing' : 'passing') : PENDING_STATES.has(c.state) ? 'pending' : isFailedConclusion(c.state) ? 'failing' : 'passing'
    counts[verdict] += 1
    if (verdict === 'failing') counts.failingNames.push(c.name)
  }
  return counts
}

/**
 * docketship#4081, #4563: `pr` as a PR head reads under `tiers`: `checks` is `readyChecks`' verdict, `failingChecks` lists only the failing contexts named in `ready`, and `checksRunning`
 * holds only while a ready context still runs. The same object when the tiers change nothing, so a repo with no `checks.ready` key reads exactly the snapshot it was given.
 */
export function withReadyChecks(pr: PrSnapshot, tiers: CheckTiers | undefined): PrSnapshot {
  const checks = readyChecks(pr, tiers)
  const ready = tiers?.ready
  if (ready === undefined || ready.length === 0 || pr.checkContexts === undefined || pr.checks === 'none') return checks === pr.checks ? pr : { ...pr, checks } // tiered: inside withReadyChecks
  const named = new Set(ready)
  const failingChecks = pr.failingChecks?.filter((c) => named.has(c.name))
  const readyRunning = checks === 'failure' && pr.checkContexts.some((c) => named.has(c.name) && (c.state === null ? c.conclusion === null : c.state === 'PENDING' || c.state === 'EXPECTED'))
  const { checksRunning: _rollupRunning, ...rest } = pr
  const next: PrSnapshot = { ...rest, checks, ...(failingChecks === undefined ? {} : { failingChecks }), ...(readyRunning ? { checksRunning: true as const } : {}) }
  const same = checks === pr.checks && failingChecks?.length === pr.failingChecks?.length && (pr.checksRunning === true) === readyRunning
  return same ? pr : next
}

/** The fields `collapseContexts` reads from one rollup context; every query's node type satisfies it structurally. */
export interface CollapsibleContext {
  __typename: string
  name?: string | null
  context?: string | null
  conclusion?: string | null
  state?: string | null
  createdAt?: string | null
  startedAt?: string | null
  completedAt?: string | null
}

/** The moment a context began: a CheckRun's `startedAt` (an unfinished run with none is newer than any finished one), a StatusContext's `createdAt`. */
function startedOf(n: CollapsibleContext): [number, number] {
  const start = Date.parse((n.__typename === 'CheckRun' ? n.startedAt : n.createdAt) ?? '')
  const end = Date.parse(n.completedAt ?? '')
  const unfinishedWithoutStart = n.__typename === 'CheckRun' && (n.conclusion === null || n.conclusion === undefined)
  return [Number.isFinite(start) ? start : unfinishedWithoutStart ? Infinity : -Infinity, Number.isFinite(end) ? end : -Infinity]
}

/**
 * Checks no reader counts, by CheckRun name or StatusContext context. The owner, 2026-11-16: `clean-mac` (docketship's `.github/workflows/clean-mac.yml`, #3310) runs on
 * GitHub's macos-latest, which picks up no job for this org, so it fails on every PR; `gate` is the required check. Add a name here only for a check that is not required.
 */
const IGNORED_CHECKS: ReadonlySet<string> = new Set(['clean-mac'])

/**
 * #1927: GitHub's rollup lists a superseded run beside the re-run that replaced it, so only the newest CheckRun per `name` (by `startedAt`,
 * then `completedAt`) and the newest StatusContext per `context` (by `createdAt`) count. A tie keeps the context listed first. A context with
 * no name cannot be matched to another run and is kept. A check on {@link IGNORED_CHECKS} is dropped, so every verdict and failing list built from the result leaves it out.
 */
export function collapseContexts<T extends CollapsibleContext>(nodes: readonly T[]): T[] {
  const newest = new Map<string, T>()
  const loose: T[] = []
  for (const n of nodes) {
    const label = n.__typename === 'CheckRun' ? n.name : n.context
    if (label !== null && label !== undefined && IGNORED_CHECKS.has(label)) continue
    if (label === null || label === undefined) {
      loose.push(n)
      continue
    }
    const key = `${n.__typename}:${label}`
    const held = newest.get(key)
    if (held === undefined) {
      newest.set(key, n)
      continue
    }
    const [a0, a1] = startedOf(n)
    const [b0, b1] = startedOf(held)
    if (a0 > b0 || (a0 === b0 && a1 > b1)) newest.set(key, n)
  }
  return [...newest.values(), ...loose]
}

/** docketship#4330: the note of a head whose only failing runs were cancelled and that waits for the hub's one rerun. `classifyFixNote` (src/core/red-card.ts) reads it back. */
export const cancelledRerunNote = (names: readonly string[]): string => {
  const wait = `cancelled run awaits a rerun: ${names.join(', ')}`
  return fixNote(wait, { kind: 'bridge-wait', wait })
}

/**
 * docketship#4330: the names of a red head's failing checks when every one of them is a cancelled run, or null when any other check fails, the snapshot read no failing check, or the red facts hold
 * more than `checks` (a conflict needs a rebase, which a rerun does not do). `failingChecks` already holds only the newest run per name (`collapseContexts`), so a name listed here has no later run.
 * A cancelled run fails no code and asks no person for anything: a rerun settles it, and a Fix thread has nothing to push.
 */
export function cancelledOnlyOf(failing: ReadonlyArray<{ name: string; signature: string }> | undefined, why: readonly string[]): string[] | null {
  if (why.length !== 1 || why[0] !== 'checks' || failing === undefined || failing.length === 0) return null
  return failing.every((check) => check.signature.toUpperCase() === 'CANCELLED') ? failing.map((check) => check.name) : null
}
