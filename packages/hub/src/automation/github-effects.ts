// The GitHub-class effects of the automation rules, over the narrow deps they use. The hub's GitHub runner (packages/hub/src/automation-github.ts)
// calls them (reqts/hub-automation.md, story 5).
import type { AutomationAction, AutomationRecord, IssueFacts, PrRef } from '../../../../src/core/model.js'
import { isChecksFailing } from '../../../../src/core/merge-spent.js'
import { unrepliedRunReason } from '../../../../src/core/retry.js'
import { activeRun, parkedDecision } from '../../../../src/core/work.js'
import { MergeRefusedError } from '../../../../src/github-writes/merge-pr.js'
import { readLiveIssue } from '../../../../src/github-writes/marker-sync.js'
import type { GitHubPort } from '../../../../src/ports/index.js'
import { mergeMarker, planTextWrite, statusCommentText, storyMarkerOf } from '../../../../src/producer/common/status-comment.js'
import { planUntypedReviewWrite, statusWriteCalls } from '../../../../src/producer/picker/issue-marker-write.js'
import type { EffectClaims, HeldClaim } from '../../../../src/state/effect-claims.js'
import { errorMessage } from '../../../../src/util/errors.js'
import type { AutomationAttempt } from '../rows/row-log.js'

/** What an effect did with one due step; the row log records it. */
export type Performed = Pick<AutomationAttempt, 'outcome' | 'detail'>

/** What the merge, close and marker effects need. The hub builds it from its own ports. */
export interface GithubEffectDeps {
  claims?: EffectClaims | undefined
  merge: (pr: PrRef, headSha: string) => Promise<unknown>
  postMergeTrigger?: ((action: Extract<AutomationAction, { rule: 'auto-merge' }>) => Promise<void>) | undefined
  closeStory?: ((subject: string) => Promise<void>) | undefined
  /** Closes the epic with the action's reason and one comment (`epicCloseComment`). */
  closeEpic?: ((action: Extract<AutomationAction, { rule: 'close-epic' }>) => Promise<void>) | undefined
  /** docketship#4857: reads GitHub, then closes the superseded PR with one comment (`closeSupersededPr`); it throws when GitHub shows no merged PR that closes each story. */
  closeSuperseded?: ((action: Extract<AutomationAction, { rule: 'close-superseded' }>) => Promise<void>) | undefined
  /** reqts/reviewer-nudge-72h.md: posts the action's comment on the PR. Absent: no reminder is posted. */
  commentOnPr?: ((action: Extract<AutomationAction, { rule: 'reviewer-nudge' }>) => Promise<void>) | undefined
  /** reqts/approvals-policy.md ("Nudge"): posts the action's comment on its PR or story. Absent: no approval nudge is posted. */
  commentOnTarget?: ((action: Extract<AutomationAction, { rule: 'approval-nudge' }>) => Promise<void>) | undefined
  readLedger: () => { automation: readonly AutomationRecord[] }
  recordAutomation: (record: AutomationRecord, commandId: string) => void | Promise<void>
  newId: () => string
  now: () => Date
  warn: (message: string) => void
}

/**
 * docketship#1873: closes the story of a thread that settled saying the Done-when holds, then writes the record that caps the close at
 * one per thread. A failed close writes the record too, with the error as its value, so the row stays `done-claimed` for the owner's Close
 * and the next tick does not retry a refusal it cannot clear.
 */
