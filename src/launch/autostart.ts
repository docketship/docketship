// docketship#724: which story rows the bridge starts on its own. Pure: it reads the rows and the issues the last derive left, and reads no GitHub.
import { fixNote } from '../../packages/contracts/src/index.ts'
import { backlogHeld, storyPrCounts } from '../core/pr-backlog.js'
import { NO_STORIES_HEADING, type AutomationRecord, type EnvSnapshot, type Facts, type IssueFacts, type LaunchRecord, type PrSnapshot, type RepoPolicy, type Row, type Section, type SubjectKey, type ThreadFacts } from '../core/model.js'
import { compareBugs, isBug, pastBudget, tierOf, type BugInput } from '../core/bug-budget.js'
import { BLOCKING_LABELS, cleanupHold, cleanupProblemOf, decideRetry, isCutOff, retryRecordsBySubject, stuckOf, unseenClaim, type CleanupCover } from '../core/retry.js'
import { staleDoneClaim, staleInterruptedRun, staleMergeAsk } from '../core/present.js'
import { AUTH_END_NOTE, claudeAuthEndOf, mergeHeldNote, PICKED_NOTE, providerQuotaEndOf, quotaEndNote, RELAUNCH_LOST_NOTE, REVIEW_RELAUNCH_LOST_NOTE, withRetryClause } from '../core/fix-skip-note.js'
import { reviewRelaunchKeyOf, reviewRelaunchSpent } from '../core/review-relaunch.js'
import { DEFAULT_FIX_SKIP_CHECKS, doneWhenRewriteNote, doneWhenUnrunnableOnlyHead, HYGIENE_FIX_NOTE, hygieneOnlyHead, processWaitNote, processWaitOf } from '../core/process-checks.js'
import { cancelledOnlyOf, cancelledRerunNote, readyChecks, withReadyChecks } from '../core/checks.js'
import { doneCheckRerunOpen, doneCheckRunDue, isDoneCheckRecord, newestDoneCheck, unlinkedBodyRerun } from '../core/done-check-gate.js'
import { budgetParkReason } from '../core/red-card.js'
import { isPromotionPr, mergeHoldListHolds } from '../core/facts.js'
import { DONE_CHECK_CONTEXTS, DONE_WHEN_CONTEXT, untrustedBodyBuild } from '../core/done-when-line.js'
import { FIX_CONFLICT_ONLY, heldConflictFixOwed, isConflictOnly } from '../core/held-conflict.js'
import { isDocketshipAppLogin, isTrustedLogin, trustedAuthorsOf } from '../core/trust.js'
import { activeRun, newestLaunch, supersededByClosingPr } from '../core/work.js'
import { stopRequestFor } from '../core/cancelled-settles.js'
import { currentThreadIdOf } from '../../packages/hub/src/rows/page-rows.js'
import { runningThreadCount, type RunningCounts } from './start-queue.js'
import { CONFIG_FAULT_PAUSE_MS, fixConfigFaulted, fixNeverRan, isConfigFault } from './config-fault.js'
import { ports } from '../ports/index.js'
import { type FixRetryKind } from './fix-retry.js'
import { baseShaOf, baseTipsOf } from '../core/stuck-automation.js'
import { isLiveRow } from './stuck-automation.js'
import { claimsStoryDone } from '../core/work.js'
import { ownerName } from '../core/owner.js'
import { reviewOf } from '../core/review-standard.js'
import { closingEpics } from '../core/epic-completion.js'

export interface AutostartInput {
  rows: readonly Row[]
  issues: readonly IssueFacts[]
  /** The repo's policy (`owner/repo`, any letter case), or undefined. */
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart' | 'checks'> | undefined
  /** docketship autostart-allowlist: a repo's position in the `autostart:repos` list; a lower rank starts first. Absent: every repo ranks 0, so age alone orders picks. */
  rankOf?: (repo: string) => number
  /** docketship#2952: a story's 1-based rank in the owner's order of its repo (`story` is its lowercase ref, `owner/repo#N`), or null when the order does not hold it. Ranked stories sort before unranked ones; absent: every story is unranked and age alone orders. */
  storyRank?: (repo: string, story: string) => number | null
  /** The bridge-wide `maxThreads`. */
  maxThreads: number
  /** #840: the most rows this tick may pick (what the hourly autostart limits leave). Absent or null: no limit. */
  slotBudget?: number | null
  /** docketship#3833: the open PRs; with a repo's `autostart.prBacklogMax` set, that repo starts no story while more of them close a story than the limit. Absent: no repo is held. */
  prs?: readonly Pick<PrSnapshot, 'repo' | 'closes'>[]
  /** True for a row whose Start already waits in the start queue. */
  queued: (key: SubjectKey) => boolean
  /** Durable cancellation settlements used to cap automatic restarts. */
  automation?: readonly AutomationRecord[]
  /** docketship#1514: the launch records; a row with a `repro` launch is not picked for another automatic repro. */
  launches?: readonly LaunchRecord[]
  now?: Date
  /** docketship#2703: the running-thread counts the caller maintains. Absent: the picks count the rows they are handed (the bridge, which hands them every row). */
  running?: RunningCounts
  /** docketship#2703: one row by key, for the picks that read a row beside the ones they scan (a PR's closing stories, an overlapping PR). Absent: the rows handed in. */
  rowOf?: (key: SubjectKey) => Row | undefined
}

const CHILDREN_WAIT = /^WAITING ON #children \(thread .+\)$/
const refOf = (issue: Pick<IssueFacts, 'repo' | 'number'>): string => `${issue.repo}#${issue.number}`.toLowerCase()

/** docketship#1941: an epic at `need: verify` that {@link pickEpicVerifies} did not pick, and why. */
interface EpicVerifySkip {
  key: SubjectKey
  reason: string
}

interface EpicVerifyInput {
  rows: readonly Row[]
  issues: readonly IssueFacts[]
  automation: readonly AutomationRecord[]
  launches?: readonly LaunchRecord[]
  queued: (key: SubjectKey) => boolean
  maxThreads: number
  /** docketship#2703: the running-thread counts the caller maintains. Absent: counted over `rows`. */
  running?: RunningCounts
}

function evaluateEpicVerifies(input: EpicVerifyInput): { picks: Array<{ key: SubjectKey; wait: string }>; skips: EpicVerifySkip[] } {
  const running = input.running?.total ?? runningThreadCount(input.rows)
  const issues = new Map(input.issues.map((issue) => [issue.key, issue]))
  const byRef = new Map(input.issues.map((issue) => [refOf(issue), issue]))
  const skips: EpicVerifySkip[] = []
  const picks = input.rows.flatMap((row) => {
    if (row.kind !== 'epic' || row.state.kind !== 'idle' || row.state.t3 !== 'ok' || row.state.facts.kind !== 'needs-owner' || row.state.facts.need !== 'verify' || input.queued(row.key)) return []
    const issue = issues.get(row.key)
    if (issue?.state !== 'open' || issue.children.length === 0 || issue.children.some((c) => c.state !== 'closed')) return []
    const skip = (reason: string): [] => {
      skips.push({ key: row.key, reason })
      return []
    }
    if (running >= input.maxThreads) return skip(`thread cap: ${running} running of ${input.maxThreads}`)
    // An epic with no `## Stories` heading declares no stories to leave unfiled, so its linked sub-issues are the whole list.
    const problems = (issue.epicChildren?.problems ?? []).filter((problem) => problem !== NO_STORIES_HEADING)
    if (problems.length > 0) return skip(`child problems: ${problems.join('; ')}`)
    const marker = issue.marker
    const wait = marker?.reason
    const childrenWait = marker?.status === 'blocked' && wait != null && CHILDREN_WAIT.test(wait)
    let key: string
    let since: string
    if (childrenWait) {
      since = marker.confirmedAt ?? ''
      if (issue.epicChildren === undefined) return skip('sub-issues not read')
      if (!Number.isFinite(Date.parse(since))) return skip('children wait marker has no confirmedAt')
      const refs = new Set((marker.refs ?? []).map((ref) => ref.toLowerCase()))
      if (refs.size !== issue.children.length || issue.children.some((c) => !refs.has(c.ref.toLowerCase()))) return skip('children wait marker refs differ from the epic children')
      key = wait
    } else {
      const closedAts = issue.children.flatMap((c) => byRef.get(c.ref.toLowerCase())?.closedAt ?? [])
      if (closedAts.length === 0) return skip(`no closedAt for children: ${issue.children.map((c) => c.ref).join(', ')}`)
      since = closedAts.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b))
      key = `children closed ${since}`
    }
    if (input.automation.some((record) => record.rule === 'epic-verify' && record.threadId === row.key && record.key === key)) return []
    if (input.launches?.some((launch) => launch.subjectKey === row.key && launch.kind === 'verify' && Date.parse(launch.createdAt) >= Date.parse(since))) return []
    return [{ key: row.key, wait: key }]
  })
  return { picks: picks.slice(0, Math.max(0, input.maxThreads - running)), skips }
}

/**
 * An epic whose children have all closed earns one automatic Verify. A filed-children wait marker keys the pick by the durable wait (its refs must name every child);
 * docketship#1315: an epic with no such marker keys it by the newest child close. Either key, once spent in an `epic-verify` record or a `verify` launch, blocks a second pick.
 * docketship#1941: a missing `## Stories` heading does not block the pick; any other `epicChildren` problem does.
 */
export function pickEpicVerifies(input: EpicVerifyInput): Array<{ key: SubjectKey; wait: string }> {
  return evaluateEpicVerifies(input).picks
}

/** docketship#1941: each epic at `need: verify` with every child closed that {@link pickEpicVerifies} left out for want of a thread slot, a clean child list or a child close time. */
export function epicVerifySkips(input: EpicVerifyInput): EpicVerifySkip[] {
  return evaluateEpicVerifies(input).skips
}

/** docketship autostart-allowlist: what a listed repo autostarts with when its policy sets no `autostart`. */
const LISTED_DEFAULT: NonNullable<RepoPolicy['autostart']> = { max: 1, labels: ['approved'] }

/**
 * docketship autostart-allowlist: a repo's effective `autostart` and rank. List null (the pref is unset): the policy's `autostart`, rank 0. List set: an unlisted repo gets
 * null; a listed repo gets its policy `autostart`, else {@link LISTED_DEFAULT}, and its position in the list as rank.
 */
export function listedAutostart(autostart: RepoPolicy['autostart'] | undefined, list: readonly string[] | null, repo: string): { autostart: RepoPolicy['autostart']; rank: number } {
  if (list === null) return { autostart: autostart ?? null, rank: 0 }
  const rank = list.indexOf(repo.toLowerCase())
  return rank < 0 ? { autostart: null, rank: Number.MAX_SAFE_INTEGER } : { autostart: autostart ?? LISTED_DEFAULT, rank }
}

/** docketship#821: a story whose only gap is a missing `## Done when` reads Draft (`define`); the Start brief writes the Done-when, so autostart takes it. */
export function isMissingDoneWhen(facts: Facts): boolean {
  return facts.kind === 'needs-owner' && facts.need === 'define'
}

/**
 * docketship#3593: a thread that took the story with `agent-in-progress` owns it. The bridge never sets this label itself (a story with a bridge thread reads busy, not idle),
 * so an idle story that carries it belongs to another thread, which has no closing PR until it opens one. `label-sync` drops the label after 24 h with no thread and no PR.
 */
function isClaimed(issue: IssueFacts): boolean {
  return issue.labels.includes('agent-in-progress')
}

/** The conditions on the issue alone that let autostart press Start on a story, whatever its facts say: the policy's labels, no blocking label, no claim (docketship#3593), nothing parked, no closing PR. */
function startableIssue(issue: IssueFacts, autostart: NonNullable<RepoPolicy['autostart']>): boolean {
  if (isClaimed(issue)) return false
  if (!autostart.labels.every((label) => issue.labels.includes(label)) || BLOCKING_LABELS.some((label) => issue.labels.includes(label))) return false
  return issue.parked.length === 0 && issue.closingPrs.length === 0
}

/** An idle open story's facts and issue let autostart press Start on it, given the repo's `autostart` policy. */
function startable(facts: Facts, issue: IssueFacts, autostart: NonNullable<RepoPolicy['autostart']>): boolean {
  // A Draft row with lint on an existing Done-when stays out: only a missing section is the Start brief's to write.
  if (facts.kind !== 'ready' && !(isMissingDoneWhen(facts) && !issue.hasDoneWhen && issue.lint.length === 0)) return false
  return startableIssue(issue, autostart)
}

/** FRAME-11 (#1725): per story key, the threads whose cancelled run in the last hour counts against an automatic restart (two cap it). */
export function cancelledThreadsOf(automation: readonly AutomationRecord[], now: number): Map<string, Set<string>> {
  const cancelled = new Map<string, Set<string>>()
  for (const record of automation) {
    const at = Date.parse(record.at)
    if (record.rule !== 'settle-cancelled' || record.status === 'dropped' || record.key === null || at < now - 3_600_000 || at > now || !Number.isFinite(at)) continue
    if (record.payload?.action.rule === 'settle-cancelled' && record.payload.action.cleanup) continue
    const threads = cancelled.get(record.key) ?? new Set<string>()
    threads.add(record.threadId)
    cancelled.set(record.key, threads)
  }
  return cancelled
}

/** docketship#1514: the op autostart launches a row with. A defect row awaiting its repro runs `repro`; every other eligible story runs `start`. */
export type AutostartOp = 'start' | 'repro'

/** docketship#1514: the options of {@link autostartOpOf}. */
interface EligibilityOpts {
  queued: boolean
  cancelledThreads?: number
  /** The launch records. A `repro` launch on the row spends its automatic repro: a repro thread that posts nothing leaves the row on `repro`, and the next tick would start another. Absent: none. */
  launches?: readonly LaunchRecord[]
}

/**
 * FRAME-11 (#1725), docketship#1514: the op autostart would launch on `row` given the repo's `autostart` policy, or null. An idle story with a ready T3 and an open issue,
 * no Start waiting in the queue (`opts.queued`) and fewer than two cancelled runs in the last hour (`opts.cancelledThreads`), whose facts read either ready ({@link startable}: `start`)
 * or `repro` on an issue that passes the same issue conditions ({@link startableIssue}) with no earlier `repro` launch: `repro`. It ignores slots; the caps belong to the pick.
 */
