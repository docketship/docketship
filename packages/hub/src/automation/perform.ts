import { storyOfSubject } from '../../../../src/core/attempt-launch.js'
import { parseWaitReason, validExternalWait, waitReason, waitUntilTime } from '../../../../src/core/automation.js'
import { NO_STORIES_HEADING } from '../../../../src/core/model.js'
import type { AutomationAction, AutomationRecord, GithubSnapshot, IssueFacts, Row, SubjectKey, T3Snapshot, ThreadFacts } from '../../../../src/core/model.js'
import { activeRun } from '../../../../src/core/work.js'
import { readLiveIssue } from '../../../../src/github-writes/marker-sync.js'
import { mergeMarker, planStatusWrite, planTextWrite, statusCommentText, storyMarkerOf } from '../../../../src/producer/common/status-comment.js'
import { statusWriteCalls } from '../../../../src/producer/picker/issue-marker-write.js'
import type { BudgetHit, RunningRun, StoryBudget } from '../../../../src/budget/story-budget.js'
import { guardTargets, type StoryTurns } from '../../../../src/core/provider-guard.js'
import type { GitHubPort } from '../../../../src/ports/index.js'
import { errorMessage } from '../../../../src/util/errors.js'

/** What the durable wait marker write needs: the `gh` for the live read and write, a clock, and where a failure is reported. The hub's settle runner supplies it. */
export interface WaitMarkerIo {
  gh: Pick<GitHubPort, 'run'>
  now: () => Date
  warn: (message: string) => void
}

/** Writes the durable wait marker before a thread settles, over a row, the story's snapshot issue and plain ports. True: the thread may settle. */
export async function writeExternalWaitMarker(io: WaitMarkerIo, row: Row | undefined, action: AutomationAction, issue: IssueFacts | undefined): Promise<boolean> {
  if (action.rule !== 'settle-blocked') return true
  if (row?.state.kind !== 'busy' || row.state.work.kind !== 'ended' || row.state.work.ending.kind !== 'waiting-on') return true
  const wait = row.state.work.ending.wait
  if (wait.kind !== 'person' && wait.kind !== 'until' && wait.kind !== 'children' && !(wait.kind === 'merge' && wait.trigger === 'close')) return true
  if (!issue) return false
  // docketship#1941: a missing ## Stories heading does not stop the marker (#4615); any other child problem still does.
  if (wait.kind === 'children' && (issue.kind !== 'epic' || issue.epicChildren === undefined || issue.epicChildren.problems.filter((problem) => problem !== NO_STORIES_HEADING).length > 0 || issue.children.length === 0 || issue.children.some((c) => c.state === 'unknown'))) return false
  if (wait.kind !== 'children' && !validExternalWait(wait)) return false
  const reason = wait.kind === 'children' ? `WAITING ON #children (thread ${action.threadId})` : waitReason(wait, action.threadId)
  const refs = wait.kind === 'children' ? issue.children.map((c) => c.ref.toLowerCase()) : wait.kind === 'merge' ? [(wait.ref.startsWith('#') ? `${issue.repo}${wait.ref}` : wait.ref).toLowerCase()] : []
  try {
    const live = await readLiveIssue(io.gh, issue.repo, issue.number)
    if (live.state !== 'open') return false
    const marker = storyMarkerOf(live.body, live.comments.map((c) => c.body))
    if (marker.kind === 'valid' && marker.status === 'blocked' && marker.reason === reason && marker.confirmedAt && JSON.stringify(marker.refs ?? []) === JSON.stringify(refs)) return true
    // A newer live marker belongs to somebody else; wait for the snapshot instead of overwriting it.
    if (liveMarkerChanged(marker, issue.marker)) return false
    const write = planStatusWrite(live.body, live.comments, { status: 'blocked', reason, refs, confirmedAt: io.now().toISOString() })
    for (const call of statusWriteCalls(issue.repo, issue.number, write)) await io.gh.run(call)
    return true
  } catch (error) {
    io.warn(`wait marker failed for ${issue.repo}#${issue.number}: ${errorMessage(error)}`)
    return false
  }
}

/** True when the live marker differs from the snapshot's, so somebody else wrote it after the snapshot. */
function liveMarkerChanged(marker: ReturnType<typeof storyMarkerOf>, snapshot: IssueFacts['marker']): boolean {
  return marker.kind === 'valid' ? snapshot === null || marker.rawStatus !== snapshot.rawStatus || marker.reason !== snapshot.reason || marker.until !== snapshot.until || (marker.confirmedAt ?? null) !== snapshot.confirmedAt || JSON.stringify(marker.refs ?? []) !== JSON.stringify(snapshot.refs ?? []) : snapshot !== null
}