export async function closeThenRecord(deps: GithubEffectDeps, action: Extract<AutomationAction, { rule: 'close-claimed' }>): Promise<Performed> {
  const what = `close ${action.subject}`
  if (deps.closeStory === undefined) return { outcome: 'skipped', detail: `${what}: this bridge has no close step` }
  const record = { threadId: action.threadId, rule: 'close-claimed' as const, key: null as string | null, value: null as string | null }
  if (deps.readLedger().automation.some((r) => r.rule === 'close-claimed' && r.threadId === action.threadId)) return { outcome: 'skipped', detail: `${what}: already closed once for this thread` }
  let claim: HeldClaim | undefined
  if (deps.claims !== undefined) {
    const claimed = await deps.claims.claim({ subject: action.subject, kind: 'settle', instance: `${action.threadId}:close-claimed` })
    if (!claimed.claimed) return claimed.reason === 'held' ? { outcome: 'skipped', detail: `${what}: ${claimed.detail}` } : { outcome: 'failed', detail: `${what}: ${claimed.detail}; not closed` }
    claim = claimed.claim
  }
  let failure: unknown = null
  try {
    await deps.closeStory(action.subject)
  } catch (error) {
    // A refusal GitHub or the lease clears on its own writes no record and frees the claim, as the merge does.
    if (error instanceof MergeRefusedError && error.retryable) {
      if (claim !== undefined) await deps.claims?.release(claim)
      deps.warn(`${what} refused, will try again: ${errorMessage(error)}`)
      return { outcome: 'refused', detail: `${what} refused, will try again: ${errorMessage(error)}` }
    }
    failure = error
    record.value = errorMessage(error)
  }
  if (claim !== undefined) await deps.claims?.confirm(claim, { done: deps.now().toISOString() })
  try {
    await deps.recordAutomation({ ...record, at: deps.now().toISOString(), messageId: null }, deps.newId())
  } catch (error) {
    deps.warn(`automation record (${what}) failed for ${record.threadId}: ${errorMessage(error)}`)
  }
  if (failure !== null) {
    deps.warn(`${what} failed: ${errorMessage(failure)}`)
    return { outcome: 'failed', detail: `${what}: ${errorMessage(failure)}` }
  }
  return { outcome: 'sent', detail: `${what}: the thread said done and no hold applies` }
}


/** The comment that closes an epic: the stories it closed on, each with how GitHub closed it, and how to undo the close. */
export function epicCloseComment(action: Extract<AutomationAction, { rule: 'close-epic' }>): string {
  const lines = action.stories.map((story) => `- ${story.ref} ${story.title}${story.closedAs === 'not planned' ? ' (closed as not planned)' : ''}`)
  const how = action.reason === 'not planned' ? 'Every story under this epic was closed as not planned and its verification run passed, so docketship closed the epic as not planned.' : 'Every story under this epic is closed and its verification run passed, so docketship closed the epic.'
  return [how, '', ...lines, '', 'Reopening this epic undoes the close, and docketship will not close it again.'].join('\n')
}

/**
 * Runs a close the ledger caps at one per subject: the claim, the close, then the record keyed by the subject. A failed close writes the record too, with the error as its value, so the next tick
 * does not retry a refusal it cannot clear; a refusal the lease or GitHub clears on its own writes none and frees the claim.
 */
async function closeOncePerSubject(deps: GithubEffectDeps, subject: string, rule: 'close-epic' | 'close-superseded', close: (() => Promise<void>) | undefined, said: { noStep: string; spent: string; sent: string }): Promise<Performed> {
  const what = `close ${subject}`
  if (close === undefined) return { outcome: 'skipped', detail: `${what}: ${said.noStep}` }
  const record = { threadId: subject, rule, key: null as string | null, value: null as string | null }
  if (deps.readLedger().automation.some((r) => r.rule === rule && r.threadId === subject)) return { outcome: 'skipped', detail: `${what}: ${said.spent}` }
  let claim: HeldClaim | undefined
  if (deps.claims !== undefined) {
    const claimed = await deps.claims.claim({ subject, kind: 'settle', instance: rule })
    if (!claimed.claimed) return claimed.reason === 'held' ? { outcome: 'skipped', detail: `${what}: ${claimed.detail}` } : { outcome: 'failed', detail: `${what}: ${claimed.detail}; not closed` }
    claim = claimed.claim
  }
  let failure: unknown = null
  try {
    await close()
  } catch (error) {
    if (error instanceof MergeRefusedError && error.retryable) {
      if (claim !== undefined) await deps.claims?.release(claim)
      deps.warn(`${what} refused, will try again: ${errorMessage(error)}`)
      return { outcome: 'refused', detail: `${what} refused, will try again: ${errorMessage(error)}` }
    }
    failure = error
    record.value = errorMessage(error)
  }
  if (claim !== undefined) await deps.claims?.confirm(claim, { done: deps.now().toISOString() })
  try {
    await deps.recordAutomation({ ...record, at: deps.now().toISOString(), messageId: null }, deps.newId())
  } catch (error) {
    deps.warn(`automation record (${what}) failed for ${record.threadId}: ${errorMessage(error)}`)
  }
  if (failure !== null) {
    deps.warn(`${what} failed: ${errorMessage(failure)}`)
    return { outcome: 'failed', detail: `${what}: ${errorMessage(failure)}` }
  }
  return { outcome: 'sent', detail: `${what}: ${said.sent}` }
}

