// docketship#1145: a merge is proved at its merge commit, so no thread waits to run verify-live (reqts/merge-lane.md §3).
// A successful merge writes one `post-merge-intent` record; the hub's launch rules run intents that have no `ok` record and fewer than three attempts
// (docketship#1687: a started run counts even when it never recorded an outcome). Three failed runs, or three attempts with a lost outcome, post a comment
// and add `needs-decision`; the story is not reopened and the merge is not reverted. The run itself is the hub's (`packages/hub/src/agent-check.ts`).
// docketship#4620: before parking starts with no outcome, the hub reads the sha's `docketship/done-when` status; a success since the first start records `ok`.
// docketship#4778: then it reads the closing stories' bodies (the PR's own when it closes none); with no `cmd:` or `journey:` item in any, it records `none`.
// docketship#4415: a run that waits on the owner's deploy records `waiting`. It is no attempt, and the intent is sent again after a growing delay.
// docketship#4797: a run on a deployed merge whose red items all read a variable the runner lacks records `unset-variable`. The sha is not sent again;
// the hub writes one comment that names each item and variable, then `escalated`, with no fix thread, label or parked question.
import type { AutomationRecord, SubjectKey, UnsetVariableItem } from '../core/model.js'
/** Post-merge attempts (runs started) before the story parks as `needs-decision`. */
export const POST_MERGE_RUN_LIMIT = 3

/** docketship#4415: the delay before a waiting run is sent again: this after the first wait, doubling with each one, never longer than {@link WAIT_MAX_MS}. */
const WAIT_FIRST_MS = 60 * 60_000
const WAIT_MAX_MS = 24 * 60 * 60_000

interface RunCounts { starts: number; startedAt: number; failed: number; failedAt: number; waiting: number; waitedAt: number; firstWaitedAt: number; closed: boolean; unsetVariableItems?: UnsetVariableItem[] }
const noRuns = (): RunCounts => ({ starts: 0, startedAt: Number.POSITIVE_INFINITY, failed: 0, failedAt: 0, waiting: 0, waitedAt: 0, firstWaitedAt: Number.POSITIVE_INFINITY, closed: false })

/** docketship#1687: every run writes one `null` start record, and a failed run adds a `failed` one, so the larger count is the attempts. A start that ended `waiting` is no attempt (docketship#4415). */
const attemptsIn = (counts: RunCounts): number => Math.max(counts.starts - counts.waiting, counts.failed)

/** A reader of the runs of one merge sha that count toward {@link POST_MERGE_RUN_LIMIT}; one pass over `automation` serves every intent it is asked about. */
export function postMergeAttemptCounter(automation: readonly AutomationRecord[]): (intent: PostMergeIntent) => number {
  const runs = runCountsOf(automation)
  return (intent) => attemptsIn(runs.get(`${intent.subject}\0${intent.mergeSha}`) ?? noRuns())
}

// docketship#2873: one pass counts each subject and sha's `post-merge` records, so an intent reads its counts from a map instead of rescanning every record.
function runCountsOf(automation: readonly AutomationRecord[]): Map<string, RunCounts> {
  const runs = new Map<string, RunCounts>()
  for (const r of automation) {
    if (r.rule !== 'post-merge' || r.key === null) continue
    const id = `${r.threadId}\0${r.key}`
    const held = runs.get(id) ?? noRuns()
    if (r.value === null) {
      held.starts += 1
      held.startedAt = Math.min(held.startedAt, Date.parse(r.at))
    }
    else if (r.value === 'failed') {
      held.failed += 1
      held.failedAt = Math.max(held.failedAt, Date.parse(r.at))
    } else if (r.value === 'waiting') {
      held.waiting += 1
      held.waitedAt = Math.max(held.waitedAt, Date.parse(r.at))
      held.firstWaitedAt = Math.min(held.firstWaitedAt, Date.parse(r.at))
    } else if (r.value === 'unset-variable') held.unsetVariableItems = r.unsetVariableItems ?? []
    else if (r.value === 'ok' || r.value === 'none' || r.value === 'escalated') held.closed = true
    runs.set(id, held)
  }
  return runs
}

/** What `gh pr view --json mergeCommit` must answer for the trigger; the runner's own schema re-validates the full view. */
export const mergeCommitView = {
  parse: (value: unknown): { mergeCommit: { oid: string } | null } => value as { mergeCommit: { oid: string } | null },
}

export interface PostMergeIntent {
  /** The PR row's subject key, as the automation record's `threadId`. */
  subject: SubjectKey
  repo: string
  pr: number
  mergeSha: string
  repoDir: string
}

interface IntentValue {
  repo: string
  pr: number
  repoDir: string
}

/** Every merge intent with no `ok`, `none` or `escalated` record for its sha, with its parsed value and its runs' counts. */
function openIntents(automation: readonly AutomationRecord[]): Array<{ intent: PostMergeIntent; counts: RunCounts }> {
  const runs = runCountsOf(automation)
  return automation.flatMap((record) => {
    if (record.rule !== 'post-merge-intent' || record.key === null) return []
    const counts = runs.get(`${record.threadId}\0${record.key}`) ?? noRuns()
    if (counts.closed) return []
    let value: IntentValue
    try {
      value = JSON.parse(record.value ?? '') as IntentValue
    } catch {
      return []
    }
    if (typeof value?.repo !== 'string' || typeof value?.pr !== 'number' || typeof value?.repoDir !== 'string') return []
    return [{
      intent: { subject: record.threadId, repo: value.repo, pr: value.pr, mergeSha: record.key, repoDir: value.repoDir },
      counts,
    }]
  })
}

