// Row lifecycle (reqts/row-lifecycle.md §3.1, §4): facts derived from GitHub. Pure: no I/O, no clock; `now` is an argument.
import { deferredEnd } from '../../packages/core/src/story-rows.js'
import { evaluateApprovals } from './approvals.js'
import { attemptHoldOf } from './attempt-launch.js'
import { blockerHoldOf, unlistedBlockerOf } from './blocker-hold.js'
import { withReadyChecks } from './checks.js'
import { DONE_WHEN_CONTEXT, UNTRUSTED_BODY_VALUE } from './done-when-line.js'
import { draftFacts } from './draft-pr.js'
import { holdMatchText } from './hold-text.js'
import { closedStoriesDetail } from './epic-detail.js'
import { DEFAULT_REPO_POLICY, NO_STORIES_HEADING } from './model.js'
import { reviewOf } from './review-standard.js'
import type {
  LaunchRecord,
  Annotations, BranchFacts, BranchSnapshot, Disposition, EnvFacts, EnvSnapshot, GithubSnapshot, IssueFacts, IssueRef, IssueRefKey, MergeRefusalStamp, PolicySnapshot, PrFacts, PrSnapshot, RepoPolicy, RequiredCheckPr,
} from './model.js'

const DAY_MS = 86_400_000

export interface StoryFactsResult {
  disposition: Disposition;
  annotations: Annotations;
}

const openRefs = (refs: readonly IssueRef[]): IssueRefKey[] => refs.filter((r) => r.state === 'open' || r.state === 'unread').map((r) => r.ref)

const unique = (refs: readonly IssueRefKey[]): IssueRefKey[] => [...new Set(refs)]

function closedDisposition(issue: IssueFacts): Disposition | null {
  const marker = issue.marker
  // #685: the issue's state decides. A `done` or `dropped` marker on an open issue reads as a close only while the owner has review items to accept
  // (a PR merged, the marker written, the issue left open: the Needs you "closed-items" row). With none it is stale, as on a reopened epic.
  const markerClosed = (marker?.status === 'done' || marker?.status === 'dropped') && issue.reviewItems.length > 0
  if (!markerClosed && issue.state !== 'closed') return null
  const reason = issue.stateReason?.toUpperCase() ?? ''
  const dropped = marker?.status === 'dropped' || reason === 'NOT_PLANNED' || reason === 'DUPLICATE'
  return { kind: 'closed', how: dropped ? 'dropped' : 'done', reviewItems: issue.reviewItems }
}

/** A deferred marker holds until local midnight at the start of the day after `until`. A past or unparseable `until` falls through. */
function deferredDisposition(issue: IssueFacts, now: Date): Disposition | null {
  const marker = issue.marker
  if (marker?.status !== 'deferred' || marker.until === null) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(marker.until)) return null
  return now.getTime() < deferredEnd(marker.until) ? { kind: 'deferred', until: marker.until } : null
}

/** docketship#3490: the label event's actor and time, as the `on-hold` hold carries them; empty when the read carried no event. */
const holdStampOf = (issue: Pick<IssueFacts, 'heldBy'>): { by?: string | null; at?: string } => (issue.heldBy == null ? {} : { by: issue.heldBy.login, at: issue.heldBy.at })

/** docketship#3494: the status comment's author and time, as the `marker` hold carries them; empty when the read carried no stamp. */
const markerStampOf = (issue: Pick<IssueFacts, 'markerBy'>): { by?: string | null; at?: string } => (issue.markerBy === undefined ? {} : { by: issue.markerBy.login, at: issue.markerBy.at })

function holdDisposition(issue: IssueFacts): Disposition | null {
  if (issue.labels.includes('on-hold')) return { kind: 'held', why: { code: 'on-hold-label', ...holdStampOf(issue) } }
  const finding = issue.dataFindings[0]
  if (finding !== undefined) return { kind: 'held', why: { code: 'data', finding } }
  return null
}