/** The github class closes an epic whose stories are all closed, whose verify run passed and that no hold keeps (`closeEpicActions`); the `close-epic` record caps it at one per epic. */
export async function closeEpicThenRecord(deps: GithubEffectDeps, action: Extract<AutomationAction, { rule: 'close-epic' }>): Promise<Performed> {
  const close = deps.closeEpic
  return closeOncePerSubject(deps, action.subject, 'close-epic', close === undefined ? undefined : () => close(action), { noStep: 'this process has no epic close step', spent: 'already closed once for this epic', sent: 'every story is closed, the verify run passed and no hold applies' })
}

/** docketship#4857: the github class closes an open PR another merged PR superseded (`closeSupersededActions`); the `close-superseded` record caps it at one per PR, so reopening the PR is final. */
export async function closeSupersededThenRecord(deps: GithubEffectDeps, action: Extract<AutomationAction, { rule: 'close-superseded' }>): Promise<Performed> {
  const close = deps.closeSuperseded
  return closeOncePerSubject(deps, action.subject, 'close-superseded', close === undefined ? undefined : () => close(action), { noStep: 'this process has no superseded close step', spent: 'already closed once as superseded', sent: 'another merged PR closed every story' })
}

/** True when a merge step answered `{ queued: true }` (`MergeResult` in src/github-writes/merge-pr.ts): the PR went into the base branch's merge queue and has not merged. */
const isQueued = (result: unknown): boolean => typeof result === 'object' && result !== null && 'queued' in result && result.queued === true

/**
 * reqts/reviewer-nudge-72h.md: posts the one comment that reminds a PR's requested reviewer, then writes the `reviewer-nudge` record, keyed by the PR subject, that caps the comment at one per PR whatever its head sha.
 * A failed post writes the record too, with the error as its value, so the next tick does not retry a refusal it cannot clear; a refusal the lease or GitHub clears on its own writes none and frees the claim.
 */
export async function reviewerNudgeThenRecord(deps: GithubEffectDeps, action: Extract<AutomationAction, { rule: 'reviewer-nudge' }>): Promise<Performed> {
  const what = `remind ${action.reviewers.join(', ')} on ${action.subject}`
  if (deps.commentOnPr === undefined) return { outcome: 'skipped', detail: `${what}: this process has no comment step` }
  const record = { threadId: action.subject, rule: 'reviewer-nudge' as const, key: action.since as string | null, value: null as string | null }
  if (deps.readLedger().automation.some((r) => r.rule === 'reviewer-nudge' && r.threadId === action.subject)) return { outcome: 'skipped', detail: `${what}: already reminded once for this PR` }
  let claim: HeldClaim | undefined
  if (deps.claims !== undefined) {
    const claimed = await deps.claims.claim({ subject: action.subject, kind: 'settle', instance: 'reviewer-nudge' })
    if (!claimed.claimed) return claimed.reason === 'held' ? { outcome: 'skipped', detail: `${what}: ${claimed.detail}` } : { outcome: 'failed', detail: `${what}: ${claimed.detail}; not posted` }
    claim = claimed.claim
  }
  let failure: unknown = null
  try {
    await deps.commentOnPr(action)
  } catch (error) {
    if (error instanceof MergeRefusedError && error.retryable) {
      if (claim !== undefined) await deps.claims?.release(claim)
      deps.warn(`${what} refused, will try again: ${errorMessage(error)}`)
      return { outcome: 'refused', detail: `${what} refused, will try again: ${errorMessage(error)}` }
    }
    failure = error
    record.value = errorMessage(error)
  }
  if (claim !== undefined) await deps.claims?.confirm(claim, { done: deps.now().toISOString() })
  try {
    await deps.recordAutomation({ ...record, at: deps.now().toISOString(), messageId: null }, deps.newId())
  } catch (error) {
    deps.warn(`automation record (${what}) failed for ${record.threadId}: ${errorMessage(error)}`)
  }
  if (failure !== null) {
    deps.warn(`${what} failed: ${errorMessage(failure)}`)
    return { outcome: 'failed', detail: `${what}: ${errorMessage(failure)}` }
  }
  return { outcome: 'sent', detail: `${what}: the PR waited since ${action.since}` }
}