function autostartOpOf(row: Row, issue: IssueFacts | undefined, autostart: NonNullable<RepoPolicy['autostart']>, opts: EligibilityOpts): AutostartOp | null {
  if (row.kind !== 'story' || row.state.kind !== 'idle' || row.state.t3 !== 'ok' || opts.queued) return null
  if (issue === undefined || issue.state !== 'open' || (opts.cancelledThreads ?? 0) >= 2) return null
  // docketship#4101: a comparing group's story reads idle with ready facts, and waits for the owner's pick. A row with a group is startable only where it lists Start.
  if (row.attempts !== undefined && !row.presentation.actions.some((a) => a.op === 'start')) return null
  const facts = row.state.facts
  if (facts.kind === 'needs-owner' && facts.need === 'repro') {
    const spent = (opts.launches ?? []).some((launch) => launch.kind === 'repro' && launch.subjectKey.toLowerCase() === row.key.toLowerCase())
    return !spent && startableIssue(issue, autostart) ? 'repro' : null
  }
  return startable(facts, issue, autostart) ? 'start' : null
}

/** FRAME-11 (#1725): true when autostart would launch `row` (a Start, or a repro for a defect row, {@link autostartOpOf}). It ignores slots; the caps belong to the pick. */
export function isAutostartEligible(row: Row, issue: IssueFacts | undefined, autostart: NonNullable<RepoPolicy['autostart']>, opts: EligibilityOpts): boolean {
  return autostartOpOf(row, issue, autostart, opts) !== null
}

/**
 * FRAME-18: the open `blocked_by` links of a story, as `owner/repo#N`.
 */
export function openBlockersOf(issue: Pick<IssueFacts, 'blockedBy'>): string[] {
  return issue.blockedBy.filter((blocker) => blocker.state === 'open').map((blocker) => blocker.ref)
}

/**
 * FRAME-18: true when `row` is an idle story that autostart would start once its open `blocked_by` links close: the same issue conditions and caps as
 * {@link isAutostartEligible}, with the facts `blocked` by those links alone (a thread's `WAITING ON` marker is not a link) and no lint finding on the issue.
 * It says nothing about the blockers; the frame's queue follows them.
 */
export function isChainWaiting(row: Row, issue: IssueFacts | undefined, autostart: NonNullable<RepoPolicy['autostart']>, opts: { queued: boolean; cancelledThreads?: number }): boolean {
  if (row.kind !== 'story' || row.state.kind !== 'idle' || row.state.t3 !== 'ok' || opts.queued || row.state.facts.kind !== 'blocked') return false
  if (issue === undefined || issue.state !== 'open' || issue.lint.length > 0 || (opts.cancelledThreads ?? 0) >= 2) return false
  // docketship#4829: the queue cannot follow a blocker GitHub only counts, so such a story waits on something nothing here sees close.
  if ((issue.unlistedBlockers ?? 0) > 0) return false
  const links = openBlockersOf(issue)
  return links.length > 0 && row.state.facts.refs.every((ref) => links.includes(ref)) && startableIssue(issue, autostart)
}

/** One row autostart may launch: the op, the issue's age, its repo's rank, its place in the owner's story order (docketship#2952), its bug standing when the bug is past budget (docketship#2954), and whether its epic is close to done (docketship#5027). */
interface AutostartPick {
  key: SubjectKey
  op: AutostartOp
  createdAt: string
  rank: number
  order: number
  bug: Pick<BugInput, 'tier' | 'createdAt'> | null
  closing: boolean
}

/** docketship#2954: the issue as a bug past its budget, or null for a story, an issue inside its budget, and a tier with no budget. */
function pastBudgetBug(issue: IssueFacts, now: number): AutostartPick['bug'] {
  const bug = { tier: tierOf(issue.labels), createdAt: issue.createdAt }
  return isBug(issue.labels) && pastBudget(bug, now) ? bug : null
}

/** docketship#2952: a ranked story before an unranked one, lower rank first. Among unranked ones, a story of an epic close to done first (docketship#5027), then the older story first. */
function byOrderThenAge(a: AutostartPick, b: AutostartPick): number {
  if (a.order !== b.order) return a.order < b.order ? -1 : 1
  if (a.closing !== b.closing) return a.closing ? -1 : 1
  return Date.parse(a.createdAt) - Date.parse(b.createdAt)
}

/** docketship#2954: a bug past budget sorts ahead of every other pick, by tier and then age; the rest sort by {@link byOrderThenAge}. */
function byBudgetThenOrderThenAge(a: AutostartPick, b: AutostartPick): number {
  if (a.bug !== null && b.bug !== null) return compareBugs(a.bug, b.bug)
  if (a.bug !== null || b.bug !== null) return a.bug !== null ? -1 : 1
  return byOrderThenAge(a, b)
}

/**
 * The rows to launch on this tick and the op to launch each with (docketship#1514): per repo with `autostart`, the oldest eligible stories, as many as the repo and the bridge have free slots for.
 * A `repro` pick takes a slot the same as a `start` pick.
 */
export function pickAutostartOps(input: AutostartInput): Array<{ key: SubjectKey; op: AutostartOp }> {
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const now = (input.now ?? new Date(ports().clock.now())).getTime()
  const cancelled = cancelledThreadsOf(input.automation ?? [], now)
  const allRunning = input.running?.total ?? runningThreadCount(input.rows)
  const byRepo = new Map<string, Row[]>()
  for (const row of input.rows) byRepo.set(row.repo.toLowerCase(), [...(byRepo.get(row.repo.toLowerCase()) ?? []), row])
  const prCounts = storyPrCounts(input.prs ?? [])
  const closingStories = new Set(closingEpics(input.issues).flatMap((epic) => epic.open))
  const rankOf = input.rankOf ?? (() => 0)
  const storyRank = input.storyRank ?? (() => null)
  const picks: Array<AutostartPick> = []
  let bridgeSlots = input.maxThreads - allRunning
  // docketship autostart-allowlist: a higher-ranked repo takes bridge slots first. With no ranks the sort is stable, so the order stays the rows'.
  for (const [repo, rows] of [...byRepo].sort(([a], [b]) => rankOf(a) - rankOf(b))) {
    const autostart = input.policyOf(repo)?.autostart ?? null
    if (autostart === null) continue
    if (backlogHeld(autostart.prBacklogMax, prCounts.get(repo.toLowerCase()) ?? 0)) continue
    const slots = Math.min(autostart.max - (input.running?.inRepo(repo) ?? runningThreadCount(rows)), bridgeSlots)
    if (slots <= 0) continue
    const eligible: Array<AutostartPick> = []
    for (const row of rows) {
      const issue = issueOf.get(row.key)
      const op = autostartOpOf(row, issue, autostart, { queued: input.queued(row.key), cancelledThreads: cancelled.get(row.key)?.size ?? 0, launches: input.launches })
      if (issue === undefined || op === null) continue
      eligible.push({ key: row.key, op, createdAt: issue.createdAt, rank: rankOf(repo), order: storyRank(repo, refOf(issue)) ?? Number.POSITIVE_INFINITY, bug: pastBudgetBug(issue, now), closing: closingStories.has(refOf(issue)) })
    }
    eligible.sort(byBudgetThenOrderThenAge)
    const chosen = eligible.slice(0, slots)
    picks.push(...chosen)
    bridgeSlots -= chosen.length
  }
  // docketship autostart-allowlist: repo rank first, then a bug past budget (docketship#2954), then the owner's story order (docketship#2952), then an epic close to done (docketship#5027), then age; the slot budget keeps the head of this order.
  const ordered = picks.sort((a, b) => a.rank - b.rank || byBudgetThenOrderThenAge(a, b)).map((p) => ({ key: p.key, op: p.op }))
  return input.slotBudget === undefined || input.slotBudget === null ? ordered : ordered.slice(0, Math.max(0, input.slotBudget))
}

/** docketship#838: one story a cleanup thread covers, with the problem its row shows (the row's label). */
export interface CleanupRow {
  /** The story's subject key, `story:owner/repo#N`. */
  key: SubjectKey
  number: number
  title: string
  url: string
  problem: string
}

/** docketship#838: a repo's cleanup thread: it runs on the oldest covered story's row and covers `rows`, oldest first. */
export interface CleanupPick {
  repo: string
  subject: SubjectKey
  rows: CleanupRow[]
}

export interface CleanupInput extends AutostartInput {
  /** True for a thread a cleanup launch started. */
  isCleanupThread: (threadId: string) => boolean
  /** docketship#4313: the cleanups that covered `key`, each with when its thread last moved (its launch's attempt while T3 lists no thread) and the problem it was sent for; empty when none did. */
  coversOf: (key: SubjectKey) => readonly CleanupCover[]
}

/** docketship#838: the covered stories a cleanup launch's args hold (`overrides.cleanup`); empty for any other args. */
function cleanupRowsOf(args: unknown): CleanupRow[] {
  if (typeof args !== 'object' || args === null || !('overrides' in args)) return []
  const { overrides } = args
  if (typeof overrides !== 'object' || overrides === null || !('cleanup' in overrides) || !Array.isArray(overrides.cleanup)) return []
  return overrides.cleanup.filter((r: unknown): r is CleanupRow => typeof r === 'object' && r !== null && 'key' in r && typeof r.key === 'string')
}

/** The core sections of a story whose record keeps it off the build list: a data finding (no epic) or no Done-when. */
export const CLEANUP_SECTIONS: ReadonlySet<Section> = new Set<Section>(['tidy', 'draft'])

/**
 * docketship#838: the cleanup threads to start this tick, at most one per repo with `autostart`. A repo's thread covers every idle open story
 * in core section `tidy` or `draft`, except one autostart would start itself (#821) and one a finished cleanup covered for the problem it still shows and nobody has edited since (`cleanupHold`, docketship#4313). A repo is skipped while any of its rows
 * is busy on a cleanup thread. Each pick takes one slot of `maxThreads` and of `slotBudget`; the repo's `autostart.max` does not bound it.
 */
export function pickCleanups(input: CleanupInput): CleanupPick[] {
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const nowMs = (input.now ?? new Date(ports().clock.now())).getTime()
  const byRepo = new Map<string, Row[]>()
  for (const row of input.rows) byRepo.set(row.repo.toLowerCase(), [...(byRepo.get(row.repo.toLowerCase()) ?? []), row])
  let bridgeSlots = Math.min(input.maxThreads - (input.running?.total ?? runningThreadCount(input.rows)), input.slotBudget ?? Number.POSITIVE_INFINITY)
  const picks: CleanupPick[] = []
  for (const [repo, rows] of byRepo) {
    if (bridgeSlots <= 0) break
    const autostart = input.policyOf(repo)?.autostart ?? null
    // A cleanup edits story records and builds nothing, so the repo's `autostart.max` does not bound it (as for a Fix, docketship#1603); the bridge and the hourly budget do.
    if (autostart === null) continue
    if (rows.some((row) => isCleanupBusy(row, input.isCleanupThread))) continue
    const covered: Array<CleanupRow & { createdAt: string }> = []
    for (const row of rows) {
      if (row.kind !== 'story' || row.state.kind !== 'idle' || row.state.t3 !== 'ok' || !CLEANUP_SECTIONS.has(row.presentation.section) || input.queued(row.key)) continue
      const issue = issueOf.get(row.key)
      // #821: a Draft story autostart can start itself gets its Done-when from the Start brief, so it is not the cleanup's.
      // docketship#3593: a claimed story's thread is editing its record, so a cleanup does not cover it. docketship#5376: so is a story an unseen thread marked active.
      if (issue === undefined || issue.state !== 'open' || isClaimed(issue) || unseenClaim(issue, input.launches ?? [], nowMs) || startable(row.state.facts, issue, autostart)) continue
      // docketship#4313: a story a cleanup covered is held only while its issue is unedited and still shows the problem the cleanup was sent for; a changed problem is covered again.
      if (cleanupHold(input.coversOf(row.key), row.presentation.label, issue.updatedAt) !== 'open') continue
      covered.push({ key: row.key, number: issue.number, title: issue.title, url: issue.url, problem: cleanupProblemOf(row.presentation.label), createdAt: issue.createdAt })
    }
    if (covered.length === 0) continue
    covered.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    const first = covered[0]!
    picks.push({ repo: rows[0]!.repo, subject: first.key, rows: covered.map(({ createdAt: _createdAt, ...row }) => row) })
    bridgeSlots -= 1
  }
  return picks
}

/**
 * docketship#4313: the cleanups that covered each story, from the cleanup launch records. A launch's covers move when its thread last moved (`threadMovedAt`), or at its attempt while T3 lists no thread.
 * docketship#1686, #2744: a launch that failed ran no work (a config fault, or an `internal` error while T3 was down); it holds its rows for 30 minutes and covers them again after.
 */
export function cleanupCoversOf(records: ReadonlyArray<{ threadId: string; attemptedAt: string; errorCode: string | null; args?: unknown }>, threadMovedAt: (threadId: string) => string | undefined, at: Date): Map<string, CleanupCover[]> {
  const out = new Map<string, CleanupCover[]>()
  for (const rec of records) {
    if (rec.errorCode !== null && at.getTime() - Date.parse(rec.attemptedAt) >= CONFIG_FAULT_PAUSE_MS) continue
    const movedAt = threadMovedAt(rec.threadId) ?? rec.attemptedAt
    for (const row of cleanupRowsOf(rec.args)) out.set(row.key, [...(out.get(row.key) ?? []), { movedAt, problem: cleanupProblemOf(row.problem) }])
  }
  for (const covers of out.values()) covers.sort((a, b) => Date.parse(a.movedAt) - Date.parse(b.movedAt))
  return out
}

/** A row whose current thread is a cleanup thread: starting, working or ended, until the thread settles. */
function isCleanupBusy(row: Row, isCleanupThread: (threadId: string) => boolean): boolean {
  const threadId = currentThreadIdOf(row)
  return threadId !== null && isCleanupThread(threadId)
}

