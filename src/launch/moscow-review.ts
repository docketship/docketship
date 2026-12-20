// docketship#4303: a red PR whose failing checks are process checks that include `moscow-review` gets a MoSCoW review thread, once per head sha and at most MOSCOW_REVIEW_MAX_ROUNDS times per PR.
// Pure: no I/O.
import { failsMoscowReview, processWaitOf } from '../core/process-checks.js'
import { staleDoneClaim } from '../core/present.js'
import type { AutomationRecord, LaunchRecord, PrSnapshot, RepoPolicy, Row, SubjectKey, ThreadFacts } from '../core/model.js'
import { newestAssistantMessage } from '../core/work.js'
import { runningThreadCount } from './start-queue.js'

/** The automation rule whose record, keyed by head sha, spends a head's review. */
export const MOSCOW_REVIEW_RULE = 'moscow-review'

/** docketship#5182: the automation rule whose record, keyed by head sha, says the hub wrote that head's `moscow-review` success status. */
export const MOSCOW_STATUS_RULE = 'moscow-status'

/** The commit status context the hub writes, the one flux's `moscow-review` check reports under. */
export const MOSCOW_STATUS_CONTEXT = 'moscow-review'

/** docketship#2: the most hub review threads one PR gets, over all its head shas. Review round 4 and later belong to a person: every Should fixed adds code a later pass finds the next edge in. */
export const MOSCOW_REVIEW_MAX_ROUNDS = 3

/** A red PR head that needs a MoSCoW review thread. */
interface MoscowReviewPick {
  key: SubjectKey
  repo: string
  headSha: string
}

/**
 * The idle PR rows (and rows whose thread said done, `staleDoneClaim`) whose red head fails only process checks (`processWaitOf`: `why` is `['checks']`, every failing check is on the repo's `fix.skip_checks`) and fails `moscow-review` among them.
 * A Fix cannot clear that check, so the hub starts a review thread over the head. One `moscow-review` record per head sha, written before the launch, is the cap: a push earns the new sha its own
 * review. A repo that takes `moscow-review` off `fix.skip_checks` keeps the Fix and gets no review thread. Each pick takes one slot of `maxThreads`, of `slotBudget` and of the repo's
 * `autostart.max` (that max less the repo's running threads), so a backlog of red heads drains over several ticks.
 */
export function pickMoscowReviews(input: {
  rows: readonly Row[]
  prs: readonly PrSnapshot[]
  automation: readonly AutomationRecord[]
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart' | 'fixSkipChecks'> | undefined
  maxThreads: number
  slotBudget?: number | null
  queued: (key: SubjectKey) => boolean
}): MoscowReviewPick[] {
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  const spent = new Map<SubjectKey, Set<string>>()
  for (const record of input.automation) {
    if (record.rule !== MOSCOW_REVIEW_RULE || record.key === null) continue
    const heads = spent.get(record.threadId as SubjectKey) ?? new Set<string>()
    heads.add(record.key)
    spent.set(record.threadId as SubjectKey, heads)
  }
  let slots = Math.min(input.maxThreads - runningThreadCount(input.rows), input.slotBudget ?? Number.POSITIVE_INFINITY)
  const repoSlots = new Map<string, number>()
  const picks: MoscowReviewPick[] = []
  for (const row of input.rows) {
    if (slots <= 0) break
    // docketship#300: a story thread that pushed the head and ended `claims-done` leaves the row busy with ended work; the Fix scan reads that row as idle red (`staleDoneClaim`), and so does this pick.
    const idle = row.state.kind === 'idle' && row.state.t3 === 'ok'
    if (row.kind !== 'pr' || input.queued(row.key) || !(idle || staleDoneClaim(row.state)) || row.state.facts.kind !== 'red') continue
    const pr = prOf.get(row.key)
    const policy = input.policyOf(row.repo.toLowerCase())
    if (pr === undefined || policy === undefined || policy.autostart === null || pr.headSha === null || pr.isDraft) continue
    if (processWaitOf(pr, row.state.facts.why, policy.fixSkipChecks) === null || !failsMoscowReview(pr)) continue
    if (spent.get(row.key)?.has(pr.headSha) === true) continue
    // docketship#2: a push earns a new sha its own review, so the per-sha record above caps nothing per PR; this does.
    if ((spent.get(row.key)?.size ?? 0) >= MOSCOW_REVIEW_MAX_ROUNDS) continue
    const repoKey = row.repo.toLowerCase()
    const room = repoSlots.get(repoKey) ?? policy.autostart.max - runningThreadCount(input.rows.filter((r) => r.repo.toLowerCase() === repoKey))
    if (room <= 0) continue
    repoSlots.set(repoKey, room - 1)
    picks.push({ key: row.key, repo: row.repo, headSha: pr.headSha })
    slots -= 1
  }
  return picks
}