/**
 * reqts/approvals-policy.md ("Nudge"): posts the one comment that reminds an approvals gate's reviewers, then writes the `approval-nudge` record, keyed `<gate>@<window>` on the subject, that caps the comment at one per gate and window.
 * A failed post writes the record too, with the error as its value, so the next tick does not retry a refusal it cannot clear; a refusal the lease or GitHub clears on its own writes none and frees the claim.
 */
export async function approvalNudgeThenRecord(deps: GithubEffectDeps, action: Extract<AutomationAction, { rule: 'approval-nudge' }>): Promise<Performed> {
  const what = `nudge ${action.gate} on ${action.subject}`
  if (deps.commentOnTarget === undefined) return { outcome: 'skipped', detail: `${what}: this process has no comment step` }
  const key = `${action.gate}@${action.window}`
  const record = { threadId: action.subject, rule: 'approval-nudge' as const, key: key as string | null, value: null as string | null }
  if (deps.readLedger().automation.some((r) => r.rule === 'approval-nudge' && r.threadId === action.subject && r.key === key)) return { outcome: 'skipped', detail: `${what}: already nudged for ${key}` }
  let claim: HeldClaim | undefined
  if (deps.claims !== undefined) {
    const claimed = await deps.claims.claim({ subject: action.subject, kind: 'settle', instance: `approval-nudge:${key}` })
    if (!claimed.claimed) return claimed.reason === 'held' ? { outcome: 'skipped', detail: `${what}: ${claimed.detail}` } : { outcome: 'failed', detail: `${what}: ${claimed.detail}; not posted` }
    claim = claimed.claim
  }
  let failure: unknown = null
  try {
    await deps.commentOnTarget(action)
  } catch (error) {
    if (error instanceof MergeRefusedError && error.retryable) {
      if (claim !== undefined) await deps.claims?.release(claim)
      deps.warn(`${what} refused, will try again: ${errorMessage(error)}`)
      return { outcome: 'refused', detail: `${what} refused, will try again: ${errorMessage(error)}` }
    }
    failure = error
    record.value = errorMessage(error)
  }
  if (claim !== undefined) await deps.claims?.confirm(claim, { done: deps.now().toISOString() })
  try {
    await deps.recordAutomation({ ...record, at: deps.now().toISOString(), messageId: null }, deps.newId())
  } catch (error) {
    deps.warn(`automation record (${what}) failed for ${record.threadId}: ${errorMessage(error)}`)
  }
  if (failure !== null) {
    deps.warn(`${what} failed: ${errorMessage(failure)}`)
    return { outcome: 'failed', detail: `${what}: ${errorMessage(failure)}` }
  }
  return { outcome: 'sent', detail: `${what}: commented on ${action.target.repo}#${action.target.number}` }
}

/** What `mergeThenRecord` did. `claimHeld`: another runner holds this PR's merge claim, so the lane may offer the repo's next candidate. */
/** `refused`: the reason of a refusal GitHub clears on its own (`retryable`); the merge-stalled check reads it as the lane retrying (docketship#4545). */
/** docketship#4084: `queued`: the PR went into the base's merge queue and has not merged. */
/** docketship#4801: `offerNext`: a refusal that may last (`MergeRefusedError.offerNext`), so the lane offers the repo's next candidate. */
export type MergePerformed = Performed & { claimHeld?: true; offerNext?: true; refused?: string; queued?: true }