export interface FixInput extends AutostartInput {
  /** The open PRs the last derive read: a PR row's head sha and the stories it closes. */
  prs: readonly PrSnapshot[]
  /** The ledger's automation records; a PR row with a `fix` record for its head sha has spent that sha's launch. */
  automation: readonly AutomationRecord[]
  /**
   * docketship#3052: the Fix records of one PR row (`fix`, `fix-relaunch`, `fix-deferred`, `fix-exhausted`, `fix-rerun`, `fix-noop-base`, `fix-base-retry`, by `threadId`), from a maintained index. Absent: one walk of {@link automation} groups them, when the first red PR row asks.
   * The hub's rows read passes it, so the scan reads the records of the red rows it decides and no others.
   */
  fixRecordsOf?: (key: SubjectKey) => readonly AutomationRecord[]
  /** docketship#1686: the launch ledger; a head sha whose Fix launch failed on a config fault is not spent. Absent: no launch is read. */
  launches?: readonly LaunchRecord[]
  /** docketship#5438: why the launch runner starts nothing now (a pause, a load hold, a usage hold: `Starts wait: ...`). A row the scan would pick but no slot reaches reads this as its note, not the hourly-budget or thread-cap note those holds also zero. Absent: no hold. */
  slotHold?: string
  /** docketship#1912: how the Fix thread launched on this head sha ended, as a row note. Absent: the row reads {@link SPENT_NOTE}. */
  fixEnding?: (key: SubjectKey, headSha: string) => string
  /** The Fix launched on this head sha was lost to infrastructure: T3 does not list its thread, its worktree is gone, or it ended with no report. Absent: no Fix is lost, so no idle row is relaunched. */
  fixLost?: (key: SubjectKey, headSha: string) => boolean
  /** The Fix launched on this head sha ended with a settle and no push. Absent: no Fix is read as settled, so none is relaunched for it. */
  fixSettled?: (key: SubjectKey, headSha: string) => boolean
  /** docketship#4679: how the newest Fix thread on this head sha stands. An exhausted head that already had a Fix reads it: `own` keeps that thread's note. Absent: no such head is exhausted. */
  fixNewest?: (key: SubjectKey, headSha: string) => 'settled' | 'lost' | 'own'
  /** The Fix launched on this head sha ended `WAITING ON <owner>` or `WAITING ON merge` naming a merge hold. Absent: no wait is read, so none is relaunched. */
  fixWaitedOnMergeHold?: (key: SubjectKey, headSha: string) => boolean
  /** docketship#4324: the Fix launched on this head sha ended `WAITING ON checks` on a background task of its own. On an idle row nothing wakes it, so the head earns one relaunch. Absent: no wait is read, so none is relaunched. */
  fixWaitedOnChecks?: (key: SubjectKey, headSha: string) => boolean
  /** docketship#3260: the thread and run of a Fix on this head sha whose run was cancelled. With no docketship Stop on that run, the head earns one relaunch on an idle row. Absent: no cancel is read. */
  fixCancelledRun?: (key: SubjectKey, headSha: string) => { threadId: string; runId: string | null } | null
  /** The repo's current `merge_hold` lists (`owner/repo`, any letter case). A Fix that waited on a merge hold is relaunched once these lists no longer hold the PR. Absent: no hold reads as lifted. */
  mergeHoldOf?: (repo: string) => RepoPolicy['mergeHold'] | undefined
  /** True when the hub reruns the failed CI jobs of a checks-only head whose Fix settled with no push (`fix-retry.ts`). That rerun goes first: the settled Fix is relaunched once the head has had its rerun. */
  rerunsChecks?: boolean
  /** docketship#3781: true when a live thread holds the worktree of this PR's head branch with uncommitted edits, so a Fix there would share its checkout. Absent: no worktree is held. */
  worktreeHeld?: (pr: PrSnapshot) => boolean
  /** reqts/fix-skips-process-checks.md: the repo's `fix.skip_checks` (check names a Fix cannot clear). Absent: {@link DEFAULT_FIX_SKIP_CHECKS}. */
  fixSkipChecksOf?: (repo: string) => readonly string[]
  /** docketship#3844: true when the hub brings this PR up to date with its base this tick (its failing check ran while develop was red), so no Fix launches for it. Absent: no PR is. */
  staleRed?: (key: SubjectKey) => boolean
  /**
   * docketship#4551: the hub's no-push retry read (`fixRetryOf` in `fix-retry.ts`): what the hub would try next on a red PR row whose Fix already ran on its head sha, or null for nothing. A reader that names notes only
   * (the hub's rows) passes it, so a retry due but held by a Fix launch limit names the limit. It picks nothing and writes no record. Absent: the row reads the Fix ending note.
   */
  retryDue?: FixRetryOf
  /** docketship#4841: told each red PR row whose escalated Fix relaunch a merge hold stops, with the holds, also when the row's note names another blocker. The row's card reads it. */
  onHeldRelaunch?: (key: SubjectKey, holds: string) => void
  /** docketship#4679: the snapshot's base branch heads. A PR with no Fix left gets one more on each base tip it has not tried. Absent: no tip is read, so an exhausted PR waits for the owner. */
  envs?: readonly EnvSnapshot[]
}

/** docketship#823: one Fix launch for a red PR row, at the head sha it was red on. */
export interface FixPick {
  key: SubjectKey
  headSha: string
  /** docketship#862: the PR row is busy on a story thread that ended `missing` (silent, nudged to the cap) and nobody has settled. The row lists no Fix action then, so the tick skips the action check. docketship#1686: also true for a row busy on a Fix launch that failed on a config fault 30 minutes ago. */
  unsettled: boolean
  /** docketship#1604: the head reads red with `conflict` only, checks green. The launch record says so, and the Fix before it stops counting against {@link FIX_THREAD_CAP}. */
  conflictOnly: boolean
  /** docketship#1967: the row is busy on a Fix launch that read `failed: not-listed` for {@link CONFIG_FAULT_PAUSE_MS}, and this head sha has had no relaunch yet. The tick writes a `fix-relaunch` record before the send. */
  relaunch: boolean
  /** docketship#4781, #4807: set on the relaunch of an escalated Fix whose launch ran no thread (T3 never listed it, or a config fault): it carries the escalation brief and model, and its `fix-relaunch` record has the value {@link FIX_ESCALATED_RELAUNCH}. */
  escalated?: true
  /** Set only by {@link pickFixRetries}: the row's Fix already settled with no push, and this is the one more attempt the hub makes. */
  retry?: FixRetryKind
  /** docketship#4679: set on the one more Fix of a PR with no Fix left: the base tip it launches on. The head sha may have had a Fix already, so the launch is claimed per head and tip. */
  exhaustedBase?: string
}

/**
 * docketship#2907: the ledger's Fix records, grouped by PR row in ledger order. Every Fix helper below reads only the records of the row it is asked about, so each reads that row's list in place of the
 * whole ledger (5,000 records walked for each of 150 red rows cost ~20 ms per scan in a profile-sized world). One pass builds the index; it is kept while the same array is handed in again,
 * which a rows compute after one thread's change does, since the ledger did not move. An array that grew since the index was built is indexed again.
 */
const FIX_RECORD_RULES: ReadonlySet<string> = new Set(['fix', 'fix-relaunch', 'review-relaunch', 'fix-deferred', 'fix-exhausted', 'fix-rerun', 'fix-noop-base', 'fix-base-retry', 'fix-escalated'])
const fixRecordIndexes = new WeakMap<readonly AutomationRecord[], { length: number; byKey: Map<SubjectKey, AutomationRecord[]> }>()
const NO_RECORDS: readonly AutomationRecord[] = []
function fixRecordsByKey(automation: readonly AutomationRecord[]): Map<SubjectKey, AutomationRecord[]> {
  const kept = fixRecordIndexes.get(automation)
  if (kept !== undefined && kept.length === automation.length) return kept.byKey
  const byKey = new Map<SubjectKey, AutomationRecord[]>()
  for (const r of automation) {
    if (!FIX_RECORD_RULES.has(r.rule)) continue
    const list = byKey.get(r.threadId)
    if (list === undefined) byKey.set(r.threadId, [r])
    else list.push(r)
  }
  fixRecordIndexes.set(automation, { length: automation.length, byKey })
  return byKey
}

/** docketship#1686: a PR row busy on a Fix launch that failed on a config fault (T3 refused or did not answer, no project) at least {@link CONFIG_FAULT_PAUSE_MS} ago; the Fix launches again in place. */
const configFaultedFix = (row: Row, nowMs: number): boolean =>
  row.state.kind === 'busy' && row.state.work.kind === 'failed' && row.state.work.launch.kind === 'fix' && isConfigFault(row.state.work.why) && nowMs - Date.parse(row.state.work.at) >= CONFIG_FAULT_PAUSE_MS

/**
 * docketship#1967: when a PR row busy on a Fix launch that T3 never listed (`failed: not-listed`) turned so, in ms; null for any other row. A head sha with its relaunch unspent gets it
 * {@link CONFIG_FAULT_PAUSE_MS} later. The launcher retries it in place with the launch's own command id, so a thread that landed late comes back as the same thread.
 */
const notListedFixAt = (row: Row): number | null =>
  row.state.kind === 'busy' && row.state.work.kind === 'failed' && row.state.work.launch.kind === 'fix' && row.state.work.why === 'not-listed' ? Date.parse(row.state.work.at) : null

/**
 * docketship#4984: true when a PR row is busy on a Review launch that read `failed: not-listed` and the hub already spent that launch's one relaunch (`review-relaunch` record), so its second `not-listed` waits for the owner.
 * docketship#5521: the same for a Review launch that failed `internal`, whose one relaunch is per head sha. A row with its relaunch unspent, or one not busy on a failed Review launch, reads false.
 */
const reviewRelaunchLost = (row: Row, records: (key: SubjectKey) => readonly AutomationRecord[], headSha: string | null): boolean => {
  const recordKey = reviewRelaunchKeyOf(row, headSha)
  return recordKey !== null && reviewRelaunchSpent(records(row.key), row.key, recordKey)
}

/** docketship#1967: true once the bridge has relaunched the Fix for this head sha after a `not-listed` failure; a second `not-listed` then waits for the owner. */
const fixRelaunched = (automation: readonly AutomationRecord[], key: SubjectKey, headSha: string): boolean =>
  automation.some((r) => r.rule === 'fix-relaunch' && r.threadId === key && r.key === headSha)

/** docketship#4781, #4807: the `fix-relaunch` value of the one relaunch an escalated Fix gets after `failed: not-listed` or a config fault, counted apart from the head's other relaunch. */
export const FIX_ESCALATED_RELAUNCH = 'escalated'

/** docketship#4781: true when the newest Fix sent on this head sha is the escalated one: it has a `fix-escalated` record (the escalated Fix writes no `fix` record) and no `fix` record after it. */
const escalatedIsNewest = (automation: readonly AutomationRecord[], key: SubjectKey, headSha: string): boolean => {
  const mine = automation.filter((r) => r.threadId === key && r.key === headSha)
  const escalated = mine.find((r) => r.rule === 'fix-escalated')
  return escalated !== undefined && !mine.some((r) => r.rule === 'fix' && Date.parse(r.at) > Date.parse(escalated.at))
}

const escalatedRelaunched = (automation: readonly AutomationRecord[], key: SubjectKey, headSha: string): boolean =>
  automation.some((r) => r.rule === 'fix-relaunch' && r.threadId === key && r.key === headSha && r.value === FIX_ESCALATED_RELAUNCH)

/**
 * True when the bridge already launched a Fix for this PR row at this head sha. docketship#1686: a launch that failed on a config fault (T3 refused, unreachable, no project) ran no Fix, so its sha is not spent.
 * docketship#4807: a sha that used the escalated Fix's relaunch stays spent when that relaunch fails the same way, since it was the head's last launch.
 */
const fixSpent = (automation: readonly AutomationRecord[], key: SubjectKey, headSha: string, launches: readonly LaunchRecord[] = []): boolean =>
  automation.some((r) => r.rule === 'fix' && r.threadId === key && r.key === headSha) && (escalatedRelaunched(automation, key, headSha) || !fixConfigFaulted(automation, launches, key, headSha))

/** The first `fix` record of this head sha: when its Fix launch was sent. Null when the sha has none. */
const fixSentAt = (automation: readonly AutomationRecord[], key: SubjectKey, headSha: string): number | null => {
  const times = automation.filter((r) => r.rule === 'fix' && r.threadId === key && r.key === headSha).map((r) => Date.parse(r.at))
  return times.length === 0 ? null : Math.min(...times)
}

/**
 * A red PR row with no live thread whose spent Fix for `headSha` ended in a way that earns one relaunch on that sha, at least {@link CONFIG_FAULT_PAUSE_MS} after the launch was sent
 * (a thread T3 has not listed yet is not lost). The row is idle, busy on an unsettled `missing` thread (#862), busy on a thread whose worktree is gone, or busy on an unsettled thread whose merge ask
 * or done claim went red ({@link staleMergeAsk}, {@link staleDoneClaim}). The endings:
 * - lost to infrastructure ({@link FixInput.fixLost}): no thread in T3, a gone worktree, no report;
 * - ended `interrupted` on a busy row with no Stop request (docketship#4326, {@link staleInterruptedRun});
 * - settled with no push ({@link FixInput.fixSettled}), on an idle row. A head that conflicts with its base waits for the base-move retry, and a checks-only head the hub can rerun CI for gets that rerun first ({@link FixInput.rerunsChecks});
 * - cancelled with no docketship Stop on that run, on an idle row, which is how `settle-cancelled` leaves it (docketship#3260, {@link FixInput.fixCancelledRun});
 * - ended `WAITING ON checks` (docketship#4324) on an idle row: the Fix's own wake is gone, so no one reruns it ({@link FixInput.fixWaitedOnChecks});
 * - ended `WAITING ON <owner>` or `WAITING ON merge` naming a merge hold. A head red on checks relaunches while the hold still applies (docketship#3866: the owner cannot merge a red PR), on an idle row
 *   or one busy on the merge ask. Any other head relaunches on an idle row, once the repo's current `merge_hold` lists no longer hold the PR. No readable policy: no relaunch.
 * - a head that conflicts with its base, on a row busy on a merge-hold ask or after a Fix that ended on one: a hold stops the merge, not a rebase, so it needs no policy (docketship#4323).
 *   {@link heldConflictFixOwed} is its cap: one conflict-only Fix per head sha, whatever other relaunch the sha has had. Every other ending shares the one relaunch.
 * A row whose run is still draining waits.
 */
