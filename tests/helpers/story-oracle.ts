// The story oracle (docketship#2035, STL-13): `storyDisposition`'s decision written as a chain of helpers, kept for the tests that need a story's disposition and for tests/unit/story-table/story-equivalence.test.ts, which holds the STORY_ROWS table to it. Production decides from the table (`evaluateStory`); nothing under src/ or packages/ calls this file.
import { deferredEnd } from '../../packages/core/src/story-rows.js'
import { evaluateApprovals } from '../../src/core/approvals.js'
import { matchesHoldGlob, storyAnnotations, type StoryFactsResult } from '../../src/core/facts.js'
import { ownerInputsGate } from '../../src/core/owner-inputs.js'
import { unreadGateReply } from '../../src/core/reviewer-reply.js'
import { heldForUntrustedAuthor, trustedAuthorsOf } from '../../src/core/trust.js'
import { NO_STORIES_HEADING, UNDELIVERED_WAKE_REASON } from '../../src/core/model.js'
import type { Disposition, IssueFacts, IssueRef, IssueRefKey, RepoPolicy } from '../../src/core/model.js'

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

/** policy holds: the first policy hold whose label the story carries and whose `unless` label it lacks. A story only; an epic is never held this way. */
function externalHoldDisposition(issue: IssueFacts, policy: RepoPolicy, now: Date): Disposition | null {
  const hold = policy.holds.find((h) => hasMatchingLabel(issue.labels, h.labels) && (h.unless === null || !issue.labels.includes(h.unless)))
  if (hold === undefined) return approvalStartHold(issue, policy, now)
  return { kind: 'held', why: { code: 'external', text: hold.waitingOn, ...(issue.closingPrs.length > 0 ? { prs: issue.closingPrs } : {}) } }
}

/** reqts/approvals-policy.md: a story that matches an `approvals` gate which blocks the start waits on that group until the gate clears. A repo with no `approvals` never reaches the evaluator. */
function approvalStartHold(issue: IssueFacts, policy: RepoPolicy, now: Date): Disposition | null {
  if (policy.approvals === undefined || policy.approvals.length === 0) return null
  const approved = issue.labels.includes('approved') || issue.labels.includes('agent-in-progress')
  const verdict = evaluateApprovals(policy.approvals, { stage: 'story', labels: issue.labels, paths: [], approved }, now, matchesHoldGlob)
  if (!verdict.blocksStart) return null
  return { kind: 'held', why: { code: 'external', text: verdict.waitingOn.join(', '), ...(issue.closingPrs.length > 0 ? { prs: issue.closingPrs } : {}) } }
}

/** docketship#3289: a story whose author is not the owner, a collaborator or a `trusted_authors` login is held until a trusted actor adds `approved`. A story only. */
function untrustedAuthorDisposition(issue: IssueFacts, policy: RepoPolicy): Disposition | null {
  if (!heldForUntrustedAuthor(issue, trustedAuthorsOf(policy))) return null
  return { kind: 'held', why: { code: 'untrusted-author', login: issue.author?.login ?? null } }
}