/**
 * Merges at the head sha first, then writes the record that caps the sha at one merge. A merge that succeeded leaves a record, so
 * the sha is never offered again. A refusal GitHub clears on its own (`retryable`) writes none, so the next refresh offers the sha
 * again; any other error writes the record and warns, as `sendAfterRecord` does. A crash after the merge is safe: the PR is no
 * longer open and `--match-head-commit` fails a second merge.
 */
export async function mergeThenRecord(deps: GithubEffectDeps, action: Extract<AutomationAction, { rule: 'auto-merge' }>): Promise<MergePerformed> {
  const what = `merge ${action.pr.repo}#${action.pr.number}`
  const record = { threadId: action.subject, rule: 'auto-merge' as const, key: action.headSha, value: null as string | null }
  // docketship#1071: one merge per PR head across bridges. A refusal GitHub clears on its own frees the claim for the next try.
  let claim: HeldClaim | undefined
  if (deps.claims !== undefined) {
    const claimed = await deps.claims.claim({ subject: action.subject, kind: 'merge', instance: `${action.pr.repo.toLowerCase()}#${action.pr.number}:${action.headSha}` })
    if (!claimed.claimed) return claimed.reason === 'held' ? { outcome: 'skipped', detail: `${what}: ${claimed.detail}`, claimHeld: true } : { outcome: 'failed', detail: `${what}: ${claimed.detail}; not merged` }
    claim = claimed.claim
  }
  let failure: unknown = null
  let queued = false
  try {
    queued = isQueued(await deps.merge(action.pr, action.headSha))
  } catch (error) {
    if (error instanceof MergeRefusedError && error.retryable) {
      if (claim !== undefined) await deps.claims?.release(claim)
      deps.warn(`${what} refused, will try again: ${errorMessage(error)}`)
      // docketship#5280: GitHub accepted the lane's `update-branch`. The record keyed by the offered head makes the lane hold the base's other PRs while the new head runs checks (`updateHoldOf`).
      if (error.updated) {
        try {
          await deps.recordAutomation({ threadId: action.subject, rule: 'merge-updated', key: action.headSha, value: null, at: deps.now().toISOString(), messageId: null }, deps.newId())
        } catch (failure) {
          deps.warn(`automation record (${what}) failed for ${action.subject}: ${errorMessage(failure)}`)
        }
      }
      return { outcome: 'refused', detail: `${what} refused, will try again: ${errorMessage(error)}`, refused: errorMessage(error), ...(error.offerNext ? { offerNext: true as const } : {}) }
    }
    failure = error
    // docketship#1146: a terminal refusal keeps its reason with the spent sha, so the row can show it. #1833: a plain error does too;
    // a null value read as a pending merge, and the row kept saying "Auto-merges at" for a sha it would never offer again.
    record.value = errorMessage(error)
  }
  // docketship#2869: a failure on red checks writes its record but keeps no done claim, so the lane may offer the sha again once its checks read green (`spentMergeRecord` caps the attempts).
  if (claim !== undefined && record.value !== null && isChecksFailing(record.value)) await deps.claims?.release(claim)
  else if (claim !== undefined && (await deps.claims?.confirm(claim, { done: deps.now().toISOString() })) === 'stale') deps.warn(`${what}: its claim lapsed before the merge was marked done`)
  try {
    await deps.recordAutomation({ ...record, at: deps.now().toISOString(), messageId: null }, deps.newId())
  } catch (error) {
    deps.warn(`automation record (${what}) failed for ${record.threadId}: ${errorMessage(error)}`)
  }
  if (failure !== null) {
    deps.warn(`${what} failed for ${record.threadId}: ${errorMessage(failure)}`)
    return { outcome: 'failed', detail: `${what}: ${errorMessage(failure)}` }
  }
  // reqts/merge-queue-enqueue.md: a queued PR has no merge commit yet, so its post-merge intent is not written; the sha stays spent, so the lane does not enqueue it again.
  if (queued) return { outcome: 'sent', detail: `${what} queued at ${action.headSha}`, queued: true }
  // docketship#1145: the merge landed, so its story's `cmd:` items are owed one run at the merge commit; the intent record starts it.
  if (deps.postMergeTrigger !== undefined) {
    try {
      await deps.postMergeTrigger(action)
    } catch (error) {
      deps.warn(`post-merge trigger (${what}) failed: ${errorMessage(error)}`)
    }
  }
  return { outcome: 'sent', detail: `${what} at ${action.headSha}` }
}