/** True while a run that waited on the deploy is too recent to send again (docketship#4415). */
const waitingStill = (counts: RunCounts, now: Date): boolean => counts.waiting > 0 && now.getTime() - counts.waitedAt < Math.min(WAIT_FIRST_MS * 2 ** (counts.waiting - 1), WAIT_MAX_MS)

/** The merge intents owed a run now: no `ok`, `none` or `escalated` record for the sha, fewer than {@link POST_MERGE_RUN_LIMIT} failures, no `unset-variable` run and no recent `waiting` run. An intent at the attempt limit with no outcome is still returned once, so the run claims it and escalates. */
export function pickPostMerges(input: { automation: readonly AutomationRecord[]; now: Date }): PostMergeIntent[] {
  return openIntents(input.automation).filter((o) => o.counts.unsetVariableItems === undefined && o.counts.failed < POST_MERGE_RUN_LIMIT && !waitingStill(o.counts, input.now)).map((o) => o.intent)
}

/** docketship#2314: the intents whose runs are spent and that no one has escalated: {@link POST_MERGE_RUN_LIMIT} failed runs, or that many attempts with at least one start with no outcome. The hub escalates these; `what` is the parking comment's reason. `lostSince` (docketship#4620) is the first start's time, set when a start has no outcome: a run may have passed since then and lost its reply. `unsetVariableItems` (docketship#4797) is set for a sha with an `unset-variable` run, whose escalation is one comment and nothing else. */
export function pickPostMergeEscalations(input: { automation: readonly AutomationRecord[] }): Array<{ intent: PostMergeIntent; what: string; lostSince?: string; unsetVariableItems?: UnsetVariableItem[] }> {
  return openIntents(input.automation).flatMap((o) => {
    if (o.counts.unsetVariableItems !== undefined) return [{ intent: o.intent, what: 'a run that read an unset variable', unsetVariableItems: o.counts.unsetVariableItems }]
    if (o.counts.failed >= POST_MERGE_RUN_LIMIT) return [{ intent: o.intent, what: `${POST_MERGE_RUN_LIMIT} failed runs` }]
    if (attemptsIn(o.counts) >= POST_MERGE_RUN_LIMIT) return [{ intent: o.intent, what: lostRunsText(o.counts), lostSince: new Date(o.counts.startedAt).toISOString() }]
    return []
  })
}

/** docketship#4777: the reason for spent attempts with a lost outcome. Runs that recorded `failed` are counted apart from starts that recorded nothing. */
function lostRunsText(counts: RunCounts): string {
  const attempts = attemptsIn(counts)
  if (counts.failed === 0) return `${attempts} runs started and never recorded an outcome`
  return `${counts.failed} ${counts.failed === 1 ? 'run' : 'runs'} failed and ${attempts - counts.failed} recorded no outcome`
}

/** The parking comment the bridge and the hub post when a merge sha's runs are spent. */
export function escalationComment(intent: PostMergeIntent, what: string, tail = ''): string {
  return `docketship post-merge: ${what} at \`${intent.mergeSha}\`; the story parks as needs-decision (no reopen, no revert).${tail === '' ? '' : `\n\n${tail}`}`
}

/** docketship#4797: the one comment for a deployed merge whose red items the runner cannot run, and the marker that keeps it to one. Each item goes in a fence, so its text mentions nobody. */
export function unsetVariableComment(intent: PostMergeIntent, items: readonly UnsetVariableItem[]): { marker: string; body: string } {
  const marker = `<!-- docketship:post-merge-unset ${intent.repo}#${intent.pr} ${intent.mergeSha} -->`
  const named = items.map((i) => `\`\`\`\`\n${i.item}\n\`\`\`\`\n\nNot run: ${i.reason}.`).join('\n\n')
  return {
    marker,
    body: `${marker}\ndocketship post-merge: the done-check runner did not run ${items.length} Done-when ${items.length === 1 ? 'item' : 'items'} of ${intent.repo}#${intent.pr} at merge commit \`${intent.mergeSha}\`. No further run and no fix thread starts, because another run would read the same unset variable (no reopen, no revert). No run has proved ${items.length === 1 ? 'this item' : 'these items'}:\n\n${named}`,
  }
}

/** docketship#4678: the PR comment when the hub starts a thread to find the cause and fix a merge sha's failed check, in place of {@link escalationComment}'s park. */
export function fixLaunchComment(intent: PostMergeIntent, what: string): string {
  return `docketship post-merge: ${what} at \`${intent.mergeSha}\`; a thread starts to find the cause and fix it in a new PR (no reopen, no revert).`
}

/** docketship#4481: the open intents with at least one run that waited on the owner's deploy (record `waiting`, docketship#4415): no `ok`, `none` or `escalated` record for the sha. `waits` counts the `waiting` records, `firstWaitedAt` is the oldest one's time and `waitedAt` the newest one's. `failedSince` (docketship#4798): a run recorded `failed` after the newest wait, or `unset-variable` (docketship#4797), so the sha no longer waits. */
export function pickDeployWaits(input: { automation: readonly AutomationRecord[] }): Array<{ intent: PostMergeIntent; waits: number; firstWaitedAt: string; waitedAt: string; failedSince: boolean }> {
  return openIntents(input.automation).flatMap(({ intent, counts }) => (counts.waiting === 0 ? [] : [{ intent, waits: counts.waiting, firstWaitedAt: new Date(counts.firstWaitedAt).toISOString(), waitedAt: new Date(counts.waitedAt).toISOString(), failedSince: counts.failedAt > counts.waitedAt || counts.unsetVariableItems !== undefined }]))
}