function relaunchable(
  row: Row,
  pr: PrSnapshot,
  facts: Extract<Row['state']['facts'], { kind: 'red' }>,
  closed: readonly IssueFacts[],
  input: FixInput,
  records: readonly AutomationRecord[],
  nowMs: number,
  conflictOnly: boolean,
): boolean {
  const idle = row.state.kind === 'idle' && row.state.t3 === 'ok'
  const mergeAsk = staleMergeAsk(row.state)
  const interrupted = interruptedFix(row, input.automation)
  if (!(idle || mergeAsk || staleDoneClaim(row.state) || unsettledMissing(row) || worktreeGone(row) || interrupted)) return false
  const headSha = pr.headSha
  if (headSha === null || !fixSpent(records, row.key, headSha, input.launches)) return false
  const sentAt = fixSentAt(records, row.key, headSha)
  if (sentAt === null || nowMs - sentAt < CONFIG_FAULT_PAUSE_MS) return false
  const open = !fixRelaunched(records, row.key, headSha)
  if (open && input.fixLost?.(row.key, headSha) === true) return true
  // docketship#4326: the run that ended `interrupted` is the spent Fix on this head, so the one relaunch is due once the pause has passed.
  if (open && interrupted) return true
  if (!(idle || mergeAsk)) return false
  // A draining run is still live on the branch: a launch would answer with that thread and spend the try.
  if (row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.draining) return false
  const waited = input.fixWaitedOnMergeHold?.(row.key, headSha) === true
  if (facts.why.includes('conflict') && (mergeAsk || waited) && heldConflictFixOwed(records, row.key, headSha, conflictOnly)) return true
  if (!open) return false
  if (idle && input.fixSettled?.(row.key, headSha) === true) {
    // A head that conflicts with its base is the base-move retry's (`fix-retry.ts`): another Fix on an unmoved base would push nothing again.
    if (facts.why.includes('conflict')) return false
    const rerunFirst = input.rerunsChecks === true && facts.why.includes('checks') && !facts.why.includes('stale-status')
    return !(rerunFirst && !records.some((r) => r.rule === 'fix-rerun' && r.threadId === row.key && r.key === headSha))
  }
  if (idle && input.fixWaitedOnChecks?.(row.key, headSha) === true) return true
  const cancelled = idle ? input.fixCancelledRun?.(row.key, headSha) ?? null : null
  if (cancelled !== null && stopRequestFor(input.automation, cancelled.threadId, cancelled.runId) === undefined) return true
  if (waited) {
    const mergeHold = input.mergeHoldOf?.(row.repo)
    if (mergeHold === undefined) return false
    // A check that only waits on a person is none a Fix can clear (docketship#4329), so such a head takes the conflict path above or the lifted-hold one below.
    if (facts.why.includes('checks') && !conflictOnly) return true
    if (!idle) return false
    // A head the owner marked reviewed skips every hold, as `mergeVerdictOf` reads it.
    return (pr.reviewedSha !== null && pr.reviewedSha === headSha) || mergeHoldListHolds(pr, mergeHold, closed).length === 0
  }
  return false
}

/** A PR row busy on a thread that ended `worktree-missing`: the thread cannot run again, and the row lists no Fix action until the worktree is restored or the thread retired. */
const worktreeGone = (row: Row): boolean => row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'worktree-missing'

/** docketship#4326: a PR row busy on a thread whose run ended `interrupted` ({@link staleInterruptedRun}) that no Stop request caused. A Stop request is any ledger `stop-request` record for the thread that is not dropped. */
const interruptedFix = (row: Row, automation: readonly AutomationRecord[]): boolean => {
  if (!staleInterruptedRun(row.state) || row.state.kind !== 'busy' || row.state.work.kind !== 'ended') return false
  const threadId = row.state.work.thread.threadId
  return !automation.some((r) => r.rule === 'stop-request' && r.threadId === threadId && r.status !== 'dropped')
}

/** docketship#862: a PR row busy on a story thread that went silent, got every nudge and is still unsettled. Other endings keep the row busy: `waiting-on` checks gets a wake, a question waits for the owner. */
const unsettledMissing = (row: Row): boolean => row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'missing'

/** docketship#888: a PR gets at most this many CI threads; a red head sha after the last one writes `fix-exhausted`, and the red PR row waits (docketship#4117: the closing story gets no label) until its base moves ({@link exhaustedStepOf}) or the owner steps in. */
const FIX_THREAD_CAP = 3

/** The distinct head shas the bridge has launched a Fix on for this PR row, in launch order, each with whether its first launch record says the head read red with `conflict` only (a later conflict relaunch leaves a checks head a checks head). */
const fixLaunches = (automation: readonly AutomationRecord[], key: SubjectKey, ledger: readonly LaunchRecord[]): Array<[string, boolean]> => {
  const launches = new Map<string, boolean>()
  for (const r of automation) {
    if (r.rule !== 'fix' || r.threadId !== key || r.key === null) continue
    if (!launches.has(r.key)) launches.set(r.key, r.value === FIX_CONFLICT_ONLY)
  }
  // docketship#1686: a config-fault launch ran no Fix, so it is not one of the PR's CI threads.
  return [...launches.entries()].filter(([sha]) => !fixNeverRan(automation, ledger, key, sha))
}

/** docketship#1636: a PR gets at most this many conflict-only Fix launches in a row; a conflict-only head after the last one writes `fix-exhausted`. A launch on a red check resets the run. */
const CONFLICT_FIX_CEILING = 3

/** docketship#1636: the conflict-only Fix launches at the end of this PR row's launch order, up to the first launch on a red check. */
const conflictRun = (automation: readonly AutomationRecord[], key: SubjectKey, ledger: readonly LaunchRecord[]): number => {
  const conflictOnly = fixLaunches(automation, key, ledger).map(([, conflict]) => conflict)
  const lastCheckLaunch = conflictOnly.lastIndexOf(false)
  return conflictOnly.length - 1 - lastCheckLaunch
}

/**
 * The launches in {@link fixLaunches} less the ones that lost a race (docketship#1604). A launch that threw is counted: its `fix` records share the sha. A launch is overtaken when the head after it (the next launch, or `next` for the head under consideration) reads red
 * with `conflict` only: the Fix pushed a head whose checks are green and a develop merge dirtied it, so no Fix failed and the launch does not count.
 */
const fixesSpent = (automation: readonly AutomationRecord[], key: SubjectKey, next: { headSha: string; conflictOnly: boolean }, ledger: readonly LaunchRecord[] = []): number => {
  const heads = fixLaunches(automation, key, ledger)
  const overtaken = (index: number): boolean => (heads[index + 1]?.[1] ?? (heads[index]?.[0] !== next.headSha && next.conflictOnly))
  return heads.filter((_, index) => !overtaken(index)).length
}

/**
 * The note of the Fix launch limit that holds a Fix on `headSha` of the PR row `key`, or null when none does: {@link FIX_THREAD_CAP} head shas with a Fix (`3 Fix launches spent`), or
 * {@link CONFLICT_FIX_CEILING} conflict-only launches in a row on a conflict-only head (`3 conflict-only Fix launches in a row`). Every launch stops at the thread cap. `retry` is the no-push retry the launch would be, absent for a first launch;
 * (docketship#4542) the base-move retry adds no head to the run, and `fix-base-retry` allows one per head, so the ceiling on new heads does not stop it.
 */
const launchLimitNote = (automation: readonly AutomationRecord[], key: SubjectKey, headSha: string, conflictOnly: boolean, launches: readonly LaunchRecord[] = [], retry?: FixRetryKind['kind']): string | null => {
  const spentLaunches = fixesSpent(automation, key, { headSha, conflictOnly }, launches)
  if (spentLaunches >= FIX_THREAD_CAP) return fixNote(`${spentLaunches} Fix launches spent`, { kind: 'spent', runs: spentLaunches })
  const conflictLaunches = conflictOnly && retry !== 'fix' ? conflictRun(automation, key, launches) : 0
  return conflictLaunches >= CONFLICT_FIX_CEILING ? fixNote(`${conflictLaunches} conflict-only Fix launches in a row`, { kind: 'spent', runs: conflictLaunches }) : null
}

/**
 * docketship#4679: true when a head sha that already had a Fix has no automatic launch left. A launch limit holds it, and its newest Fix settled with no push or was lost to infrastructure (any other ending,
 * a question or a wait, keeps its own note). Then either it has a `fix-exhausted` record already, or the no-push retry cannot run either (the thread cap holds every retry;
 * the conflict-only ceiling lets the base-move retry through, so there that retry must be spent, `fix-base-retry`).
 * docketship#4869: a head below both launch limits is used up too once its escalated Fix, the last automatic attempt, ended with no push; it reads exactly as a limited head does from then on.
 */
function spentHeadExhausted(records: readonly AutomationRecord[], key: SubjectKey, headSha: string, conflictOnly: boolean, input: FixInput): boolean {
  const limited = launchLimitNote(records, key, headSha, conflictOnly, input.launches) !== null
  const newest = input.fixNewest?.(key, headSha) ?? 'own'
  if (newest === 'own') return false
  const has = (rule: AutomationRecord['rule']): boolean => records.some((r) => r.rule === rule && r.threadId === key && r.key === headSha)
  if (has('fix-exhausted')) return true
  if (!limited) return newest === 'settled' && escalatedIsNewest(records, key, headSha)
  return has('fix-base-retry') || launchLimitNote(records, key, headSha, conflictOnly, input.launches, 'fix') !== null
}

/** docketship#888: a PR row whose red head sha has no Fix left because it already had {@link FIX_THREAD_CAP} of them; the tick records it (docketship#4117: and labels no story). */
export interface FixExhaustion {
  key: SubjectKey
  headSha: string
  /** docketship#4679: the base tip the row waits on moving, written as the record's value. Absent when the snapshot holds no head for the base branch. */
  baseSha?: string
}

/**
 * docketship#4679: what a red head with no Fix left does on the base tip `tip`. `due`: this head has a `fix-exhausted` record that names a tip, and `tip` is not one the row has tried, so one more Fix launches.
 * `wait`: no Fix launches. `record` is the `fix-exhausted` record still to write: its tip is the one the newest Fix launched on, else `tip` (which is also how a record written with no tip gets one).
 * `past` is the tip the base must move past, null when the snapshot holds no head for the base branch.
 */
type ExhaustedStep = { kind: 'due'; tip: string } | { kind: 'wait'; past: string | null; record: FixExhaustion | null }

function exhaustedStepOf(records: readonly AutomationRecord[], key: SubjectKey, headSha: string, tip: string | null): ExhaustedStep {
  const here = records.filter((r) => r.rule === 'fix-exhausted' && r.threadId === key && r.key === headSha)
  if (tip === null) return { kind: 'wait', past: null, record: here.length === 0 ? { key, headSha } : null }
  const { tried, lastLaunched } = baseTipsOf(records, key)
  if (!tried.has(tip) && here.some((r) => r.value !== null)) return { kind: 'due', tip }
  const waitsOn = lastLaunched ?? tip
  return { kind: 'wait', past: tried.has(tip) ? tip : waitsOn, record: here.some((r) => r.value === waitsOn) ? null : { key, headSha, baseSha: waitsOn } }
}

/** docketship#1910: the note a person clears for a story's state: the owner answers, lifts the hold, closes the blocker, or relinks or closes the PR. */
const stateNotes = (): Partial<Record<string, string>> => ({ held: 'held', blocked: 'blocked', closed: 'closed', deferred: 'deferred', 'needs-owner': 'needs ' + ownerName() })

/** The story states a typed `story-wait` payload names (a card reads each as a wait on the story); a state outside them (`closed`, `reads ...`, a `ready-for-human` label) reads as plain text. */
const STORY_WAIT_STATES: ReadonlySet<string> = new Set(['held', 'blocked', 'deferred', 'needs-decision'])

/** `#N` for an issue in the PR's own repo, `owner/repo#N` for one elsewhere. */
const refIn = (repo: string, key: SubjectKey): string => {
  const ref = key.slice(key.indexOf(':') + 1)
  return ref.toLowerCase().startsWith(`${repo.toLowerCase()}#`) ? ref.slice(repo.length) : ref
}

/**
 * docketship#1910: why the first closing story that is not free holds the PR's Fix (#1608 read every case as `no closed story in-review`): a state other than `in-review` or `ready` first,
 * then the first blocking label; null when every closing story is free. docketship#4325: a story with an open PR reads `ready` after a `wake undelivered` marker, and autostart presses no Start on it ({@link startableIssue}), so it holds no Fix.
 */
function storyHold(repo: string, stories: ReadonlyArray<{ key: SubjectKey; row: Row | undefined; issue: IssueFacts | undefined }>): string | null {
  for (const { key, row, issue } of stories) {
    const name = `story ${refIn(repo, key)}`
    if (row?.kind !== 'story' || issue === undefined) return `${name} not read yet`
    const facts = row.state.facts.kind
    if (facts !== 'in-review' && facts !== 'ready') {
      // A budget park rides on the note (`story #1725 held: its hour budget ran out (196.5 of 72 hours)`) so the card names why the story waits.
      const reason = issue.parked.map(budgetParkReason).find((r) => r !== null)
      const state = stateNotes()[facts] ?? `reads ${facts}`
      const text = `${name} ${state}${reason === undefined ? '' : `: ${reason}`}`
      return STORY_WAIT_STATES.has(state) || state.startsWith('needs ') ? fixNote(text, { kind: 'story-wait', story: refIn(repo, key), state, ...(reason === undefined ? {} : { reason }) }) : text
    }
    const label = BLOCKING_LABELS.find((l) => issue.labels.includes(l))
    if (label !== undefined) return STORY_WAIT_STATES.has(label) ? fixNote(`${name} ${label}`, { kind: 'story-wait', story: refIn(repo, key), state: label }) : `${name} ${label}`
  }
  return null
}

/** docketship#1892: the notes on a red PR row that `fixDecisionsOf` does not press this tick, for the conditions the first notes (#1608) left silent. */
const AUTOSTART_OFF_NOTE = 'autostart off for this repo'
const SPENT_NOTE = 'Fix already launched on this head sha'
const STACKED_NOTE = fixNote('stacked on an open PR', { kind: 'waits-on-pr', ref: null })
const NO_HEAD_NOTE = 'PR head sha not read yet'
const STALE_RED_NOTE = 'branch update pending: its check failed while develop was red'
export { PICKED_NOTE }

/** docketship#1606: a conflict Fix waits at most this long past its first deferral for a sibling's merge. */
const FIX_DEFER_MS = 30 * 60_000

/** docketship#1606: the note on a conflicting PR row whose Fix waits for an overlapping sibling's auto-merge. */
const DEFER_NOTE = fixNote('waiting on an overlapping auto-merge', { kind: 'bridge-wait', wait: 'waiting on an overlapping auto-merge' })
/** docketship#3781: the note of a red PR row whose head-branch worktree a live thread holds with uncommitted edits. The head sha stays unspent, so the next tick picks the row once the edits are committed or the thread settles. */
export const WORKTREE_HELD_NOTE = "a live thread holds this PR's worktree with uncommitted edits"