type StoryIssue = Pick<IssueFacts, 'repo' | 'number' | 'marker'>

/**
 * The marker step of `settle-untyped` for a story: `needs-review` on the live issue, unless the story is parked (a parked story keeps its `needs-decision` marker) or changed on GitHub.
 * Returns the Performed that ends the rule, or null when the settle goes ahead. `stillDue` is asked again right before the write.
 */
export async function writeUntypedReviewMarker(
  io: { gh: Pick<GitHubPort, 'run'>; warn: (message: string) => void; stillDue: () => boolean | Promise<boolean> },
  issue: StoryIssue & Pick<IssueFacts, 'labels' | 'parked'>,
): Promise<Performed | null> {
  // #1652: a parked story keeps its `needs-decision` marker.
  if (parkedDecision(issue) !== undefined) return null
  try {
    const live = await readLiveIssue(io.gh, issue.repo, issue.number)
    const write = live.state === 'open' ? planUntypedReviewWrite(live.body, live.comments, issue.marker) : null
    if (write === null) return { outcome: 'skipped', detail: 'story changed on GitHub' }
    if (!(await io.stillDue())) return { outcome: 'skipped', detail: 'untyped ending is no longer due' }
    for (const call of statusWriteCalls(issue.repo, issue.number, write)) await io.gh.run(call)
  } catch (error) {
    io.warn(`review marker failed for ${issue.repo}#${issue.number}: ${errorMessage(error)}`)
    return { outcome: 'failed', detail: `review marker not written: ${errorMessage(error)}` }
  }
  return null
}

/** The marker step of `settle-stalled` for a story: `needs-review` with the stalled-run reason, unless the story changed on GitHub since the snapshot. Null when the settle goes ahead. */
export async function writeStalledReviewMarker(
  io: { gh: Pick<GitHubPort, 'run'>; warn: (message: string) => void; stillDue: () => boolean | Promise<boolean> },
  issue: StoryIssue,
  thread: Parameters<typeof activeRun>[0] | undefined,
  threadId: string,
): Promise<Performed | null> {
  const run = thread && activeRun(thread)
  if (!run) return { outcome: 'skipped', detail: 'story or run is no longer available' }
  try {
    const live = await readLiveIssue(io.gh, issue.repo, issue.number)
    const marker = storyMarkerOf(live.body, live.comments.map((c) => c.body))
    const snapshot = issue.marker
    if (live.state !== 'open' || (marker.kind === 'valid' ? snapshot === null || marker.rawStatus !== snapshot.rawStatus || marker.reason !== snapshot.reason || marker.until !== snapshot.until || (marker.confirmedAt ?? null) !== snapshot.confirmedAt || JSON.stringify(marker.refs ?? []) !== JSON.stringify(snapshot.refs ?? []) : snapshot !== null || marker.kind !== 'missing')) return { outcome: 'skipped', detail: 'story changed on GitHub' }
    const reason = unrepliedRunReason(run.status, threadId)
    const text = statusCommentText(mergeMarker(marker, { status: 'needs-input', reason })).replace('"status":"needs-input"', '"status":"needs-review"').replace('Story status: needs-input', 'Story status: needs-review')
    if (!(await io.stillDue())) return { outcome: 'skipped', detail: 'unanswered run is no longer due' }
    for (const call of statusWriteCalls(issue.repo, issue.number, planTextWrite(live.comments, text))) await io.gh.run(call)
  } catch (error) {
    io.warn(`stalled review marker failed for ${issue.repo}#${issue.number}: ${errorMessage(error)}`)
    return { outcome: 'failed', detail: `review marker not written: ${errorMessage(error)}` }
  }
  return null
}