/**
 * A thread settled for a done claim or a newer thread leaves its story's `active` marker behind, and the row reads "Marked active, no thread" (stuck). Writes `ready`
 * with `reason` when the story is open and the snapshot marker is `active` and the live marker still equals the snapshot. Returns what it did, for the caller's log.
 */
export async function markSettledStoryReady(io: WaitMarkerIo, issue: IssueFacts | undefined, reason: string): Promise<'written' | 'skipped' | 'failed'> {
  if (issue === undefined || issue.kind !== 'story' || issue.state !== 'open' || issue.marker?.status !== 'active') return 'skipped'
  try {
    const live = await readLiveIssue(io.gh, issue.repo, issue.number)
    if (live.state !== 'open') return 'skipped'
    const marker = storyMarkerOf(live.body, live.comments.map((c) => c.body))
    if (marker.kind !== 'valid' || marker.status !== 'active' || liveMarkerChanged(marker, issue.marker)) return 'skipped'
    const write = planStatusWrite(live.body, live.comments, { status: 'ready', reason, confirmedAt: io.now().toISOString() })
    for (const call of statusWriteCalls(issue.repo, issue.number, write)) await io.gh.run(call)
    return 'written'
  } catch (error) {
    io.warn(`ready marker failed for ${issue.repo}#${issue.number}: ${errorMessage(error)}`)
    return 'failed'
  }
}

/** What the restart of a story waiting on a person, a date or a merge reads: the row of a subject, the `gh` for live reads and writes, and where a failure is reported. */
export interface ExternalWaitIo {
  row(key: SubjectKey): Row | undefined
  waitGh: Pick<GitHubPort, 'run'>
  warn: (message: string) => void
}


export async function restartExternalWaits(io: ExternalWaitIo, github: GithubSnapshot, t3: Pick<T3Snapshot, 'problem'>, now: Date, passedChecks: ReadonlyMap<string, ReadonlySet<string>> = new Map()): Promise<void> {
  if (github.problem !== null || t3.problem !== null) return
  for (const issue of github.issues) {
    const marker = issue.marker
    const wait = marker?.status === 'blocked' ? parseWaitReason(marker.reason) : null
    if (issue.kind !== 'story' || issue.state !== 'open' || wait === null || !marker?.confirmedAt) continue
    const row = io.row(issue.key)
    if (row?.state.kind !== 'idle' || row.state.t3 !== 'ok') continue
    try {
      if (wait.kind === 'until' && now.getTime() < waitUntilTime(wait.date)) continue
      const since = Date.parse(marker.confirmedAt)
      if (!Number.isFinite(since)) continue
      if (wait.kind === 'person' && !(issue.recentComments ?? []).some((c) => !c.isBot && c.login?.toLowerCase() === wait.login.toLowerCase() && Date.parse(c.createdAt) > since)) continue
      if (wait.kind === 'merge') {
        const ref = (wait.ref.startsWith('#') ? `${issue.repo}${wait.ref}` : wait.ref).toLowerCase()
        if (!passedChecks.get(ref)?.has(issue.key) && !issue.markerRefs.some((r) => r.ref.toLowerCase() === ref && r.state === 'closed')) continue
      }
      const live = await readLiveIssue(io.waitGh, issue.repo, issue.number)
      const current = storyMarkerOf(live.body, live.comments.map((c) => c.body))
      if (live.state !== 'open' || current.kind !== 'valid' || current.status !== 'blocked' || current.reason !== marker.reason || current.confirmedAt !== marker.confirmedAt) continue
      if (wait.kind === 'person' && !live.comments.slice(-3).some((c) => c.userType === 'User' && c.user?.toLowerCase() === wait.login.toLowerCase() && Date.parse(c.createdAt ?? '') > since)) continue
      const write = planStatusWrite(live.body, live.comments, { status: 'ready', confirmedAt: now.toISOString() })
      for (const call of statusWriteCalls(issue.repo, issue.number, write)) await io.waitGh.run(call)
    } catch (error) {
      io.warn(`wait restart failed for ${issue.repo}#${issue.number}: ${errorMessage(error)}`)
    }
  }
}

/** The turn count and turn budget of each story a guarded thread works (`reqts/story-budget.md`), read from the shared store. Each run is counted once, since a thread with no Stop hook posts no turns. A story whose store cannot be read gets no entry, and the guard leaves its threads alone. */
export async function readStoryTurnsFrom(budget: Pick<StoryBudget, 'recordRun' | 'spend' | 'limits'> | undefined, warn: (message: string) => void, input: Parameters<typeof guardTargets>[0]): Promise<ReadonlyMap<SubjectKey, StoryTurns>> {
  const out = new Map<SubjectKey, StoryTurns>()
  if (budget === undefined) return out
  const targets = guardTargets(input)
  for (const subject of new Set(targets.map((t) => t.subject))) {
    try {
      for (const { thread } of targets.filter((t) => t.subject === subject)) {
        for (const r of thread.runs) await budget.recordRun(subject, thread.threadId, r.ordinal)
      }
      out.set(subject, { turns: (await budget.spend(subject)).turns, budget: budget.limits.turns })
    } catch (error) {
      warn(`story budget for ${subject} not read, its threads keep running: ${errorMessage(error)}`)
    }
  }
  return out
}