/**
 * docketship#2: how long a PR must have been open before the Fix pick may launch on it. An author thread that opens a PR from a checkout whose branch differs from the head ref (a thread on `prod`) binds to
 * no row until it links the PR, and the dirty-worktree probe matches `t.branch === pr.headRef`, so for those first minutes neither guard sees it. A PR 44 s old got a second author thread beside the first.
 * The value is not measured yet. docketship#67: the hub journal now holds a `t3.pr-link` event per first PR link (`packages/hub/src/journal-writers.ts`) with the PR-open time and the gap; the owner sets this from at least 20 of them.
 */
export const FIX_NEW_PR_WAIT_MS = 10 * 60_000
/** docketship#2: the note of a red PR row held back because the PR opened less than FIX_NEW_PR_WAIT_MS ago. The head sha stays unspent, so the next tick after the wait picks the row. */
const NEW_PR_NOTE = fixNote('this PR opened minutes ago; its author thread may not have linked it yet', { kind: 'new-pr-wait' })

/** The red reasons a Fix launches on. docketship#888: a conflict launches a Fix too, one per head sha like a red check; the Fix thread rebases onto the base branch. */
const FIXABLE_REDS: ReadonlySet<string> = new Set(['checks', 'stale-status', 'conflict', 'queue-ejected', 'batch-failed'])
const fixLaunchesOn = (facts: Row['state']['facts']): boolean => facts.kind === 'red' && facts.why.some((why) => FIXABLE_REDS.has(why))

interface FixScan {
  picks: Array<FixPick & { storiesSince: number }>
  exhausted: FixExhaustion[]
  /** docketship#1608: the first condition each red PR row failed, keyed by PR row. */
  skipped: Map<SubjectKey, string>
  deferred: FixDeferral[]
}

/**
 * docketship#1606: true when another open PR on the same base shares a changed file with `pr` and its row reads `auto` (an auto-merge pending). A truncated file list proves no overlap.
 * docketship#2907: `autoPrsOn` answers the open PRs of a repo and base whose row reads `auto`, from an index built once per scan, in place of a walk over every open PR for each conflicting row.
 */
function overlapsPendingMerge(pr: PrSnapshot, autoPrsOn: (repo: string, baseRef: string) => readonly PrSnapshot[]): boolean {
  if (pr.filesTruncated) return false
  const files = new Set(pr.files)
  return autoPrsOn(pr.repo, pr.baseRef).some((other) => other.key !== pr.key && !other.filesTruncated && other.files.some((file) => files.has(file)))
}

/** docketship#1606: whether a conflict Fix for this head sha still waits for the sibling's merge. The first deferral has no record yet and waits; a record older than {@link FIX_DEFER_MS} ends the wait. */
function deferStart(automation: readonly AutomationRecord[], key: SubjectKey, headSha: string): number | null {
  const record = automation.find((r) => r.rule === 'fix-deferred' && r.threadId === key && r.key === headSha)
  return record === undefined ? null : Date.parse(record.at)
}

/** The no-push retry's read of a red PR row whose Fix already ran on its head sha: what to try, or null for nothing. */
type FixRetryOf = (key: SubjectKey, pr: PrSnapshot, why: Array<'checks' | 'stale-status' | 'conflict' | 'changes-requested' | 'queue-ejected' | 'batch-failed'>) => FixRetryKind | null

const promotionNote = (): string => 'promotion PR: ' + ownerName() + ' merges it'

/**
 * docketship#3811, #4563: the PRs the Fix scan may launch on: a head that reads red under its repo's check tiers (a failing batch context does not count) or conflicts with its base.
 * The hub reads these PRs' worktrees before the scan.
 */
export function redOrConflictingPrs(prs: readonly PrSnapshot[], policyOf: (repo: string) => Pick<RepoPolicy, 'checks'> | undefined): PrSnapshot[] {
  return prs.filter((pr) => withReadyChecks(pr, policyOf(pr.repo.toLowerCase())?.checks).checks === 'failure' || pr.mergeable === 'CONFLICTING') // tiered: withReadyChecks per repo
}

function scanFixes(input: FixInput, retryOf?: FixRetryOf): FixScan {
  // docketship#2907: each lookup below is built when the first red PR row needs it, so a world with no red PR row builds none of them.
  let issueIndex: Map<SubjectKey, IssueFacts> | undefined
  const issueOf = (key: SubjectKey): IssueFacts | undefined => (issueIndex ??= new Map(input.issues.map((issue) => [issue.key, issue]))).get(key)
  let scannedIndex: Map<SubjectKey, Row> | undefined
  const rowOf = { get: (key: SubjectKey): Row | undefined => input.rowOf?.(key) ?? (scannedIndex ??= new Map(input.rows.map((row) => [row.key, row]))).get(key) }
  let prIndex: Map<SubjectKey, PrSnapshot> | undefined
  // docketship#4563: the scan reads each head through its repo's check tiers: a failing batch context neither blocks a rerun of a cancelled ready run nor counts as a failure a Fix must repair.
  const prOf = (key: SubjectKey): PrSnapshot | undefined => (prIndex ??= new Map(input.prs.map((pr) => [pr.key, withReadyChecks(pr, input.policyOf(pr.repo.toLowerCase())?.checks)]))).get(key)
  let autoPrIndex: Map<string, PrSnapshot[]> | undefined
  const autoPrsOn = (repo: string, baseRef: string): readonly PrSnapshot[] => {
    if (autoPrIndex === undefined) {
      autoPrIndex = new Map()
      for (const other of input.prs) {
        const otherFacts = rowOf.get(other.key)?.state.facts
        // docketship#4823: a PR held for its verify command is not about to merge, so a conflict Fix does not wait for it.
        if (otherFacts?.kind !== 'auto' || otherFacts.verifyUnpassed === true) continue
        const bucket = `${other.repo.toLowerCase()}\n${other.baseRef}`
        const list = autoPrIndex.get(bucket)
        if (list === undefined) autoPrIndex.set(bucket, [other])
        else list.push(other)
      }
    }
    return autoPrIndex.get(`${repo.toLowerCase()}\n${baseRef}`) ?? []
  }
  const nowMs = (input.now ?? new Date(ports().clock.now())).getTime()
  // The repos keep the order their first row has; only a PR row is scanned.
  const byRepo = new Map<string, Row[]>()
  for (const row of input.rows) {
    const repoKey = row.repo.toLowerCase()
    let list = byRepo.get(repoKey)
    if (list === undefined) byRepo.set(repoKey, (list = []))
    if (row.kind === 'pr') list.push(row)
  }
  const runningNow = (): number => input.running?.total ?? runningThreadCount(input.rows)
  let bridgeSlots = Number.isFinite(input.maxThreads) ? Math.min(input.maxThreads - runningNow(), input.slotBudget ?? Number.POSITIVE_INFINITY) : (input.slotBudget ?? Number.POSITIVE_INFINITY)
  // docketship#3052: a row's records are read when the row reaches a Fix decision, so a green or busy PR row reads none.
  let byRow: Map<SubjectKey, AutomationRecord[]> | undefined
  const fixRecordsOf = input.fixRecordsOf ?? ((key: SubjectKey): readonly AutomationRecord[] => (byRow ??= fixRecordsByKey(input.automation)).get(key) ?? NO_RECORDS)
  const picks: Array<FixPick & { storiesSince: number }> = []
  const exhausted: FixExhaustion[] = []
  const skipped = new Map<SubjectKey, string>()
  const deferred: FixDeferral[] = []
  /** Takes a slot for each of `wanted`, in order; a row with none left names the cap that held it. */
  const allot = (wanted: Array<FixPick & { storiesSince: number }>): void => {
    const chosen = bridgeSlots <= 0 ? [] : wanted.slice(0, bridgeSlots)
    picks.push(...chosen)
    for (const pick of chosen) skipped.set(pick.key, PICKED_NOTE)
    bridgeSlots -= chosen.length
    // docketship#1608: an eligible row that got no slot names the cap that held it back: the hourly budget first, then the bridge's thread cap.
    if (wanted.length > chosen.length) {
      const wait =
        input.slotHold !== undefined
          ? input.slotHold
          : (input.slotBudget ?? Number.POSITIVE_INFINITY) - picks.length <= 0
            ? 'autostart hourly budget spent'
            : `bridge full ${runningNow() + picks.length} of ${input.maxThreads}`
      const note = fixNote(wait, { kind: 'bridge-wait', wait })
      for (const row of wanted.slice(chosen.length)) skipped.set(row.key, note)
    }
  }
  // docketship#4679: the extra Fixes of exhausted PRs, of every repo. They take the slots the other Fixes leave, so a backlog of them starves no PR with a Fix left.
  const extras: Array<FixPick & { storiesSince: number }> = []
  for (const [repo, rows] of byRepo) {
    const autostart = input.policyOf(repo)?.autostart ?? null
    const eligible: Array<FixPick & { storiesSince: number }> = []
    for (const row of rows) {
      if (input.queued(row.key)) continue
      const headSha = prOf(row.key)?.headSha ?? null
      // docketship#1967: a not-listed Fix launch gets one relaunch per head sha, so its spent sha is not a skip; the second not-listed on it falls through to the skip below.
      // docketship#4781, #4807: an escalated Fix whose launch ran no thread (T3 never listed it, or it failed on a config fault) has a relaunch of its own, since an earlier ending can have spent the head's other one.
      const lostAt = headSha === null ? null : notListedFixAt(row)
      const notListed = lostAt !== null && nowMs - lostAt >= CONFIG_FAULT_PAUSE_MS
      const lostEscalated = headSha !== null && (lostAt !== null || configFaultedFix(row, nowMs)) && escalatedIsNewest(fixRecordsOf(row.key), row.key, headSha)
      const relaunchSpent = headSha !== null && lostAt !== null && (lostEscalated ? escalatedRelaunched : fixRelaunched)(fixRecordsOf(row.key), row.key, headSha)
      // A config fault reaches `lostEscalated` only once its pause is over; a `not-listed` launch has its own pause to wait out.
      const escalatedRelaunch = lostEscalated && (lostAt === null || notListed) && !escalatedRelaunched(fixRecordsOf(row.key), row.key, headSha)
      const lostRelaunch = escalatedRelaunch || (notListed && !lostEscalated && !relaunchSpent)
      const unsettled = unsettledMissing(row) || staleMergeAsk(row.state) || staleDoneClaim(row.state) || interruptedFix(row, input.automation) || configFaultedFix(row, nowMs) || lostRelaunch || worktreeGone(row)
      if (!unsettled && (row.state.kind !== 'idle' || row.state.t3 !== 'ok')) {
        // docketship#4808: no Fix launches again on this head sha, and the note says so at once; without it `fix-clear` counts the row as one a Fix thread can clear.
        if (relaunchSpent && fixLaunchesOn(row.state.facts)) skipped.set(row.key, RELAUNCH_LOST_NOTE)
        // docketship#4984: the same note for a Review launch whose one relaunch also read not-listed, so `fix-clear` does not count the row as one a Fix thread can clear.
        else if (reviewRelaunchLost(row, fixRecordsOf, headSha) && fixLaunchesOn(row.state.facts)) skipped.set(row.key, REVIEW_RELAUNCH_LOST_NOTE)
        // docketship#5439: a thread that ended `errored` on a provider quota message leaves the row with no Fix, and the note names that quota so `fix-clear` does not count the row as one a Fix thread can clear.
        else if (fixLaunchesOn(row.state.facts)) {
          const quota = providerQuotaEndOf(row)
          // docketship#5521: the same for a thread that ended `errored` on a Claude authentication error: no Fix launches until the owner signs in, and the note says so.
          if (quota !== null) skipped.set(row.key, quotaEndNote(quota.provider, quota.resetAt))
          else if (claudeAuthEndOf(row)) skipped.set(row.key, AUTH_END_NOTE)
        }
        continue
      }
      const facts = row.state.facts
      if (facts.kind !== 'red' || !fixLaunchesOn(facts)) continue
      // docketship#3983: a queue ejection is a Fix on its own, never a conflict-only one.
      const skipChecks = input.fixSkipChecksOf?.(repo) ?? DEFAULT_FIX_SKIP_CHECKS
      const conflictOnly = isConflictOnly(facts.why, prOf(row.key), skipChecks)
      // docketship#1892: a repo with no `autostart` (unlisted, or listed with none) gets no Fix, and the row says so.
      if (autostart === null) {
        skipped.set(row.key, AUTOSTART_OFF_NOTE)
        continue
      }
      // docketship#1605: a PR stacked on another open PR's branch gets its Fix once that base PR has merged, since a fix now would target a base that is about to change.
      if (facts.stackedOn !== undefined) {
        skipped.set(row.key, STACKED_NOTE)
        continue
      }
      if (input.staleRed?.(row.key) === true) {
        skipped.set(row.key, STALE_RED_NOTE)
        continue
      }
      const pr = prOf(row.key)
      if (pr === undefined || pr.headSha === null) {
        skipped.set(row.key, NO_HEAD_NOTE)
        continue
      }
      // A promotion PR into main always needs the owner; no Fix thread runs on it.
      if (isPromotionPr(pr)) {
        skipped.set(row.key, promotionNote())
        continue
      }
      // docketship#4330: a head whose only failing runs were cancelled gets the hub's one rerun of them before any Fix counts; a Fix thread has no code to push for a cancelled run. Once the head has its
      // `fix-rerun` record (a started rerun or a failed one), the head reads as any other red head.
      const cancelledOnly = cancelledOnlyOf(pr.failingChecks, facts.why)
      if (cancelledOnly !== null && !fixRecordsOf(row.key).some((r) => r.rule === 'fix-rerun' && r.threadId === row.key && r.key === pr.headSha)) {
        if (retryOf === undefined) skipped.set(row.key, cancelledRerunNote(cancelledOnly))
        else eligible.push({ key: row.key, headSha: pr.headSha, unsettled, conflictOnly: false, relaunch: false, retry: { kind: 'rerun' }, storiesSince: Number.MAX_VALUE })
        continue
      }
      // reqts/fix-skips-process-checks.md: a head whose failing checks all wait on a person (a label, a comment) gets no Fix, retry or escalated Fix; none of them can clear those checks.
      const processWait = processWaitOf(pr, facts.why, skipChecks)
      if (processWait !== null) {
        skipped.set(row.key, processWaitNote(processWait))
        continue
      }
      // docketship#4328: a head whose only red check is a done-when with unrunnable items and no failed one gets no Fix, since a Fix thread cannot rewrite the story's Done-when; the row names the story.
      if (doneWhenUnrunnableOnlyHead(pr, facts.why)) {
        const story = pr.closes[0]
        skipped.set(row.key, doneWhenRewriteNote(story === undefined ? `PR #${pr.number}` : `story ${refIn(repo, story)}`))
        continue
      }
      // A Fix lost to infrastructure on a row with no live thread gets the same one relaunch per head sha. The row lists its Fix action, so only the not-listed launch skips the action check.
      const mine = fixRecordsOf(row.key)
      const stories = pr.closes.map((key) => ({ key, row: rowOf.get(key), issue: issueOf(key) }))
      const relaunch = lostRelaunch || relaunchable(row, pr, facts, stories.flatMap(({ issue }) => issue ?? []), input, mine, nowMs, conflictOnly)
      // A row busy on a thread whose worktree is gone is scanned for the relaunch only: with none due, it keeps the skip it has always had.
      if (worktreeGone(row) && !relaunch) continue
      const spent = !relaunch && fixSpent(mine, row.key, pr.headSha, input.launches)
      // docketship#4915: a head red on `hygiene` alone gets one Fix. Once it ran, no retry, escalated Fix, rerun or base-move Fix follows; the row reaches needs-you and its note names the recovery.
      if (spent && hygieneOnlyHead(pr, facts.why)) {
        if (retryOf === undefined) skipped.set(row.key, HYGIENE_FIX_NOTE)
        continue
      }
      // The hub's no-push retry reads only the rows whose Fix already ran; every hold and cap below still applies to them.
      // docketship#4551: a notes-only scan (no `retryOf`) reads the same retry from `input.retryDue`, to name the launch limit that holds it.
      const retryRead = spent ? (retryOf ?? input.retryDue)?.(row.key, pr, facts.why) ?? null : null
      // docketship#3835: a PR a merge hold keeps for its owner gets no escalated Fix (a head the owner marked reviewed skips the hold, as `mergeVerdictOf` reads it).
      const escalationHolds = ((): string[] => {
        const mergeHold = input.mergeHoldOf?.(repo)
        if ((retryRead?.kind !== 'escalate' && !escalatedRelaunch) || mergeHold === undefined || (pr.reviewedSha !== null && pr.reviewedSha === pr.headSha)) return []
        return mergeHoldListHolds(pr, mergeHold, stories.flatMap(({ issue }) => issue ?? []))
      })()
      // docketship#4832: a held row names the hold, so `fix-clear` does not count it as one a Fix thread can clear. A launch limit is read before it, since a lifted hold alone would not start that Fix.
      const heldNote = escalationHolds.length === 0 ? null : mergeHeldNote(escalationHolds)
      const retry = heldNote === null ? retryRead : null
      if (escalatedRelaunch && escalationHolds.length > 0) input.onHeldRelaunch?.(row.key, escalationHolds.join(', '))
      const baseTip = baseShaOf(pr, input.envs ?? [])
      // docketship#4679: only the Fix scan reads an exhausted spent head, and only with a base tip to wait on; the no-push retry keeps its own picks.
      const spentExhausted = retryOf === undefined && spent && baseTip !== null && spentHeadExhausted(mine, row.key, pr.headSha, conflictOnly, input)
      if (retryOf !== undefined ? retry === null : spent && !spentExhausted) {
        // docketship#4551: a spent head whose retry is due and that a launch limit holds reads the limit; the Fix ending note says only that the Fix settled.
        if (retryOf === undefined) skipped.set(row.key, (retryRead === null ? null : launchLimitNote(mine, row.key, pr.headSha, conflictOnly, input.launches, retryRead.kind)) ?? heldNote ?? input.fixEnding?.(row.key, pr.headSha) ?? SPENT_NOTE)
        continue
      }
      // docketship#1910: a PR that closes no story gets a Fix (its brief parks on the PR), unless the PR carries a blocking label a parked Fix left there.
      const prLabel = BLOCKING_LABELS.find((label) => pr.labels.includes(label))
      const hold = stories.length === 0 ? (prLabel === undefined ? null : fixNote(`PR #${pr.number} ${prLabel}`, { kind: 'pr-label', pr: `#${pr.number}`, label: prLabel })) : storyHold(repo, stories)
      if (hold !== null) {
        skipped.set(row.key, hold)
        continue
      }
      // docketship#4869: a used-up head below both launch limits holds no limit note; its Fix ending note (the attempts) stands in, so the same wait, extra Fix and note apply.
      const limitNote = launchLimitNote(mine, row.key, pr.headSha, conflictOnly, input.launches, spentExhausted ? undefined : retry?.kind) ?? (spentExhausted ? input.fixEnding?.(row.key, pr.headSha) ?? SPENT_NOTE : null)
      if (escalatedRelaunch && heldNote !== null) {
        skipped.set(row.key, limitNote ?? heldNote)
        continue
      }
      let exhaustedBase: string | undefined
      if (limitNote !== null) {
        const step = exhaustedStepOf(mine, row.key, pr.headSha, baseTip)
        // A held, conflicting row on its merge ask gets the rebase message (`heldRebaseDue`), and no Fix may run beside it on the branch.
        const rebaseMessaged = facts.why.includes('conflict') && staleMergeAsk(row.state)
        if (retryOf === undefined && step.kind === 'due' && !rebaseMessaged) exhaustedBase = step.tip
        else {
          // No later tip gets a held row on its merge ask a Fix, so its note promises none.
          const past = rebaseMessaged ? null : step.kind === 'due' ? step.tip : step.past
          skipped.set(row.key, past === null ? limitNote : withRetryClause(limitNote, pr.baseRef, past))
          if (step.kind === 'wait' && step.record !== null) exhausted.push(step.record)
          continue
        }
      }
      if (input.worktreeHeld?.(pr) === true) {
        skipped.set(row.key, WORKTREE_HELD_NOTE)
        continue
      }
      // docketship#2: a brand-new PR waits for its author thread to link it, which makes a live thread visible to the guards above.
      if (nowMs - Date.parse(pr.createdAt) < FIX_NEW_PR_WAIT_MS) {
        skipped.set(row.key, NEW_PR_NOTE)
        continue
      }
      // docketship#1606: a Fix that rebases onto the develop tip it sees is overtaken when a sibling sharing those files merges mid-run; wait for that merge, for at most FIX_DEFER_MS.
      if (facts.why.includes('conflict') && overlapsPendingMerge(pr, autoPrsOn)) {
        const since = deferStart(mine, row.key, pr.headSha)
        if (since === null) {
          deferred.push({ key: row.key, headSha: pr.headSha })
          skipped.set(row.key, DEFER_NOTE)
          continue
        }
        if (nowMs - since < FIX_DEFER_MS) {
          skipped.set(row.key, DEFER_NOTE)
          continue
        }
      }
      // A PR that closes no story sorts after every story PR. MAX_VALUE, not Infinity, keeps the sort's subtraction from reading NaN for two such PRs.
      const oldest = stories.length === 0 ? Number.MAX_VALUE : Math.min(...stories.map(({ issue }) => Date.parse(issue?.createdAt ?? '')))
      const how = exhaustedBase !== undefined ? { relaunch: false, exhaustedBase } : { relaunch, ...(escalatedRelaunch ? { escalated: true as const } : {}), ...(retry === null ? {} : { retry }) }
      eligible.push({ key: row.key, headSha: pr.headSha, unsettled, conflictOnly, ...how, storiesSince: oldest })
    }
    // docketship#1603: a Fix finishes work that exists, so the repo's `autostart.max` (1 for a listed repo with no `autostart` of its own) does not bound it.
    eligible.sort((a, b) => a.storiesSince - b.storiesSince)
    // A rerun of failed CI jobs starts no thread, so it takes no slot.
    const reruns = eligible.filter((pick) => pick.retry?.kind === 'rerun')
    picks.push(...reruns)
    for (const pick of reruns) skipped.set(pick.key, PICKED_NOTE)
    extras.push(...eligible.filter((pick) => pick.exhaustedBase !== undefined))
    allot(eligible.filter((pick) => pick.retry?.kind !== 'rerun' && pick.exhaustedBase === undefined))
  }
  allot(extras.sort((a, b) => a.storiesSince - b.storiesSince))
  return { picks, exhausted, skipped, deferred }
}

