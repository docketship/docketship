// docketship#4702: the merge lane waits for the head's done-check, and the hub runs again a run that left no result. Both read the head's automation records here. Pure: no I/O.
// A `done-check-finished` record is its own rule so that every `done-check` record keeps its meaning: the body-edit reruns (src/launch/autostart.ts) read the newest one.
import { DONE_CHECK_LIMIT_MS } from '../../packages/core/src/run-limit.js'
import { bodyLinksAnIssue } from '../github-mirror/closing-keywords.js'
import { DONE_WHEN_CONTEXT, untrustedBodyBuild } from './done-when-line.js'
import type { AutomationRecord, PolicySnapshot, PrSnapshot, SubjectKey } from './model.js'
import { storyNumberOfBranch } from './story-branch.js'

/** A run with no result this long after its newest record is over: the run limit has passed, plus a minute for an aborted run to end. */
const DONE_CHECK_LOST_MS = DONE_CHECK_LIMIT_MS + 60_000

/** The most runs one head sha starts while none leaves a result. */
const DONE_CHECK_START_LIMIT = 3

interface HeadRuns {
  /** True when a run reported back since the newest start. */
  finished: boolean
  /** True when an earlier run reported back and the newest start has not: a successful status on the head may be the earlier run's (docketship#4701's rerun). */
  rerunOpen: boolean
  starts: number
  /** The newest record's time in epoch ms; null when the head has no record. */
  newestAt: number | null
}

/** A run reported back: the hub writes `done-check-finished` for it, and a `done-check` record of `untrusted body` for a run that refused the body. */
const reportsBack = (r: AutomationRecord): boolean => r.rule === 'done-check-finished' || untrustedBodyBuild(r.value) !== undefined

export const isDoneCheckRecord = (r: AutomationRecord): boolean => r.rule === 'done-check' || r.rule === 'done-check-finished'

function headRunsOf(records: readonly AutomationRecord[], subject: SubjectKey, headSha: string): HeadRuns {
  const own = records.filter((r) => isDoneCheckRecord(r) && r.threadId === subject && r.key === headSha)
  const starts = own.filter((r) => r.rule === 'done-check' && r.value === null).map((r) => Date.parse(r.at))
  const lastStart = Math.max(Number.NEGATIVE_INFINITY, ...starts)
  const finished = own.some((r) => reportsBack(r) && Date.parse(r.at) >= lastStart)
  return {
    finished,
    rerunOpen: !finished && own.some(reportsBack),
    starts: starts.length,
    newestAt: own.length === 0 ? null : Math.max(...own.map((r) => Date.parse(r.at))),
  }
}

/** The number of the run this head gets next: 1 for a head with no record, 2 or 3 after a run that left no result; null when none is due. */
export function doneCheckRunDue(records: readonly AutomationRecord[], subject: SubjectKey, headSha: string, now: Date): number | null {
  const { finished, starts, newestAt } = headRunsOf(records, subject, headSha)
  if (newestAt === null) return 1
  if (finished || starts >= DONE_CHECK_START_LIMIT || now.getTime() - newestAt < DONE_CHECK_LOST_MS) return null
  return starts + 1
}

/** True when a successful status on this head proves no run: an earlier run reported back and a later one has not. The hub then runs a lost run again without its statuses skip. */
export const doneCheckRerunOpen = (records: readonly AutomationRecord[], subject: SubjectKey, headSha: string): boolean => headRunsOf(records, subject, headSha).rerunOpen

/** The `done-check` record of `pr` at `sha` with the latest time, or undefined when it has none; of two with one time, the later in `records`. */
export const newestDoneCheck = (pr: PrSnapshot, sha: string, records: readonly AutomationRecord[]): AutomationRecord | undefined =>
  records.filter((r) => r.rule === 'done-check' && r.threadId === pr.key && r.key === sha).reduce<AutomationRecord | undefined>((best, r) => (best === undefined || Date.parse(r.at) >= Date.parse(best.at) ? r : best), undefined)

/**
 * docketship#4701: the time of a body edit that earns a green head a rerun, or null. The sha's newest `done-check` record must be a start record (no failure or refusal after it) and older than
 * the edit, so a rerun's own start record ends the wait. The head branch must be a story branch whose body now links no issue. Any editor counts: the run applies the trust rule itself.
 */
export function unlinkedBodyRerun(pr: PrSnapshot, newest: AutomationRecord): string | null {
  const edit = pr.bodyEdit
  if (edit === undefined || newest.value !== null || !(Date.parse(edit.at) > Date.parse(newest.at))) return null
  return storyNumberOfBranch(pr.headRef) !== null && !bodyLinksAnIssue(pr.body) ? edit.at : null
}

interface DoneCheckGateInput {
  automation: readonly AutomationRecord[]
  policy?: PolicySnapshot
  /** The shared `autostart:repos` allowlist (lowercase). Null or absent: each repo's own policy says whether it has autostart. */
  autostartRepos?: readonly string[] | null
  now: Date
}

interface DoneCheckWait {
  reason: string
  /**
   * True while a run may still report back or the hub's pick will start one, so the PR is not stalled. docketship#4770: the hub runs one done-check per agent machine at a time (#4742), so a head with
   * no run yet, or a lost run with fewer than three starts, waits in that queue. Only a head whose three runs left no result is stalled.
   */
  running: boolean
}

/**
 * Why the merge lane may not merge `pr` yet, or null. A repo gets done-check runs when it has autostart, by the same gate the hub's pick reads, so only such a repo waits.
 * The head is proven by a finish record, or by a successful `docketship/done-when` status on it (a run by hand, or one whose reply the hub lost). The status proves nothing while a run that
 * followed a reported one has no result.
 * A body edit that earns a green head a rerun (docketship#4701) holds it before the rerun starts. A Merge press never reads this.
 */
export function doneCheckWaitOf(pr: PrSnapshot, input: DoneCheckGateInput): DoneCheckWait | null {
  const repo = pr.repo.toLowerCase()
  const own = input.policy?.repos[repo]
  if (own === undefined || pr.headSha === null) return null
  const autostart = input.autostartRepos == null ? own.autostart != null : input.autostartRepos.includes(repo)
  if (!autostart) return null
  const sha = pr.headSha.slice(0, 7)
  const ran = newestDoneCheck(pr, pr.headSha, input.automation)
  const edited = ran === undefined ? null : unlinkedBodyRerun(pr, ran)
  if (edited !== null) return { running: true, reason: `waiting for done-check to run again at ${sha} after a body edit` }
  const { finished, rerunOpen, starts, newestAt } = headRunsOf(input.automation, pr.key, pr.headSha)
  if (finished) return null
  if (!rerunOpen && pr.checkContexts?.some((c) => c.name === DONE_WHEN_CONTEXT && c.state?.toUpperCase() === 'SUCCESS') === true) return null
  const inFlight = newestAt !== null && input.now.getTime() - newestAt < DONE_CHECK_LOST_MS
  return !inFlight && starts >= DONE_CHECK_START_LIMIT
    ? { running: false, reason: `done-check left no result at ${sha} after ${starts} runs; only a Merge press merges it` }
    : { running: true, reason: `waiting for done-check to finish at ${sha}` }
}
