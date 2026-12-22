// docketship#1932: a failed launch whose cause no longer holds retries once more. The ordinary retry (docketship#839) and the config-blocked sweep (#1045) run first; when they are spent
// and the cause has cleared, the bridge retries once and writes a `heal:cause-cleared` record. A second failure from the same cause stays on the owner's row. Pure: it reads rows, launch
// records, automation records and the probe answers it is handed, and writes nothing.
import { configBlockOf, isConfigFault } from './config-block.js'
import type { AutomationRecord, IssueFacts, LaunchFailureCode, LaunchRecord, RepoPolicy, Row, SubjectKey } from './model.js'
import { retryEligibilitySkip, retryStateOf } from './retry.js'

export const CAUSE_CLEARED_INVARIANT = 'cause-cleared'
const CAUSE_CLEARED_RULE = `heal:${CAUSE_CLEARED_INVARIANT}`

/** What the bridge can see about each cause. `worktreeClear` holds the thread ids of failed `worktree` launches whose path now holds no directory git does not register. */
interface CauseClearedProbes {
  /** T3 lists this provider instance enabled. */
  instanceEnabled(instance: string): boolean
  /** The registry resolves this repo (`owner/repo`) to a project directory. */
  projectResolves(repo: string): boolean
  worktreeClear: ReadonlySet<string>
  /** The build id of this bridge. */
  buildId: string
  /** docketship#5307: whether a launch on this machine (the failed record's `machine`) can reach T3 now. Absent: a `t3-unreachable` failure reads as cleared once its project resolves. */
  t3Answers?(machine: string | undefined): boolean
}

export interface CauseClearedInput {
  rows: readonly Row[]
  /** This bridge's own launch records: the bridge named in a record's `owner` is the one whose ledger holds it, so a failure another bridge owns is absent here. */
  launches: readonly LaunchRecord[]
  automation: readonly AutomationRecord[]
  issues: readonly IssueFacts[]
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart'> | undefined
  nowMs: number
  queued: (key: SubjectKey) => boolean
  probes: CauseClearedProbes
  /** The most rows this tick may retry; absent or null: no limit. */
  slotBudget?: number | null
}

export interface CauseClearedPick {
  key: SubjectKey
  threadId: string
  /** The failure code, which is also the `key` of the `heal:cause-cleared` record. */
  cause: LaunchFailureCode
}

/** Whether `launch`'s cause has cleared, by its failure code. `not-listed` has no error code to read, so it never clears here (docketship#1939). */
function causeCleared(code: LaunchFailureCode, launch: LaunchRecord, repo: string, probes: CauseClearedProbes): boolean {
  if (isConfigFault(code)) {
    const instance = configBlockOf(launch.errorText)?.instance
    // docketship#5307: a connected agent does not mean T3 answers; a `t3-unreachable` failure waits until the machine's agent reports that its T3 does.
    if (code === 't3-unreachable' && probes.t3Answers?.(launch.machine) === false) return false
    return (instance === undefined || probes.instanceEnabled(instance)) && probes.projectResolves(repo)
  }
  if (code === 'worktree') return probes.worktreeClear.has(launch.threadId)
  // A failure recorded before the column existed ran on an older build than any build that stamps one.
  if (code === 'internal') return (launch.failedBuild ?? null) !== probes.buildId
  return false
}

/** The story rows whose launch failed and whose cause has cleared, oldest story first: each has no heal record for that cause, no config-retry record, and an eligible story. */
export function pickCauseClearedRetries(input: CauseClearedInput): CauseClearedPick[] {
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const recordOf = new Map(input.launches.map((l) => [l.threadId, l]))
  const picks: Array<CauseClearedPick & { createdAt: string }> = []
  for (const row of input.rows) {
    if (row.kind !== 'story' || row.state.kind !== 'busy' || row.state.work.kind !== 'failed') continue
    const work = row.state.work
    const launch = recordOf.get(work.launch.threadId)
    const issue = issueOf.get(row.key)
    if (launch === undefined || issue === undefined || launch.errorCode === null || launch.errorCode !== work.why || launch.errorCode === 'not-listed') continue
    const cause = launch.errorCode
    if (input.automation.some((r) => r.rule === 'config-retry' && r.threadId === launch.threadId)) continue
    if (input.automation.some((r) => r.rule === CAUSE_CLEARED_RULE && r.threadId === row.key && r.key === cause)) continue
    const ctx = { issue, autostart: input.policyOf(row.repo.toLowerCase())?.autostart ?? null, queued: input.queued(row.key) }
    if (ctx.queued || retryEligibilitySkip(row.state, { ...ctx, nowMs: input.nowMs }) !== null) continue
    // A config fault is retried as soon as its cause clears, whatever the ordinary retry says: its 30-minute pause is the pause `reachableRows` already applies. Any other failure
    // waits for the ordinary retry (docketship#839), and acts only once the same launch has failed again after it.
    // `nowMs: 0` leaves out the 30-minute limit (docketship#339): a retry that brought no launch goes to the owner, and earns no second automatic retry here.
    if (!isConfigFault(cause) && retryStateOf(input.automation, row.key, row.state, { ...ctx, nowMs: 0 }).retry !== 'exhausted') continue
    if (!causeCleared(cause, launch, row.repo, input.probes)) continue
    picks.push({ key: row.key, threadId: launch.threadId, cause, createdAt: issue.createdAt })
  }
  const oldestFirst = picks.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map(({ createdAt: _createdAt, ...pick }) => pick)
  return input.slotBudget == null ? oldestFirst : oldestFirst.slice(0, Math.max(0, input.slotBudget))
}