/**
 * docketship#823: the red PR rows the bridge presses Fix on this tick. A pick is a PR row in a repo with `autostart` that has no thread (idle: its
 * story's thread ended and settled), or whose story thread ended `missing` and is unsettled (#862), fails its checks, holds a commit status pending past the limit (#1459), or conflicts with its base (#888). Every story it closes still reads `in-review`, or `ready` after an undelivered wake (#4325) (a story under a
 * policy hold, `on-hold`, a data finding or an open question reads otherwise) and carries none of {@link BLOCKING_LABELS}; a PR that closes no story carries none of them itself (#1910). One launch per head sha, and at most
 * {@link FIX_THREAD_CAP} per PR. Each pick takes one slot of `maxThreads` and of `slotBudget`; the repo's `autostart.max` does not bound a Fix (docketship#1603), though the repo still needs an `autostart` entry.
 *
 * docketship#2907: what one scan of `input` decides, read from one call so the scan runs once over one input: the picks, the exhaustions (red PR rows with no Fix left that have no `fix-exhausted` record
 * yet, docketship#888), the deferrals (conflict Fixes that wait for a sibling's merge and have no `fix-deferred` record yet, docketship#1606) and the notes of {@link fixSkipNotes}.
 */
export function fixDecisionsOf(input: FixInput): { picks: FixPick[]; exhausted: FixExhaustion[]; deferred: FixDeferral[]; skipped: ReadonlyMap<SubjectKey, string> } {
  const scan = scanFixes(input)
  const extraLast = (pick: FixPick): number => (pick.exhaustedBase === undefined ? 0 : 1)
  const picks = scan.picks.sort((a, b) => extraLast(a) - extraLast(b) || a.storiesSince - b.storiesSince).map(({ storiesSince: _storiesSince, ...pick }) => pick)
  return { picks, exhausted: scan.exhausted, deferred: scan.deferred, skipped: scan.skipped }
}

/**
 * The hub's no-push retry (`fix-retry.ts`): the red PR rows whose Fix already ran on the head sha and that `retryOf` names an attempt for. Each pick carries `retry`. The picks are the ones
 * {@link fixDecisionsOf} would make if the head's spent Fix did not skip it, so every hold (a story waiting on the owner, a stacked PR, a blocking label), {@link FIX_THREAD_CAP} and the thread and hourly slots apply as for a Fix;
 * a rerun starts no thread and takes no slot.
 */
export function pickFixRetries(input: FixInput, retryOf: FixRetryOf): Array<FixPick & { retry: FixRetryKind }> {
  return scanFixes(input, retryOf)
    .picks.sort((a, b) => a.storiesSince - b.storiesSince)
    .flatMap(({ storiesSince: _storiesSince, retry, ...pick }) => (retry === undefined ? [] : [{ ...pick, retry }]))
}

/**
 * docketship#1608: why each red PR row that {@link fixDecisionsOf} skipped got no Fix, as the page's notes cell words it. A row carries the first condition it
 * failed: autostart off for the repo (docketship#1892), stacked on an open PR, the head sha already launched, the closing story a person must clear (`story #352 needs-decision`, `story #739 held`; #1910) or the PR's own label, {@link FIX_THREAD_CAP} Fix launches spent, the hourly budget spent, or `bridge full N of M`.
 * A row `fixDecisionsOf` picks reads `Fix launches on the next tick` (docketship#1892). A green row and a row with a thread have no entry.
 */
export function fixSkipNotes(input: FixInput): ReadonlyMap<SubjectKey, string> {
  return scanFixes(input).skipped
}

/** docketship#1606: a PR row whose conflict Fix waits for an overlapping sibling's auto-merge; the tick writes the `fix-deferred` record that starts the {@link FIX_DEFER_MS} clock. */
export interface FixDeferral {
  key: SubjectKey
  headSha: string
}

/** docketship#1083: a green PR head sha the bridge has not yet run `done-check` on. */
export interface DoneCheckPick {
  key: SubjectKey
  repo: string
  number: number
  headSha: string
  /** docketship#3877, docketship#4701: set for a rerun at a head sha that done-check already ran on: the time of the body edit that earns it. */
  rerunAfter?: string
  /** docketship#4702: set for a run after one that left no result at this head sha: the run's number, 2 or 3. */
  attempt?: number
  /** docketship#4702: set with `attempt` when an earlier run at this head sha reported back, so the status there is that run's and is no reason to skip. */
  statusIsEarlier?: true
  /** docketship#4768: the `doneCheckDigest` of each issue the PR closes in its own repo, by subject key; the run's records keep it. Absent when the PR closes no issue the pick reads. */
  doneWhen?: Record<SubjectKey, string>
  /** docketship#4331: set for a rerun at a head sha whose refusal another hub build wrote: the running build, whose trust rule judges the body again. */
  rerunBuild?: string
}

/**
 * docketship#3877, docketship#3992: the time of a trusted body edit that earns `pr` a rerun at its head sha, or null. The rollup must wait on `docketship/done-when` alone (the status a refusal
 * leaves pending), and the sha's newest `done-check` record must be the refusal's: an `untrusted body` record (#3877), or the null start record a refusal left before #3877 wrote that value,
 * in which case the edit must also be newer than the pending status (#3992). The body's newest edit must be newer than that record, so a rerun's own start record ends the wait.
 * The editor must be the PR's author, the repo's owner, a `trusted_authors` login, or a user `isCollaborator` confirms (an edit carries the editor's login and bot flag, not an association).
 * A bot or a deleted account does not earn it, except the docketship App (docketship#4244), whose write to a body the owner just fixed earns it. The run reads the trust rule again.
 */
function untrustedBodyRerun(
  pr: PrSnapshot,
  sha: string,
  /** The done-check records of this PR row at `sha`. */
  records: readonly AutomationRecord[],
  policy: Pick<RepoPolicy, 'trustedAuthors' | 'risk'>,
  isCollaborator: (repo: string, login: string) => boolean,
): string | null {
  const edit = pr.bodyEdit
  if (edit === undefined || edit.editor === null) return null
  const app = isDocketshipAppLogin(edit.editor.login, edit.editor.isBot)
  if (edit.editor.isBot && !app) return null
  if (!pendingOnDoneWhen(pr) || pr.pendingStatus === undefined) return null
  const newest = newestDoneCheck(pr, sha, records)
  if (newest === undefined || !(Date.parse(edit.at) > Date.parse(newest.at))) return null
  if (newest.value === null ? !(Date.parse(edit.at) > Date.parse(pr.pendingStatus.since)) : untrustedBodyBuild(newest.value) === undefined) return null
  // docketship#4244: done-check passes over an App edit and judges the newest edit by anyone else (#4240), so the App's write earns the rerun without a collaborator lookup.
  if (app) return edit.at
  const login = edit.editor.login
  const author = pr.author?.toLowerCase()
  return author === login.toLowerCase() || isTrustedLogin(login, null, pr.repo, trustedAuthorsOf(policy)) || isCollaborator(pr.repo, login) ? edit.at : null
}

