// reqts/approvals-reviewer-reply.md: the label write a reviewer's reply yields on a PR held by an `approvals:` gate. Pure: the hub passes the gates and the PR's labels.
import type { ApprovalGate } from './approvals.js'
import { isLiveRun, type Report, type ThreadFacts } from './model.js'
import { activeRun, classifyEnding } from './work.js'

/** The label that keeps the merge held for the owner once a reviewer has answered. */
const NEEDS_REVIEW_LABEL = 'needs-review'

export interface ReviewerReplyPlan {
  add: string[]
  remove: string[]
}

const lower = (text: string): string => text.toLowerCase()

/**
 * The labels to write on a PR when `login` replied: add `needs-review`, remove each waiting label the PR carries that a PR-stage gate maps to `login`.
 * Null when no such label is on the PR (a login in no gate, a gate with no `reviewer_labels`, or a label already removed). Login and label match in any case;
 * the removal names the label as the PR spells it.
 */
export function reviewerReplyPlan(gates: readonly ApprovalGate[], login: string, prLabels: readonly string[]): ReviewerReplyPlan | null {
  const remove: string[] = []
  for (const gate of gates) {
    if (gate.stage === 'story') continue
    for (const entry of gate.reviewerLabels ?? []) {
      if (lower(entry.login) !== lower(login)) continue
      const held = prLabels.find((label) => lower(label) === lower(entry.label))
      if (held !== undefined && !remove.includes(held)) remove.push(held)
    }
  }
  return remove.length === 0 ? null : { add: [NEEDS_REVIEW_LABEL], remove }
}

/** True when some PR-stage gate maps `login` to a label; the cheap test a hook runs before it reads anything. */
export function namesReviewer(gates: readonly ApprovalGate[], login: string): boolean {
  return gates.some((gate) => gate.stage !== 'story' && (gate.reviewerLabels ?? []).some((entry) => lower(entry.login) === lower(login)))
}

/**
 * The login an ended thread waits on (`WAITING ON PERSON @<login>`, or a `docketship_report` with `waitsOn`); null while a run is live or when the ending is no person wait.
 * `report` is the story's typed report, which wins over the prose as it does for the row.
 */
export function personWaitLogin(thread: ThreadFacts, report: Report | null | undefined, repo: string): string | null {
  if (thread.runs.some((run) => isLiveRun(run.status))) return null
  const ending = classifyEnding(thread, activeRun(thread), { nudgeCapReached: false, report: report ?? null, repo })
  return ending.kind === 'waiting-on' && ending.wait.kind === 'person' ? ending.wait.login : null
}