/** A `blocked` marker: refs all non-open skip it, an open ref blocks, no refs reads as a hold. */
function blockedMarkerDisposition(issue: IssueFacts, policy: RepoPolicy): Disposition | null {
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
  if (issue.markerRefs.length === 0) {
    const reply = unreadGateReply(policy.approvals ?? [], issue.markerBy?.at, issue.recentComments ?? [])
    return { kind: 'held', why: { code: 'marker', text: marker.reason ?? '', ...markerStampOf(issue), ...(reply === null ? {} : { reply }) } }
  }
  const closeWait = /^WAITING ON (?:(?:[\w.-]+\/[\w.-]+)?#\d+|#children) \(thread .+\)$/.test(marker.reason ?? '')
  const open = closeWait ? issue.markerRefs.filter((r) => r.state !== 'closed').map((r) => r.ref) : openRefs(issue.markerRefs)
  return open.length > 0 ? { kind: 'blocked', refs: unique(open) } : null
}

function dependencyDisposition(issue: IssueFacts): Disposition | null {
  const open = unique(openRefs(issue.blockedBy))
  // docketship#4829: a blocker GitHub only counts blocks too, with no ref to name.
  return open.length > 0 || (issue.unlistedBlockers ?? 0) > 0 ? { kind: 'blocked', refs: open } : null
}

function answerDetail(issue: IssueFacts): string | null {
  const marker = issue.marker
  const asking = marker?.status === 'needs-input' && marker.rawStatus !== 'needs-review'
  // policy holds: the `needs-decision` label (the autostart thread's park signal) is an open question even when no bullet explains it.
  const labelled = issue.labels.includes('needs-decision')
  if (!asking && !labelled && issue.parked.length === 0 && issue.questions.length === 0) return null
  return (asking ? marker.reason : null) ?? issue.parked[0] ?? issue.questions[0] ?? (labelled ? 'needs-decision label' : 'needs input')
}

/** policy holds: a label-list entry (`approvalLabels`, a `holds` entry's labels) ending in `/*` matches any label with that prefix; any other entry matches exactly. */
function hasMatchingLabel(labels: readonly string[], entries: readonly string[]): boolean {
  return entries.some((entry) => (entry.endsWith('/*') ? labels.some((label) => label.startsWith(entry.slice(0, -1))) : labels.includes(entry)))
}

function storyDisposition(issue: IssueFacts, policy: RepoPolicy, now: Date): Disposition {
  const early =
    closedDisposition(issue) ?? deferredDisposition(issue, now) ?? untrustedAuthorDisposition(issue, policy) ?? externalHoldDisposition(issue, policy, now) ?? holdDisposition(issue) ?? blockedMarkerDisposition(issue, policy) ?? dependencyDisposition(issue) ?? ownerInputsGate(issue)
  if (early !== null) return early
  const wakeRecovery = issue.marker?.status === 'ready' && issue.marker.reason === UNDELIVERED_WAKE_REASON
  // A `needs-decision` story with an open closing PR asks its decision: the Fix scan holds that PR's Fix on the label (`storyHold`, src/launch/autostart.ts), so in-review would leave nobody asking.
  const decision = issue.closingPrs.length > 0 && issue.labels.includes('needs-decision') ? answerDetail(issue) : null
  if (decision !== null) return { kind: 'needs-owner', need: 'answer', detail: decision }
  if (issue.closingPrs.length > 0 && !wakeRecovery) return { kind: 'in-review', prs: issue.closingPrs }
  // The claim swap (`agent-ready` to `agent-in-progress`) can drop `approved` in the same second (#723); a claimed story was already approved.
  const approved = issue.labels.includes('approved') || issue.labels.includes('agent-in-progress')
  // docketship#1689: `needs-decision` plus a Parked entry or open question is a thread's question, so it reads as an answer; any other approval label still reads approve.
  const parkedQuestion = issue.labels.includes('needs-decision') && (issue.parked.length > 0 || issue.questions.length > 0)
  const approvalLabelled = hasMatchingLabel(parkedQuestion ? issue.labels.filter((label) => label !== 'needs-decision') : issue.labels, policy.approvalLabels)
  if ((policy.storyDefault === 'proposed' || approvalLabelled) && !approved) return { kind: 'needs-owner', need: 'approve', detail: 'approve?', ...(issue.askFacts === undefined ? {} : { story: issue.askFacts }) }
  const answer = answerDetail(issue)
  if (answer !== null) return { kind: 'needs-owner', need: 'answer', detail: answer }
  if (issue.marker?.rawStatus === 'needs-review' || issue.labels.includes('needs-review')) {
    return { kind: 'needs-owner', need: 'review', detail: issue.marker?.reason ?? 'needs review' }
  }
  // #952: a defect has no fix until its repro comment exists; the repro thread needs no Done when, so this row sits before Define.
  if (issue.labels.includes('defect') && issue.reproPosted !== true) return { kind: 'needs-owner', need: 'repro', detail: 'no failing test posted yet' }
  if (!issue.hasDoneWhen || issue.lint.length > 0) {
    return { kind: 'needs-owner', need: 'define', detail: issue.lint[0] ?? 'no ## Done when section' }
  }
  if (issue.marker?.status === 'active') return { kind: 'needs-owner', need: 'stopped', detail: 'marked active, no live thread' }
  return { kind: 'ready' }
}


/** The oracle: `storyDisposition`'s decision with its annotations. */
export function storyFacts(issue: IssueFacts, policy: RepoPolicy, now: Date): StoryFactsResult {
  const disposition = storyDisposition(issue, policy, now)
  return { disposition, annotations: storyAnnotations(issue, disposition, policy, now) }
}