/** docketship#4790: true when the whole rollup waits on `docketship/done-when`, the status a refusal leaves pending. */
const pendingOnDoneWhen = (pr: PrSnapshot): boolean => pr.checks === 'pending' && pr.pendingStatus?.name === DONE_WHEN_CONTEXT // whole rollup on purpose: the done-when status's own pending state

/** docketship#4739, docketship#4815: true when the rollup fails on done-check's own statuses alone ({@link DONE_CHECK_CONTEXTS}). */
const redOnDoneCheckAlone = (pr: PrSnapshot): boolean => pr.checks === 'failure' && pr.failingChecks !== undefined && pr.failingChecks.length > 0 && pr.failingChecks.every((c) => DONE_CHECK_CONTEXTS.has(c.name))

/**
 * docketship#4739: the time of a body edit that earns `pr` a rerun at a head whose `docketship/done-when` or `docketship/journeys` is red. A thread's App token cannot post a status, so the thread edits the PR body and
 * the bridge reruns. The rollup must fail on done-check's own statuses alone, the sha must have a `done-check` record, and the body's newest edit must be newer than the newest record, so the
 * rerun's own start record ends the wait. The editor must be the docketship App or a login {@link untrustedBodyRerun} accepts; the run applies the trust rule to the body again.
 */
function redBodyRerun(
  pr: PrSnapshot,
  sha: string,
  records: readonly AutomationRecord[],
  policy: Pick<RepoPolicy, 'trustedAuthors' | 'risk'>,
  isCollaborator: (repo: string, login: string) => boolean,
): string | null {
  const edit = pr.bodyEdit
  if (edit === undefined || edit.editor === null) return null
  if (!redOnDoneCheckAlone(pr)) return null
  const newest = newestDoneCheck(pr, sha, records)
  if (newest === undefined || !(Date.parse(edit.at) > Date.parse(newest.at))) return null
  const { login } = edit.editor
  if (isDocketshipAppLogin(login, edit.editor.isBot)) return edit.at
  if (edit.editor.isBot) return null
  return pr.author?.toLowerCase() === login.toLowerCase() || isTrustedLogin(login, null, pr.repo, trustedAuthorsOf(policy)) || isCollaborator(pr.repo, login) ? edit.at : null
}

/**
 * docketship#4768: the time of `issue`'s newest body edit when it is newer than `after` and its editor may earn a rerun, or null. The editor must be the docketship App, the repo's owner, a
 * `trusted_authors` login, the issue's author when GitHub reads them as an owner, member or collaborator, or a user `isCollaborator` confirms. The PR's author is not trusted for being that.
 */
function trustedIssueEdit(
  issue: IssueFacts,
  after: string,
  repo: string,
  policy: Pick<RepoPolicy, 'trustedAuthors' | 'risk'>,
  isCollaborator: (repo: string, login: string) => boolean,
): string | null {
  const edit = issue.bodyEdit
  if (edit === undefined || edit.editor === null || !(Date.parse(edit.at) > Date.parse(after))) return null
  const { login, isBot } = edit.editor
  if (isDocketshipAppLogin(login, isBot)) return edit.at
  if (isBot) return null
  const association = issue.author?.login?.toLowerCase() === login.toLowerCase() ? issue.author.association : null
  return isTrustedLogin(login, association, repo, trustedAuthorsOf(policy)) || isCollaborator(repo, login) ? edit.at : null
}

const latestOf = (times: ReadonlyArray<string | null>): string | null => times.filter((at) => at !== null).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null

/**
 * docketship#4790: the time of a trusted edit of a closing issue that earns a head refused as untrusted a rerun, or null. A refusal usually names the closing issue (`refuseUntrusted`,
 * `src/done-check/done-check.ts`), so the edit that clears it lands there. The rollup must wait on `docketship/done-when` alone, the sha's newest `done-check` record must read `untrusted body`, and
 * {@link trustedIssueEdit} must accept an edit newer than it, so the rerun's own start record ends the wait. The Done-when need not change: a trusted rewrite of the same lines can clear a refusal.
 */
function untrustedIssueRerun(
  pr: PrSnapshot,
  sha: string,
  records: readonly AutomationRecord[],
  closing: () => readonly IssueFacts[],
  policy: Pick<RepoPolicy, 'trustedAuthors' | 'risk'>,
  isCollaborator: (repo: string, login: string) => boolean,
): string | null {
  if (!pendingOnDoneWhen(pr)) return null
  const newest = newestDoneCheck(pr, sha, records)
  if (newest === undefined || untrustedBodyBuild(newest.value) === undefined) return null
  return latestOf(closing().map((issue) => trustedIssueEdit(issue, newest.at, pr.repo, policy, isCollaborator)))
}

/**
 * docketship#4768: the time of a closing issue's body edit that changed its Done-when and earns the red head a rerun, or null. A Fix that only rewrites the story's `cmd:` lines pushes nothing and
 * leaves the PR body alone. The rollup must fail on done-check's own statuses alone, and the sha's newest `done-check` record must hold the digest the run judged for that issue. The issue's digest
 * must differ from it, and {@link trustedIssueEdit} must accept an edit newer than the record, so the rerun's own start record ends the wait. An edit that leaves the `cmd:` and `journey:` items
 * alone earns nothing. The run applies the trust rule to the body again.
 */
function issueDoneWhenRerun(
  pr: PrSnapshot,
  sha: string,
  records: readonly AutomationRecord[],
  closing: () => readonly IssueFacts[],
  policy: Pick<RepoPolicy, 'trustedAuthors' | 'risk'>,
  isCollaborator: (repo: string, login: string) => boolean,
): string | null {
  if (!redOnDoneCheckAlone(pr)) return null
  const newest = newestDoneCheck(pr, sha, records)
  const judged = newest?.doneWhen
  if (newest === undefined || judged === undefined) return null
  return latestOf(closing().map((issue) => {
    const held = judged[issue.key]
    if (held === undefined || issue.doneCheckDigest === undefined || issue.doneCheckDigest === held) return null
    return trustedIssueEdit(issue, newest.at, pr.repo, policy, isCollaborator)
  }))
}

/**
 * docketship#4331: the running build, when a head's pending `docketship/done-when` status is a refusal that another build wrote. The refusal judged the body under that build's trust rule,
 * and no edit follows when the rule changes, so the running build judges the body once. The sha's newest `done-check` record must be the refusal's, stamped with another build or with none
 * (a refusal from before the stamp). The rerun's own start record, and the refusal it writes under the running build, end the wait. Without a running build the head waits for an edit.
 */
function untrustedBuildRerun(pr: PrSnapshot, sha: string, records: readonly AutomationRecord[], buildId: string | undefined): string | null {
  if (buildId === undefined || buildId === '' || !pendingOnDoneWhen(pr)) return null
  const newest = newestDoneCheck(pr, sha, records)
  const judged = newest === undefined ? undefined : untrustedBodyBuild(newest.value)
  return judged === undefined || judged === buildId ? null : buildId
}

/** docketship#3992: the key of a confirmed collaborator in the set {@link pickDoneChecks} reads: the repo and the login, lowercase, joined by a slash. */
export const collaboratorKey = (repo: string, login: string): string => `${repo}/${login}`.toLowerCase()

interface DoneCheckPickInput {
  prs: readonly PrSnapshot[]
  /** docketship#4768: the issues the PRs close, for the Done-when each run judges and the edit that changes it. */
  issues: readonly IssueFacts[]
  automation: readonly AutomationRecord[]
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart' | 'trustedAuthors' | 'risk' | 'checks'> | undefined
  /** docketship#4702: the time that tells a lost run from a live one. */
  now: Date
  /** docketship#3992: the editors (as {@link collaboratorKey}) the hub confirmed as collaborators of their repo. Absent: no editor counts as a collaborator. */
  collaborators?: ReadonlySet<string>
  /** docketship#4331: the build the hub runs. Absent: a refusal waits for a body edit, as before. */
  buildId?: string
}

/**
 * docketship#1083: the open, non-draft PRs whose checks are all green on a head sha with no `done-check` record, in a repo with `autostart`. The tick reads each pick's commit
 * statuses and skips a sha that already carries `docketship/done-when`. A push earns the new sha its own run.
 * docketship#4702: a sha whose run left no result past the run limit is picked again, up to three runs ({@link doneCheckRunDue}), because the lane merges no head until its run finishes.
 * These body edits earn a head sha a rerun (`rerunAfter`), which the tick runs without the statuses skip, as that sha carries a status already:
 * docketship#3877, docketship#3992: on a head whose done-check refused the body as untrusted, a trusted login's (or a confirmed collaborator's) later edit.
 * docketship#4701: on a green head, a later edit that leaves a story branch's body with no closing keyword and no `Refs` or `Part of` line.
 * docketship#4739: on a head red on done-check's own statuses (done-when, or a flux head's journeys, #4815), a later edit of the PR body.
 * docketship#4768: on such a head, a later edit of a closing issue that changes its Done-when.
 * docketship#4790: on a head whose done-check refused a body as untrusted, a trusted login's later edit of a closing issue.
 */
export function pickDoneChecks(input: DoneCheckPickInput): DoneCheckPick[] {
  const collaborators = input.collaborators
  return doneCheckScan(input, (repo, login) => collaborators?.has(collaboratorKey(repo, login)) === true)
}

/**
 * docketship#3992: the editors whose confirmation as a collaborator would earn a rerun {@link pickDoneChecks} does not yet pick: every other condition holds and the trust rule (author, owner,
 * `trusted_authors`) does not already cover the editor. The hub asks GitHub about each (`gh api repos/<repo>/collaborators/<login>`) and passes the confirmed ones back as `collaborators`.
 */
export function doneCheckCollaboratorLookups(input: DoneCheckPickInput): Array<{ repo: string; login: string }> {
  const asked = new Map<string, { repo: string; login: string }>()
  doneCheckScan(input, (repo, login) => {
    asked.set(collaboratorKey(repo, login), { repo, login })
    return false
  })
  return [...asked.values()]
}

/** docketship#4721: the `done-check` and `done-check-finished` records by PR row and head sha, in ledger order, from one walk of the ledger. */
function doneChecksByHead(automation: readonly AutomationRecord[]): ReadonlyMap<string, readonly AutomationRecord[]> {
  const byHead = new Map<string, AutomationRecord[]>()
  for (const r of automation) {
    if (!isDoneCheckRecord(r)) continue
    const id = `${r.threadId}\0${r.key ?? ''}`
    const list = byHead.get(id)
    if (list === undefined) byHead.set(id, [r])
    else list.push(r)
  }
  return byHead
}

/**
 * docketship#4721: the ledger is indexed once per scan. Before, each green head searched the whole ledger for its done-check records (194 ms of a 15 s `hub-resource` profile, run twice per
 * derive through {@link pickDoneChecks} and {@link doneCheckCollaboratorLookups}).
 */
function doneCheckScan(input: DoneCheckPickInput, isCollaborator: (repo: string, login: string) => boolean): DoneCheckPick[] {
  let byHead: ReadonlyMap<string, readonly AutomationRecord[]> | undefined
  let byKey: ReadonlyMap<SubjectKey, IssueFacts> | undefined
  // docketship#4768: done-check reads only the closing issues in the PR's own repo.
  const closingOf = (pr: PrSnapshot): IssueFacts[] => pr.closes.flatMap((key) => {
    const issue = (byKey ??= new Map(input.issues.map((i) => [i.key, i]))).get(key)
    return issue === undefined || issue.repo.toLowerCase() !== pr.repo.toLowerCase() ? [] : [issue]
  })
  const doneWhenOf = (pr: PrSnapshot): { doneWhen?: Record<SubjectKey, string> } => {
    const held = closingOf(pr).flatMap((issue) => (issue.doneCheckDigest === undefined ? [] : [[issue.key, issue.doneCheckDigest] as const]))
    return held.length === 0 ? {} : { doneWhen: Object.fromEntries(held) }
  }
  const recordsAt = (key: SubjectKey, sha: string): readonly AutomationRecord[] => (byHead ??= doneChecksByHead(input.automation)).get(`${key}\0${sha}`) ?? []
  return input.prs.flatMap((pr) => {
    const policy = pr.isDraft || pr.headSha === null ? undefined : input.policyOf(pr.repo.toLowerCase())
    if (policy?.autostart == null || pr.headSha === null) return []
    const sha = pr.headSha
    const base = { key: pr.key, repo: pr.repo, number: pr.number, headSha: sha }
    const rerun = (rerunAfter: string | null): DoneCheckPick[] => (rerunAfter === null ? [] : [{ ...base, rerunAfter, ...doneWhenOf(pr) }])
    const records = recordsAt(pr.key, sha)
    const redRerun = (): string | null => redBodyRerun(pr, sha, records, policy, isCollaborator) ?? issueDoneWhenRerun(pr, sha, records, () => closingOf(pr), policy, isCollaborator)
    const refusedRerun = (): string | null => untrustedBodyRerun(pr, sha, records, policy, isCollaborator) ?? untrustedIssueRerun(pr, sha, records, () => closingOf(pr), policy, isCollaborator)
    // docketship#4563: the green gate reads the head's ready contexts; the untrusted-body rerun reads the done-when status's own pending state, a context of the whole rollup.
    // docketship#4739: a head red on done-check's own statuses earns a rerun from a body edit, after the untrusted-body check.
    // docketship#4331: a refusal another hub build wrote earns one rerun under the running build, after every body edit that earns one.
    const buildRerun = (): DoneCheckPick[] => {
      const rerunBuild = untrustedBuildRerun(pr, sha, records, input.buildId)
      return rerunBuild === null ? [] : [{ ...base, rerunBuild, ...doneWhenOf(pr) }]
    }
    const edited = (rerunAfter: string | null): DoneCheckPick[] => (rerunAfter === null ? buildRerun() : rerun(rerunAfter))
    if (readyChecks(pr, policy.checks) !== 'success') return edited(refusedRerun() ?? redRerun())
    const attempt = doneCheckRunDue(records, pr.key, sha, input.now)
    if (attempt === 1) return [{ ...base, ...doneWhenOf(pr) }]
    if (attempt !== null) return [{ ...base, attempt, ...(doneCheckRerunOpen(records, pr.key, sha) ? { statusIsEarlier: true as const } : {}), ...doneWhenOf(pr) }]
    // A head can carry a `done-check-finished` record and no `done-check` one (the status was there already): it has no start for an edit to be newer than.
    const ran = newestDoneCheck(pr, sha, records)
    // docketship#4739, docketship#4790: under `checks.ready`, a head can read green here while its done-when, left out of that list, is red or held on a refusal.
    return ran === undefined ? [] : edited(unlinkedBodyRerun(pr, ran) ?? refusedRerun() ?? redRerun())
  })
}

