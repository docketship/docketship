// reqts/approvals-reviewer-reply.md: the label write a reviewer's reply yields on a PR or story held by an `approvals:` gate, and the unread reply a held story's row shows. Pure: the hub passes the gates and the labels or comments.
import type { ApprovalGate } from './approvals.js'

/** The label that keeps the merge held for the owner once a reviewer has answered. */
const NEEDS_REVIEW_LABEL = 'needs-review'

export interface ReviewerReplyPlan {
  add: string[]
  remove: string[]
}

/** What a reply is written on: a PR (gates with stage `pr` or `both`) or a story issue (gates with stage `story` or `both`). */
export type ReplySubject = 'pr' | 'story'

const lower = (text: string): string => text.toLowerCase()

/** True when a gate of this stage applies to `subject`. */
const appliesTo = (gate: ApprovalGate, subject: ReplySubject): boolean => gate.stage === 'both' || gate.stage === subject

/**
 * The labels to write when `login` replied: add `needs-review`, remove each waiting label the subject carries that a gate of its stage maps to `login`.
 * Null when no such label is on the subject (a login in no gate, a gate with no `reviewer_labels`, or a label already removed). Login and label match in any case;
 * the removal names the label as the subject spells it. `subject` defaults to a PR; a story is read under the gates whose stage is `story` or `both`.
 */
export function reviewerReplyPlan(gates: readonly ApprovalGate[], login: string, labels: readonly string[], subject: ReplySubject = 'pr'): ReviewerReplyPlan | null {
  const remove: string[] = []
  for (const gate of gates) {
    if (!appliesTo(gate, subject)) continue
    for (const entry of gate.reviewerLabels ?? []) {
      if (lower(entry.login) !== lower(login)) continue
      const held = labels.find((label) => lower(label) === lower(entry.label))
      if (held !== undefined && !remove.includes(held)) remove.push(held)
    }
  }
  return remove.length === 0 ? null : { add: [NEEDS_REVIEW_LABEL], remove }
}

/** True when some PR-stage gate maps `login` to a label; the cheap test a hook runs before it reads anything. */
export function namesReviewer(gates: readonly ApprovalGate[], login: string): boolean {
  return gates.some((gate) => gate.stage !== 'story' && (gate.reviewerLabels ?? []).some((entry) => lower(entry.login) === lower(login)))
}

/** True when `login` is in the `reviewers` of any gate, whatever its stage. */
export function isGateReviewer(gates: readonly ApprovalGate[], login: string): boolean {
  return gates.some((gate) => gate.reviewers.some((reviewer) => lower(reviewer) === lower(login)))
}

/**
 * docketship#424: the gate reviewer's comment a story held by a status marker has not answered yet. `since` is the instant the marker was written; `comments` are the issue's newest comments.
 * The newest comment written after `since` decides: when a gate reviewer wrote it (and it is no bot), the reply is unread. A later comment by anyone else (the woken thread, the owner) means it was answered.
 * Null when `since` is absent (a hold with no stamp cannot be dated).
 */
export function unreadGateReply(gates: readonly ApprovalGate[], since: string | undefined, comments: ReadonlyArray<{ login: string | null; createdAt: string; isBot: boolean }>): { by: string; at: string } | null {
  if (since === undefined || gates.length === 0) return null
  const after = Date.parse(since)
  const newest = comments
    .filter((comment) => Date.parse(comment.createdAt) > after)
    .reduce<(typeof comments)[number] | null>((latest, comment) => (latest === null || Date.parse(comment.createdAt) > Date.parse(latest.createdAt) ? comment : latest), null)
  if (newest === null || newest.isBot || newest.login === null || !isGateReviewer(gates, newest.login)) return null
  return { by: newest.login, at: newest.createdAt }
}