/** A `moscow-review` success status the hub should write: the head the review thread reviewed, and the thread that reported it. */
interface MoscowStatusPick {
  key: SubjectKey
  repo: string
  headSha: string
  threadId: string
  description: string
}

/** The result line a review thread ends with (`src/templates/review-moscow-pr.md`, step 7): the full head sha it reviewed and the open Must and Should counts. */
const RESULT_LINE = /^`?MOSCOW REVIEW RESULT: ([0-9a-f]{40}) open-must=(\d+) open-should=(\d+)`?[ \t]*$/m

/**
 * docketship#5182: the heads whose `moscow-review` status the hub writes as `success`. The hub reads the newest finished message of the review thread it launched, never a comment: every thread posts as the same
 * App, so a comment's wording cannot tell the reviewer from the author. The thread counts only when all of these hold:
 * - a `moscow-review` record names the head sha (the hub wrote it before it launched the review) and the PR's head is still that sha, so a push voids the review;
 * - the thread is the newest non-failed `review` launch on that PR created at or after the record and before the PR's next `moscow-review` record, so no other thread (the author's, another PR's, an earlier head's) can report;
 * - its newest finished assistant message ends with the result line for that same sha with `open-must=0 open-should=0`;
 * - no `moscow-status` record already holds the sha.
 */
export function pickMoscowStatuses(input: {
  prs: readonly PrSnapshot[]
  automation: readonly AutomationRecord[]
  launches: readonly LaunchRecord[]
  threads: readonly ThreadFacts[]
}): MoscowStatusPick[] {
  const threadOf = new Map(input.threads.map((t) => [t.threadId, t]))
  const written = new Set(input.automation.filter((r) => r.rule === MOSCOW_STATUS_RULE && r.key !== null).map((r) => `${r.threadId}@${r.key}`))
  const recordsOf = new Map<SubjectKey, AutomationRecord[]>()
  for (const record of input.automation) {
    if (record.rule !== MOSCOW_REVIEW_RULE || record.key === null) continue
    recordsOf.set(record.threadId as SubjectKey, [...(recordsOf.get(record.threadId as SubjectKey) ?? []), record])
  }
  const picks: MoscowStatusPick[] = []
  for (const pr of input.prs) {
    if (pr.headSha === null || written.has(`${pr.key}@${pr.headSha}`)) continue
    const records = (recordsOf.get(pr.key) ?? []).slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const index = records.findIndex((r) => r.key === pr.headSha)
    const record = records[index]
    if (record === undefined) continue
    const from = Date.parse(record.at)
    const until = records[index + 1] === undefined ? Number.POSITIVE_INFINITY : Date.parse(records[index + 1]!.at)
    const launch = input.launches
      .filter((l) => l.subjectKey === pr.key && l.kind === 'review' && l.errorCode === null && Date.parse(l.createdAt) >= from && Date.parse(l.createdAt) < until)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
    const thread = launch === undefined ? undefined : threadOf.get(launch.threadId)
    if (launch === undefined || thread === undefined) continue
    const match = RESULT_LINE.exec(newestAssistantMessage(thread, false)?.text ?? '')
    if (match === null || match[1] !== pr.headSha || match[2] !== '0' || match[3] !== '0') continue
    picks.push({ key: pr.key, repo: pr.repo, headSha: pr.headSha, threadId: launch.threadId, description: `review thread ${launch.threadId}: no open Must or Should` })
  }
  return picks
}