/** The budget stop's park: re-reads the live story and writes its status as `needs-input` with `reason`. `changed` when the story is no longer open on GitHub. The hub's budget class calls it too. */
export async function parkStoryMarker(gh: Pick<GitHubPort, 'run'>, repo: string, number: number, reason: string): Promise<'written' | 'changed'> {
  const live = await readLiveIssue(gh, repo, number)
  if (live.state !== 'open') return 'changed'
  const marker = storyMarkerOf(live.body, live.comments.map((c) => c.body))
  const text = statusCommentText(mergeMarker(marker, { status: 'needs-input', reason }))
  for (const call of statusWriteCalls(repo, number, planTextWrite(live.comments, text))) await gh.run(call)
  return 'written'
}

/** The thread's running run, or null when the thread is settled, archived, deleted or has no run going. */
function runningRunOf(thread: ThreadFacts): ThreadFacts['runs'][number] | null {
  const run = thread.settledAt !== null || thread.archivedAt !== null || thread.deletedAt !== null ? null : activeRun(thread)
  return run === null || run.status !== 'running' ? null : run
}

/** #1103: the id of the thread's running run, or null when the thread is settled, archived, deleted or has no run to interrupt. */
export function stoppableRunId(thread: ThreadFacts): string | null {
  return runningRunOf(thread)?.runId ?? null
}

/** The stories `recordRunHours` last found with no run going; a story in it with still none costs no read of its budget log. */
const idleStories = new WeakMap<object, Set<SubjectKey>>()

/** The threads of `bound` by the story they spend from: the story's own and its attempts'. A subject of any other kind is left out. */
export function threadsByStory(bound: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>): Map<SubjectKey, ThreadFacts[]> {
  const out = new Map<SubjectKey, ThreadFacts[]>()
  for (const [subject, threads] of bound) {
    const story = storyOfSubject(subject)
    if (!story.startsWith('story:')) continue
    const held = out.get(story) ?? []
    out.set(story, [...held, ...threads.filter((t) => !held.some((other) => other.threadId === t.threadId))])
  }
  return out
}

/**
 * docketship#3186: tells the story budget which runs each story's threads have going, so its hours are the hours a thread ran and not the days a story sat blocked.
 * Both bridges and the hub's budget class call it with the threads they read; the budget adds no second entry for a run another caller reported. A story whose budget
 * cannot be written is warned and left for the next pass.
 */
export async function recordRunHours(budget: Pick<StoryBudget, 'recordRuns'> | undefined, warn: (message: string) => void, bound: ReadonlyMap<SubjectKey, readonly ThreadFacts[]>): Promise<void> {
  if (budget === undefined) return
  const idle = idleStories.get(budget) ?? new Set<SubjectKey>()
  idleStories.set(budget, idle)
  // docketship#4101: `recordRuns` ends every run the list lacks, so a story's attempts report their runs in the story's one call.
  for (const [subject, threads] of threadsByStory(bound)) {
    const running: RunningRun[] = threads.flatMap((t) => {
      const run = runningRunOf(t)
      return run === null ? [] : [{ threadId: t.threadId, ordinal: run.ordinal, since: run.requestedAt }]
    })
    if (running.length === 0 && idle.has(subject)) continue
    try {
      await budget.recordRuns(subject, running)
      if (running.length === 0) idle.add(subject)
      else idle.delete(subject)
    } catch (error) {
      warn(`story budget for ${subject}: running hours not recorded: ${errorMessage(error)}`)
    }
  }
}

/** #1103: whether a `budget-stop` record already exists for this run, so one run is stopped once. */
export const budgetStopRecorded = (records: readonly AutomationRecord[], threadId: string, runId: string): boolean =>
  records.some((r) => r.rule === 'budget-stop' && r.threadId === threadId && r.key === runId && r.status !== 'dropped')

/** #1103: the hit that parked the story when its hours are spent, else null. A window that did not park (the park write failed) is left to the next refresh. */
export async function overBudgetHit(budget: Pick<StoryBudget, 'check' | 'spend' | 'limits'>, subject: string): Promise<BudgetHit | null> {
  if ((await budget.spend(subject)).hours < budget.limits.hours) return null
  const hit = await budget.check(subject, 'send')
  return hit === null || (await budget.spend(subject)).parked === null ? null : hit
}