/** docketship#2349: a PR in an `ai-review` repo that needs a review thread at its head sha. */
interface AiReviewPick {
  key: SubjectKey
  repo: string
  headSha: string
}

/** docketship#2349: a PR gets at most this many review threads; a thread that never posts its findings block does not loop. */
const AI_REVIEW_THREAD_CAP = 3

/**
 * docketship#2349: the PR rows in a repo with `autostart` and `afterPr: ai-review` whose checks pass and whose head sha has no review block yet (none recorded, or one that
 * read an older head). One `ai-review` record per head sha, written before the launch, is the cap; a push earns the new sha its own review, up to {@link AI_REVIEW_THREAD_CAP} per
 * PR. A PR whose review at this head has findings open waits for the author's fix, and one whose review cleared the standard needs nothing. Each pick takes one slot of
 * `maxThreads` and of `slotBudget`.
 */
export function pickAiReviews(input: {
  rows: readonly Row[]
  prs: readonly PrSnapshot[]
  automation: readonly AutomationRecord[]
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart' | 'afterPr' | 'reviewStandard' | 'checks'> | undefined
  maxThreads: number
  slotBudget?: number | null
  queued: (key: SubjectKey) => boolean
}): AiReviewPick[] {
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  let slots = Math.min(input.maxThreads - runningThreadCount(input.rows), input.slotBudget ?? Number.POSITIVE_INFINITY)
  const picks: AiReviewPick[] = []
  for (const row of input.rows) {
    if (slots <= 0) break
    if (row.kind !== 'pr' || input.queued(row.key) || row.state.kind !== 'idle' || row.state.t3 !== 'ok' || row.state.facts.kind !== 'needs-review') continue
    const pr = prOf.get(row.key)
    const policy = input.policyOf(row.repo.toLowerCase())
    // docketship#4563: a head is green when its repo's ready contexts pass, whatever a batch context reads.
    if (pr === undefined || policy === undefined || pr.headSha === null || pr.isDraft || readyChecks(pr, policy.checks) !== 'success') continue
    if (policy.autostart === null || policy.afterPr !== 'ai-review') continue
    const outcome = reviewOf(pr.review ?? null, policy.reviewStandard, pr.headSha)
    if (outcome.kind !== 'pending' && outcome.kind !== 'stale') continue
    const launched = new Set(input.automation.filter((r) => r.rule === 'ai-review' && r.threadId === row.key && r.key !== null).map((r) => r.key))
    if (launched.has(pr.headSha) || launched.size >= AI_REVIEW_THREAD_CAP) continue
    picks.push({ key: row.key, repo: row.repo, headSha: pr.headSha })
    slots -= 1
  }
  return picks
}

/** docketship#2433: a PR in an `ai-review` repo whose review at the head sha has required findings open, picked for a Fix thread. */
interface AiFixPick {
  key: SubjectKey
  repo: string
  headSha: string
}

/** docketship#2433: a PR gets at most this many Fix threads for open ai-review findings; a thread that leaves its findings open does not loop. */
const AI_FIX_THREAD_CAP = 3

/**
 * docketship#2433: the PR rows in a repo with `autostart` and `afterPr: ai-review` whose checks pass and whose review at the head sha has a finding open at a required level. One `ai-fix`
 * record per head sha, written before the launch, is the cap: a push that leaves findings open earns the new sha its own Fix, up to {@link AI_FIX_THREAD_CAP} per PR. A finding outside the
 * required set never holds the PR, so it never earns a Fix. Each pick takes one slot of `maxThreads` and of `slotBudget`.
 */
export function pickAiFixes(input: {
  rows: readonly Row[]
  prs: readonly PrSnapshot[]
  automation: readonly AutomationRecord[]
  policyOf: (repo: string) => Pick<RepoPolicy, 'autostart' | 'afterPr' | 'reviewStandard' | 'checks'> | undefined
  maxThreads: number
  slotBudget?: number | null
  queued: (key: SubjectKey) => boolean
  /** docketship#3904: true when a live thread holds the worktree of this PR's head branch with uncommitted edits, so an `ai-fix` launch there would be refused and the refusal would spend the head sha. Absent: no worktree is held. */
  worktreeHeld?: (pr: PrSnapshot) => boolean
  /** docketship#2: the clock the {@link FIX_NEW_PR_WAIT_MS} hold reads. Absent: the ports' clock. */
  now?: Date
}): AiFixPick[] {
  const nowMs = (input.now ?? new Date(ports().clock.now())).getTime()
  const prOf = new Map(input.prs.map((pr) => [pr.key, pr]))
  let slots = Math.min(input.maxThreads - runningThreadCount(input.rows), input.slotBudget ?? Number.POSITIVE_INFINITY)
  const picks: AiFixPick[] = []
  for (const row of input.rows) {
    if (slots <= 0) break
    if (row.kind !== 'pr' || input.queued(row.key) || row.state.kind !== 'idle' || row.state.t3 !== 'ok' || row.state.facts.kind !== 'needs-review') continue
    const pr = prOf.get(row.key)
    const policy = input.policyOf(row.repo.toLowerCase())
    // docketship#4563: a head is green when its repo's ready contexts pass, whatever a batch context reads.
    if (pr === undefined || policy === undefined || pr.headSha === null || pr.isDraft || readyChecks(pr, policy.checks) !== 'success') continue
    if (policy.autostart === null || policy.afterPr !== 'ai-review') continue
    if (reviewOf(pr.review ?? null, policy.reviewStandard, pr.headSha).kind !== 'open') continue
    const launched = new Set(input.automation.filter((r) => r.rule === 'ai-fix' && r.threadId === row.key && r.key !== null).map((r) => r.key))
    if (launched.has(pr.headSha) || launched.size >= AI_FIX_THREAD_CAP) continue
    // docketship#2: the PR's author thread may not have linked it yet, so no live-thread check sees it.
    if (nowMs - Date.parse(pr.createdAt) < FIX_NEW_PR_WAIT_MS) continue
    if (input.worktreeHeld?.(pr) === true) continue
    picks.push({ key: row.key, repo: row.repo, headSha: pr.headSha })
    slots -= 1
  }
  return picks
}

export interface RetryInput extends AutostartInput {
  /** The ledger's automation records; a subject with a `retry` record has spent its one retry. */
  automation: readonly AutomationRecord[]
  threads?: readonly ThreadFacts[]
}

/** docketship#839: one retry of a stuck story run. `retry` re-runs a failed launch, `start-new` replaces an ended run, `start` starts a story marked active with no thread. */
export interface RetryPick {
  key: SubjectKey
  op: 'start' | 'start-new' | 'retry'
  /** A stalled run is still bound and running, so the bridge stops it before it starts a new one. */
  stopFirst: boolean
  /** docketship#4856: the relaunch of a cut-off run on a story with an open PR carries this paragraph in its brief. */
  brief?: string
}

/** docketship#4856: what the relaunch of a cut-off run is told about the story's open PR, which its brief would otherwise read as another thread's. */
const resumeCutOffText = (prs: ReadonlyArray<{ repo: string; number: number }>): string => {
  const named = prs.map((pr) => `PR #${pr.number} of ${pr.repo}`).join(' and ')
  return `This thread replaces a run on this story that was cut off before its ending line. ${named} is this story's own open PR, so the brief's rule about another thread's open PR does not apply to it: open no second PR. Check out its branch, finish what the story's record and the PR show as unfinished, update \`## Handoff\`, and end in one of the three ways.`
}

/**
 * docketship#1609: the story rows whose thread ended `worktree-missing` with a branch that no other path holds (the pick names the thread, the path and the branch to restore), and no `restore` record for that thread. The record is the cap: one
 * restore per thread. A row with no branch, or one whose branch is checked out elsewhere, is not a pick; Restore on the page stays disabled there too.
 */
export function pickRestores(input: { rows: readonly Row[]; automation: readonly AutomationRecord[] }): Array<{ key: SubjectKey; threadId: string; path: string; branch: string }> {
  const picks: ReturnType<typeof pickRestores> = []
  for (const row of input.rows) {
    if (row.kind !== 'story' || row.state.kind !== 'busy' || row.state.work.kind !== 'ended') continue
    const { ending, thread } = row.state.work
    if (ending.kind !== 'worktree-missing' || ending.branch === null || ending.checkedOutAt !== null) continue
    if (input.automation.some((r) => r.rule === 'restore' && r.threadId === thread.threadId)) continue
    picks.push({ key: row.key, threadId: thread.threadId, path: ending.path, branch: ending.branch })
  }
  return picks
}

/** docketship#1933: a failed launch the bridge dismisses because an open closing PR was created after it failed. `cause` is the launch's failure code. */
interface SupersededPick {
  threadId: string
  subject: SubjectKey
  cause: string
}

/**
 * docketship#1933: the undismissed failed launches of a story whose open closing PR was created after the launch failed (`PrSnapshot.createdAt`, the same anchor `work()` reads). Each is a pick;
 * the tick dismisses it through `runHeal` as `heal:superseded`, so the row's PR state replaces a failure that did not open the PR.
 * docketship#5041: only the subject's newest launch counts, as in `work()`. An older failed launch a machine's picker.db still reports is not on the row, and the store's
 * dismiss refuses it (the store holds the newer thread's record), so picking it repaired nothing and repeated every 24 h.
 */
export function pickSupersededLaunches(input: { launches: readonly LaunchRecord[]; issues: readonly IssueFacts[]; prs: readonly Pick<PrSnapshot, 'repo' | 'number' | 'headRef' | 'createdAt'>[] }): SupersededPick[] {
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const bySubject = new Map<string, LaunchRecord[]>()
  for (const launch of input.launches) {
    const group = bySubject.get(launch.subjectKey)
    if (group === undefined) bySubject.set(launch.subjectKey, [launch])
    else group.push(launch)
  }
  const picks: SupersededPick[] = []
  for (const group of bySubject.values()) {
    const launch = newestLaunch(group)
    if (launch === null || launch.errorCode === null || launch.dismissedAt !== null) continue
    const issue = issueOf.get(launch.subjectKey)
    if (issue === undefined || issue.state !== 'open') continue
    if (supersededByClosingPr(launch, { issue, prs: input.prs })) picks.push({ threadId: launch.threadId, subject: launch.subjectKey, cause: launch.errorCode })
  }
  return picks
}

/** The stuck story rows the bridge retries on this tick: each autostart-eligible story whose run errored or stalled, or that is marked active with no thread and no {@link unseenClaim} (docketship#5376), and each story whose launch failed (#1609: any repo, any labels), and each story whose thread ended `missing` (#1657: same), with no retry yet. */
export function pickRetries(input: RetryInput): RetryPick[] {
  const issueOf = new Map(input.issues.map((issue) => [issue.key, issue]))
  const picks: Array<RetryPick & { createdAt: string }> = []
  const nowMs = (input.now ?? new Date(ports().clock.now())).getTime()
  // docketship#1876: one pass over the automation records, not one per row.
  const retryBySubject = retryRecordsBySubject(input.automation)
  for (const row of input.rows) {
    if (row.kind !== 'story') continue
    const issue = issueOf.get(row.key)
    if (issue === undefined) continue
    const work = row.state.kind === 'busy' ? row.state.work : null
    let stopRequested = false
    const cutThreadId = isCutOff(row.state) && work?.kind === 'ended' ? work.thread.threadId : null
    const notBuild = cutThreadId !== null && !claimsStoryDone(input.launches?.find((l) => l.threadId === cutThreadId)?.kind, input.threads?.find((t) => t.threadId === cutThreadId) ?? { branch: null }, issue.number)
    if (work?.kind === 'ended' && work.ending.kind === 'errored' && work.ending.status === 'interrupted') {
      const thread = input.threads?.find((t) => t.threadId === work.thread.threadId)
      const runId = thread === undefined ? null : activeRun(thread)?.runId ?? null
      stopRequested = runId !== null && input.automation.some((r) => r.rule === 'stop-request' && r.threadId === work.thread.threadId && r.key === runId && r.status !== 'dropped')
    }
    // docketship#1935: the decision the row's "Retrying after" label reads.
    const decision = decideRetry(retryBySubject.get(row.key) ?? [], row.state, { issue, autostart: input.policyOf(row.repo.toLowerCase())?.autostart ?? null, nowMs, queued: input.queued(row.key), stopRequested, notBuild, unseenClaim: unseenClaim(issue, input.launches ?? [], nowMs) })
    if (!decision.act) continue
    const cutOffPrs = isCutOff(row.state) && !notBuild ? issue.closingPrs : []
    // docketship#4856: a live thread on the story's PR holds its branch, so the relaunch waits for it and spends nothing.
    if (cutOffPrs.length > 0) {
      const onPr = new Set(cutOffPrs.map((pr) => `pr:${pr.repo}#${pr.number}`.toLowerCase()))
      if (input.rows.some((other) => other.kind === 'pr' && onPr.has(other.key.toLowerCase()) && isLiveRow(other))) continue
    }
    const stuck = stuckOf(row.state)
    if (stuck === null) continue
    const op = stuck.kind === 'no-thread' ? 'start' : work?.kind === 'failed' ? 'retry' : 'start-new'
    picks.push({ key: row.key, op, stopFirst: work?.kind === 'stalled', ...(cutOffPrs.length === 0 ? {} : { brief: resumeCutOffText(cutOffPrs) }), createdAt: issue.createdAt })
  }
  const oldestFirst = picks.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map(({ createdAt: _createdAt, ...pick }) => pick)
  return input.slotBudget === undefined || input.slotBudget === null ? oldestFirst : oldestFirst.slice(0, Math.max(0, input.slotBudget))
}