/** A `blocked` marker: refs all non-open skip it, an open ref blocks, no refs reads as a hold. */
function blockedMarkerDisposition(issue: IssueFacts): Disposition | null {
  const marker = issue.marker
  if (marker?.status !== 'blocked') return null
  if (issue.kind === 'epic' && /^WAITING ON #children \(thread .+\)$/.test(marker.reason ?? '')) {
    // docketship#1941: a missing ## Stories heading does not hold the wait; (#4615) any other problem still does.
    const problems = issue.epicChildren?.problems.filter((problem) => problem !== NO_STORIES_HEADING)
    if (problems === undefined || problems.length > 0) return { kind: 'held', why: { code: 'marker', text: problems?.[0] ?? 'sub-issues not read' } }
    // Every child closed: the wait is over whatever refs the marker lists, so the epic falls through to verify.
    if (issue.children.length > 0 && issue.children.every((c) => c.state === 'closed')) return null
    const expected = new Set((marker.refs ?? []).map((ref) => ref.toLowerCase()))
    if (issue.children.length === 0 || issue.children.some((c) => !expected.has(c.ref.toLowerCase())) || expected.size !== issue.children.length) return { kind: 'held', why: { code: 'marker', text: 'epic children changed; reconfirm the wait' } }
    const open = issue.children.filter((c) => c.state !== 'closed').map((c) => c.ref)
    return open.length ? { kind: 'blocked', refs: open } : null
  }
  if (issue.markerRefs.length === 0) return { kind: 'held', why: { code: 'marker', text: marker.reason ?? '', ...markerStampOf(issue) } }
  const closeWait = /^WAITING ON (?:(?:[\w.-]+\/[\w.-]+)?#\d+|#children) \(thread .+\)$/.test(marker.reason ?? '')
  const open = closeWait ? issue.markerRefs.filter((r) => r.state !== 'closed').map((r) => r.ref) : openRefs(issue.markerRefs)
  return open.length > 0 ? { kind: 'blocked', refs: unique(open) } : null
}

function dependencyDisposition(issue: IssueFacts): Disposition | null {
  const open = unique(openRefs(issue.blockedBy))
  // docketship#4829: a blocker GitHub only counts blocks too, with no ref to name.
  return open.length > 0 || (issue.unlistedBlockers ?? 0) > 0 ? { kind: 'blocked', refs: open } : null
}

/** Stale applies only where the owner or the story's own work is the next move: ready, answer, blocked. */
function staleSince(disposition: Disposition, reference: string, limitMs: number, now: Date): Annotations['stale'] {
  const applies =
    disposition.kind === 'ready' || disposition.kind === 'blocked' || (disposition.kind === 'needs-owner' && disposition.need === 'answer')
  if (!applies) return null
  const age = now.getTime() - Date.parse(reference)
  return age > limitMs ? { since: reference } : null
}

/** PICKER-62: filed in the last 24 hours, not closed, and not held for a data finding (a malformed issue stays in Fix). */
const isNew = (issue: IssueFacts, disposition: Disposition, now: Date): boolean =>
  disposition.kind !== 'closed' && !(disposition.kind === 'held' && disposition.why.code === 'data') && now.getTime() - Date.parse(issue.createdAt) < DAY_MS

/** policy holds: a label-list entry (`approvalLabels`, a `holds` entry's labels) ending in `/*` matches any label with that prefix; any other entry matches exactly. */
function hasMatchingLabel(labels: readonly string[], entries: readonly string[]): boolean {
  return entries.some((entry) => (entry.endsWith('/*') ? labels.some((label) => label.startsWith(entry.slice(0, -1))) : labels.includes(entry)))
}

function epicDisposition(issue: IssueFacts, now: Date): Disposition {
  const early =
    closedDisposition(issue) ?? deferredDisposition(issue, now) ?? holdDisposition(issue) ?? blockedMarkerDisposition(issue) ?? dependencyDisposition(issue)
  if (early !== null) return early
  const marker = issue.marker
  if (marker?.status === 'needs-input') return { kind: 'needs-owner', need: 'answer', detail: marker.reason ?? 'needs input' }
  if (issue.labels.includes('proposed')) return { kind: 'needs-owner', need: 'activate', detail: 'proposed epic' }
  if (issue.children.length >= 1 && issue.children.every((c) => c.state === 'closed')) {
    return { kind: 'needs-owner', need: 'verify', detail: closedStoriesDetail(issue.children, issue.repo) }
  }
  return { kind: 'ready' }
}

export function epicFacts(issue: IssueFacts, policy: RepoPolicy, now: Date, lastEpicActivityAt: string | null): StoryFactsResult {
  const disposition = epicDisposition(issue, now)
  const reference = lastEpicActivityAt ?? issue.createdAt
  return { disposition, annotations: { stale: staleSince(disposition, reference, policy.epicStaleAfterMs, now), new: isNew(issue, disposition, now) } }
}

// --- PR facts ---

/** A missing, optional, unfinished, or ambiguous context cannot prove a repo-wide required failure. */
export function repoWideCheckFailures(prs: readonly RequiredCheckPr[]): string[] {
  if (prs.length < 2) return []
  const names = new Set(prs[0]!.checks.filter((c) => c.required && c.state === 'failure').map((c) => c.name))
  return [...names].filter((name) => prs.every((pr) => {
    const matches = pr.checks.filter((c) => c.name === name)
    return matches.length > 0 && matches.every((c) => c.required && c.state === 'failure')
  }))
}

// Python `fnmatch` semantics, except for a `**/` segment; core imports only ./model.js, and `packages/core/src/pr-rows.ts` holds its own copy.
function fnmatchRegex(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i)
    // docketship#4282: a whole `**/` segment covers zero or more directories.
    if (pattern.startsWith('**/', i) && (i === 0 || pattern.charAt(i - 1) === '/')) {
      out += '(?:[\\s\\S]*/)?'
      i += 2
    } else if (c === '*') out += '[\\s\\S]*'
    else if (c === '?') out += '[\\s\\S]'
    else if (c === '[') {
      let j = i + 1
      if (pattern.charAt(j) === '!') j++
      if (pattern.charAt(j) === ']') j++
      while (j < pattern.length && pattern.charAt(j) !== ']') j++
      if (j >= pattern.length) {
        out += '\\['
      } else {
        let body = pattern.slice(i + 1, j).replace(/\\/g, '\\\\')
        if (body.startsWith('!')) body = `^${body.slice(1)}`
        out += `[${body}]`
        i = j
      }
    } else out += c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

/**
 * docketship#197: each merge-hold glob and `hold` pattern, compiled once. The rows compute matches every glob against every changed file of every PR it scans; compiling one per file spent
 * 678 ms of a 15 s `hub-resource` profile. A pattern that does not compile holds null.
 */
const compiled = new Map<string, RegExp | null>()
function compiledOnce(key: string, build: () => RegExp): RegExp | null {
  let re = compiled.get(key)
  if (re === undefined) {
    try {
      re = build()
    } catch {
      re = null
    }
    compiled.set(key, re)
  }
  return re
}
const holdRegex = (pattern: string): RegExp | null => compiledOnce(`hold\0${pattern}`, () => new RegExp(pattern, 'i'))

export function matchesHoldGlob(path: string, pattern: string): boolean {
  return compiledOnce(`glob\0${pattern}`, () => fnmatchRegex(pattern))?.test(path) === true
}

/** docketship#2349: the hold an `ai-review` repo puts on a PR until its review thread's findings block clears the repo's standard at the PR's head sha. Null for any other `afterPr`. */
function aiReviewHold(pr: PrSnapshot, policy: RepoPolicy): string | null {
  if (policy.afterPr !== 'ai-review') return null
  const outcome = reviewOf(pr.review ?? null, policy.reviewStandard, pr.headSha)
  if (outcome.kind === 'reviewed') return null
  if (outcome.kind !== 'open') return 'ai review pending'
  return `ai review: ${outcome.open.length} finding${outcome.open.length === 1 ? '' : 's'} open (${policy.reviewStandard.required.join(', ')})`
}

/**
 * The reasons the repo's `merge_hold` lists (`hold`, `hold_paths`, `labels`) hold a PR: a path glob a changed file matches, a `hold` pattern the title, body or head ref matches,
 * a closing story's label. The label `needs-review`, the repo's risk, a promotion PR and a PR with no CI are other holds, which `holdsOf` adds.
 */
export function mergeHoldListHolds(pr: PrSnapshot, mergeHold: RepoPolicy['mergeHold'], closedIssues: readonly IssueFacts[]): string[] {
  const holds: string[] = []
  const { hold, holdPaths } = mergeHold
  // The fetch reads every page of the file list (docketship#4334); only a list it could not finish (a failed page read, or GitHub's 3000-file cap) cannot clear a path hold.
  if (holdPaths.length > 0 && pr.filesTruncated) holds.push('file list truncated')
  for (const glob of holdPaths) {
    if (pr.files.some((file) => matchesHoldGlob(file, glob))) holds.push(`touches ${glob}`)
  }
  // docketship#1685: the body's hygiene summary and URLs are not the author's words; title and head ref match as written.
  const text = [pr.title, holdMatchText(pr.body), pr.headRef].join('\n')
  for (const pattern of hold) {
    const re = holdRegex(pattern)
    // A malformed pattern fails closed; the registry owner fixes the pattern.
    if (re === null) holds.push(`invalid hold pattern: ${pattern}`)
    else if (re.test(text)) holds.push(`hold: ${pattern}`)
  }
  for (const label of mergeHold.labels) {
    if (closedIssues.some((issue) => issue.labels.includes(label))) holds.push(`story label ${label}`)
  }
  return holds
}

/**
 * docketship#4773: one hold for each open or unread `blocked_by` ref of an issue the PR closes. A blocker the same PR closes holds nothing: it closes only when this PR merges.
 * docketship#4829: the blockers GitHub only counts hold too, with one hold for each issue that has them. #4847: that hold names the issue it blocks.
 */
function blockerHolds(closedIssues: readonly IssueFacts[]): string[] {
  const closes = new Set(closedIssues.map((issue) => `${issue.repo}#${issue.number}`.toLowerCase()))
  const listed = unique(closedIssues.flatMap((issue) => openRefs(issue.blockedBy))).filter((ref) => !closes.has(ref.toLowerCase()))
  const unlisted = closedIssues.filter((issue) => (issue.unlistedBlockers ?? 0) > 0).map(unlistedBlockerOf)
  return [...listed, ...unlisted].map(blockerHoldOf)
}

/**
 * docketship#4857: why a PR whose closing stories are all closed keeps its card and is not closed as superseded; null when nothing keeps it. A merge hold, a review hold and an open question keep it,
 * as do a story not closed as completed, a promotion PR (its body names the stories it ships) and another person's PR. The repo's risk, a PR with no CI and an open `blocked_by` ref (`blockerHolds`) hold a merge alone, so they are not read.
 */
export function supersededHold(pr: PrSnapshot, closedIssues: readonly IssueFacts[], policy: RepoPolicy, attemptHold: string | null, ownerLogin: string): string | null {
  const unfinished = closedIssues.find((i) => i.state !== 'closed' || i.stateReason?.toLowerCase() !== 'completed')
  if (unfinished !== undefined) return `${unfinished.repo}#${unfinished.number} is not closed as completed`
  if (isPromotionPr(pr) || (policy.promotionBranch !== null && pr.baseRef === policy.promotionBranch)) return 'a promotion PR names the stories it ships'
  if (pr.author != null && pr.authorIsBot !== true && pr.author.toLowerCase() !== ownerLogin.toLowerCase()) return `${pr.author} opened the PR`
  if (pr.labels.includes('needs-decision') || closedIssues.some((i) => i.labels.includes('needs-decision') || (i.closedAsks?.length ?? 0) > 0)) return 'an open question'
  const holds = [
    ...(attemptHold === null ? [] : [attemptHold]),
    ...(pr.labels.includes('needs-review') ? ['needs-review label'] : []),
    ...(pr.reviewDecision === 'CHANGES_REQUESTED' ? ['changes requested'] : []),
    ...mergeHoldListHolds(pr, policy.mergeHold, closedIssues),
  ]
  return holds.length === 0 ? null : holds.join('; ')
}

/** reqts/approvals-policy.md: one hold for each `approvals` gate a PR matches, has not cleared and that blocks the merge. A repo with no `approvals` never reaches the evaluator. */
function approvalMergeHolds(pr: PrSnapshot, policy: RepoPolicy): string[] {
  if (policy.approvals === undefined || policy.approvals.length === 0) return []
  // No `waitingSince`, so no nudge is due and the clock argument is not read; the nudge comment is a separate rule.
  const verdict = evaluateApprovals(policy.approvals, { stage: 'pr', labels: pr.labels, paths: pr.files, approved: pr.reviewDecision === 'APPROVED' }, new Date(0), matchesHoldGlob)
  const holds = verdict.active.filter((a) => a.blocksMerge).map((a) => `awaiting ${a.waitingOn} approval`)
  // A file list GitHub did not finish cannot clear a path gate, as for `merge_hold.hold_paths`.
  if (pr.filesTruncated && policy.approvals.some((gate) => gate.paths.length > 0 && gate.blocksMerge)) holds.push('approval gates: file list truncated')
  return holds
}

/** `attemptHold`: `attemptHoldOf`'s reason for an attempt PR, or null. */
function holdsOf(pr: PrSnapshot, policy: RepoPolicy, closedIssues: IssueFacts[], attemptHold: string | null): string[] {
  const holds: string[] = []
  if (attemptHold !== null) holds.push(attemptHold)
  if (pr.labels.includes('needs-review')) holds.push('needs-review label')
  holds.push(...mergeHoldListHolds(pr, policy.mergeHold, closedIssues))
  holds.push(...approvalMergeHolds(pr, policy))
  if (policy.risk !== 'low') holds.push(`risk ${policy.risk}`)
  // docketship#2349: only a repo that sets a promotion branch holds a promotion. Pipecraft opens its promotion PR from `pipecraft-promote/develop-to-main-<version>`, so the head is not always `develop`.
  if (policy.promotionBranch !== null && pr.baseRef === policy.promotionBranch && (pr.headRef === 'develop' || pr.headRef.startsWith('pipecraft-promote/'))) holds.push(`develop -> ${policy.promotionBranch}`)
  // `afterPr: none` does not wait for CI, so a repo with none is not held for it.
  if (pr.checks === 'none' && policy.afterPr !== 'none') holds.push('no CI') // tiered: `pr` came through withReadyChecks ('none' reads the same under any tier)
  const review = aiReviewHold(pr, policy)
  if (review !== null) holds.push(review)
  holds.push(...blockerHolds(closedIssues))
  return holds
}

/** #818: whether the repo's merge policy lets this PR merge, whatever its checks say now. `holds` are `holdsOf`'s own reasons. */
export type MergeVerdict = { allowed: true } | { allowed: false; holds: string[] }

/**
 * A promotion PR into a production branch: `develop` into `main`, or a Pipecraft promotion head into anything but `develop` (`pipecraft-promote/develop-to-main-<version>`
 * into `main`; in a Pipecraft repo `pipecraft-promote/develop-to-prod-<version>` into `prod`). A promotion always needs the owner, so no automatic thread (Fix) runs on it.
 */
export function isPromotionPr(pr: Pick<PrSnapshot, 'baseRef' | 'headRef'>): boolean {
  return (pr.headRef.startsWith('pipecraft-promote/') && pr.baseRef !== 'develop') || (pr.baseRef === 'main' && pr.headRef === 'develop')
}

/** An open PR whose head branch another PR targets is that PR's stack parent, unless it is a promotion: every feature PR targets `develop`, the head of a develop -> main release PR (#68). */
export function isStackParent(pr: Pick<PrSnapshot, 'baseRef' | 'headRef'>): boolean {
  return !isPromotionPr(pr)
}

/** A head the owner marked reviewed skips every hold, as in `prFacts`. */

export function mergeVerdictOf(pr: PrSnapshot, closedIssues: IssueFacts[], policy: RepoPolicy, attemptHold: string | null = null): MergeVerdict {
  if (pr.reviewedSha !== null && pr.reviewedSha === pr.headSha) return { allowed: true }
  const holds = holdsOf(pr, policy, closedIssues, attemptHold)
  return holds.length === 0 ? { allowed: true } : { allowed: false, holds }
}

/** `mergeVerdictOf` for a PR in `github`, with the closed issues read as `deriveRows` reads them and the repo's policy from `policy` (the default policy for a repo it lacks). */
export function mergeVerdictIn(pr: PrSnapshot, github: Pick<GithubSnapshot, 'issues'>, policy: PolicySnapshot, launches: readonly LaunchRecord[]): MergeVerdict {
  const byKey = new Map(github.issues.map((i) => [i.key, i]))
  const closedIssues = pr.closes.flatMap((k) => byKey.get(k) ?? [])
  return mergeVerdictOf(pr, closedIssues, policy.repos[pr.repo.toLowerCase()] ?? DEFAULT_REPO_POLICY, attemptHoldOf(pr, launches))
}

/** The text after `Merge: ` in a thread's brief and PR wake; the ask-gate (`src/hooks/ask-gate.ts`) reads `allowed` and `held`. */
export const mergeVerdictText = (verdict: MergeVerdict): string => (verdict.allowed ? 'allowed' : `held (${verdict.holds.join('; ')})`)

/** docketship#1459: how long a commit status may stay PENDING, with no check run beside it, before the PR reads red instead of `checking`. */
export const STALE_PENDING_STATUS_MS = 60 * 60 * 1000

/**
 * The pending commit status that has outlived {@link STALE_PENDING_STATUS_MS}, for a PR whose rollup is pending on it; null otherwise (an unparseable `since` reads as not stale).
 * docketship#393: a `docketship/done-when` status whose description starts `untrusted body` is a done-check refusal, pending on purpose so no Fix thread starts; it never reads stale.
 */
function staleStatusOf(pr: PrSnapshot, now: Date): { name: string; since: string; description?: string } | null {
  if (pr.checks !== 'pending' || pr.pendingStatus === undefined) return null // tiered: `pr` came through withReadyChecks
  if (pr.pendingStatus.name === DONE_WHEN_CONTEXT && pr.pendingStatus.description?.startsWith(UNTRUSTED_BODY_VALUE) === true) return null
  const since = Date.parse(pr.pendingStatus.since)
  return Number.isNaN(since) || now.getTime() - since <= STALE_PENDING_STATUS_MS ? null : pr.pendingStatus
}

/** docketship#1605: the open PR of the same repo whose head branch is `pr`'s base, or undefined when `pr` targets a branch no open PR owns. */
export function openBaseOf(pr: PrSnapshot, prs: readonly PrSnapshot[]): PrSnapshot | undefined {
  return prs.find((p) => p.repo === pr.repo && p.key !== pr.key && p.headRef === pr.baseRef && isStackParent(p))
}

/** docketship#3488: the failing checks with their first output line, and the base a conflict names. packages/core/src/pr-rows.ts keeps its own copy. */
function redDetail(pr: PrSnapshot, why: ReadonlyArray<string>): Pick<Extract<PrFacts, { kind: 'red' }>, 'failing' | 'base'> {
  const failing = (pr.failingChecks ?? []).map((c) => ({ name: c.name, line: c.name === DONE_WHEN_CONTEXT ? (pr.doneWhenLine ?? null) : null }))
  return { ...(why.includes('checks') && failing.length > 0 ? { failing } : {}), ...(why.includes('conflict') ? { base: pr.baseRef } : {}) }
}

/**
 * PR order: closing-closed, draft, red, checking, reviewed, needs-review, auto, mergeable. The snapshot holds open PRs only, so `closed` is never returned.
 * docketship#1146: `mergeRefusal` is the reason a terminal merge refusal recorded for this head sha, which reads as one more hold.
 * docketship#1605: `stackedOn` is {@link openBaseOf}'s result, carried on a red PR.
 * docketship#3490: `refusal` is the sha and tries behind `mergeRefusal`; a `needs-review` PR carries it beside the hold.
 * docketship#3983: `queueEjected` is true when a `heal:queue-ejected` record names this head sha; the PR reads red with that reason.
 * docketship#4082: `laneHold` is why the merge lane lands nothing in this repo now (`laneHoldOf`, src/core/merge-pause.ts); an `auto` PR carries it as `held`.
 * docketship#4101: `attemptHold` is `attemptHoldOf`'s reason for an attempt PR, which reads as one more hold.
 * docketship#4085: `batchFailed` is true when a `heal:batch-failed` record names this head sha: a bisect of a failed merge batch blamed the PR, which reads red with the reason `batch-failed`.
 */
export function prFacts(snapshot: PrSnapshot, closedIssues: IssueFacts[], policy: RepoPolicy, now: Date, mergeRefusal: string | null = null, stackedOn: number | null = null, refusal: MergeRefusalStamp | null = null, queueEjected = false, laneHold: string | null = null, attemptHold: string | null = null, batchFailed = false): PrFacts {
  // docketship#4081: with `checks.ready` set, the head's checks are the ready contexts alone; every read below sees that verdict.
  const pr = withReadyChecks(snapshot, policy.checks)
  // docketship#1937: a closing issue missing from the snapshot reads as unknown, so the PR keeps its state.
  if (pr.closes.length > 0 && closedIssues.length === pr.closes.length && closedIssues.every((issue) => issue.state === 'closed')) return { kind: 'closing-closed', closed: closedIssues.map((issue) => ({ ref: `${issue.repo}#${issue.number}`, reason: issue.stateReason, at: issue.closedAt })) }
  if (pr.isDraft) return draftFacts(pr, policy, now)
  const why: Array<'checks' | 'stale-status' | 'conflict' | 'changes-requested' | 'queue-ejected' | 'batch-failed'> = []
  // docketship#2349: `afterPr: none` does not wait for CI, so running or failing checks read as neither `checking` nor red.
  const waitsForChecks = policy.afterPr !== 'none'
  if (waitsForChecks && pr.checks === 'failure') why.push('checks') // tiered: `pr` came through withReadyChecks
  const staleStatus = waitsForChecks ? staleStatusOf(pr, now) : null
  if (staleStatus !== null) why.push('stale-status')
  if (pr.mergeable === 'CONFLICTING') why.push('conflict')
  if (pr.reviewDecision === 'CHANGES_REQUESTED') why.push('changes-requested')
  // docketship#3983: a `heal:queue-ejected` record at this head sha. A push gives a new sha, which has no record; a PR holding a queue entry now reads queued instead.
  if (queueEjected && pr.inMergeQueue !== true) why.push('queue-ejected')
  // docketship#4085: a `heal:batch-failed` record at this head sha. A push gives a new sha, which has no record and reads green again.
  if (batchFailed) why.push('batch-failed')
  if (why.length > 0) return { kind: 'red', why, ...(staleStatus === null ? {} : { staleStatus }), ...(stackedOn === null ? {} : { stackedOn }), ...redDetail(pr, why) }
  // UNKNOWN means GitHub has not computed mergeability yet, so the PR cannot read auto.
  if (waitsForChecks && pr.checks === 'pending') return { kind: 'checking' } // tiered: `pr` came through withReadyChecks
  // docketship#3247: the hub asks GitHub to compute it (`producer/pr-graph/fetch.ts`); a PR still UNKNOWN waits on that, not on CI.
  if (pr.mergeable === 'UNKNOWN') return { kind: 'checking', uncomputed: true }
  // reqts/merge-queue-enqueue.md: after the red and checking tests, so a PR the queue dropped for a conflict or red checks reads red again.
  if (pr.inMergeQueue === true) return { kind: 'mergeable', queued: true }
  if (pr.reviewedSha !== null && pr.reviewedSha === pr.headSha) return { kind: 'mergeable' }
  const own = holdsOf(pr, policy, closedIssues, attemptHold)
  const holds = mergeRefusal === null ? own : [...own, mergeRefusal]
  if (holds.length > 0) return { kind: 'needs-review', holds, ...(mergeRefusal === null || refusal === null ? {} : { refusal }) }
  if (!policy.autoMerge) return { kind: 'mergeable' }
  const opened = Date.parse(pr.createdAt)
  if (Number.isNaN(opened)) return { kind: 'mergeable' }
  // The row stays `auto` after `mergesAt`: the auto-merge rule (core/automation.ts) fires on `auto` once the instant passes.
  // docketship#4082: a paused or frozen lane keeps the row `auto` (the PR is otherwise ready) and names the hold, so the row reads `paused: <reason>` until the lane is resumed.
  return { kind: 'auto', mergesAt: new Date(opened + policy.autoMergeWindowMs).toISOString(), ...(laneHold === null ? {} : { held: laneHold }) }
}

/** docketship#425: a branch whose last commit is older than this reads as abandoned and gets no row. */
export const BRANCH_NO_PR_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

/** docketship#425: a pushed branch's facts, or `null` when its last commit is older than `BRANCH_NO_PR_MAX_AGE_MS` (or has no readable time). */
export function branchFacts(branch: BranchSnapshot, nowMs: number): BranchFacts | null {
  const pushed = Date.parse(branch.lastCommitAt);
  if (Number.isNaN(pushed) || nowMs - pushed > BRANCH_NO_PR_MAX_AGE_MS) return null;
  return { kind: 'branch-no-pr', author: branch.author, commits: branch.ahead, lastPushAt: branch.lastCommitAt };
}

export function envFacts(env: EnvSnapshot): EnvFacts | null {
  return env.checks === 'failure' ? { kind: 'env-red', branch: env.branch, sha: env.sha } : null // env read: a branch's checks, not a PR head
}

/** How GitHub closed a closed issue: `completed`, `not planned` (also a duplicate), or null when it recorded no reason. */
export function closedAsOf(issue: Pick<IssueFacts, 'stateReason'>): 'completed' | 'not planned' | null {
  const reason = issue.stateReason?.toUpperCase();
  if (reason === 'COMPLETED') return 'completed';
  return reason === 'NOT_PLANNED' || reason === 'DUPLICATE' ? 'not planned' : null;
}

/**
 * docketship#1873: why a story whose thread said it was done stays with the owner instead of closing, or `null` when nothing holds it.
 * A `needs-decision` label with no parked question already keeps the row out of `done-claimed`. A started story drops the approve need
 * (`agent-in-progress` counts as approved), so the checks here cover what that derivation does not read: an `owner:` Done-when item,
 * a policy approval label (`risk/security` and the like), a story risk of `high`, a `merge_hold` label, and a `merge_hold.hold` title match.
 * The epic close (docketship hub-close-finished-epics) reads the same holds for an epic, worded for `the epic`.
 */
export function closeHold(issue: IssueFacts, policy: RepoPolicy): string | null {
  const noun = issue.kind;
  if ((issue.openOwnerItems ?? 0) > 0) return `the ${noun} has an unaccepted owner: Done-when item`;
  if (policy.risk === 'high') return `the ${noun} scope risk is high`;
  const approval = issue.labels.filter((l) => l !== 'needs-decision').find((l) => hasMatchingLabel([l], policy.approvalLabels));
  if (approval !== undefined) return `the ${noun} carries the approval label ${approval}`;
  const label = policy.mergeHold.labels.find((l) => issue.labels.includes(l));
  if (label !== undefined) return `the ${noun} carries the merge_hold label ${label}`;
  for (const pattern of policy.mergeHold.hold) {
    const re = holdRegex(pattern);
    if (re === null) return `invalid merge_hold pattern ${pattern}`;
    if (re.test(issue.title)) return `the ${noun} title matches the merge_hold pattern ${pattern}`;
  }
  return null;
}

/** STL-13: the stale and new annotations of a story whose `disposition` is already decided (the derive decides it once, from the STORY_ROWS table). */
export function storyAnnotations(issue: IssueFacts, disposition: Disposition, policy: RepoPolicy, now: Date): Annotations {
  const reference = issue.marker?.confirmedAt ?? issue.createdAt
  // docketship#5276: a `standing` issue never closes and has nothing to build, so a reconfirm every `stale_after` asks for work that does not exist.
  const stale = issue.labels.includes(STANDING_LABEL) ? null : staleSince(disposition, reference, policy.staleAfterMs, now)
  return { stale, new: isNew(issue, disposition, now) }
}

/** The label of a never-closing issue such as the audit digest (#900); the stale clock skips it. */
export const STANDING_LABEL = 'standing'
