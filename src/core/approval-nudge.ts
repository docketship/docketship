// reqts/approvals-policy.md ("Nudge"): the pure decision behind the `approval-nudge` rule. An open PR or story held on an uncleared `approvals:` gate past the gate's `nudge_after` gets one comment per gate and window naming the gate's reviewers. No I/O: the hub's github runner posts it.
import { evaluateApprovals, type ApprovalGate } from './approvals.js'
import { matchesHoldGlob } from './facts.js'
import type { IssueFacts, PrSnapshot, RepoPolicy } from './model.js'
import { ownedRepo } from './reviewer-nudge.js'

/** One gate's comment: `window` is the head sha of a PR, `story` for a story. Together `${gate}@${window}` is the `approval-nudge` record's key. */
export interface ApprovalNudge { gate: string; window: string; text: string }

/** The record key that caps a gate's comment at one per window. */
export const approvalNudgeKey = (nudge: Pick<ApprovalNudge, 'gate' | 'window'>): string => `${nudge.gate}@${nudge.window}`

/** True when the gate can ever nudge: a `nudge_after` and a reviewer to name. */
const nudges = (gate: ApprovalGate): boolean => gate.nudgeAfterMs !== null && gate.reviewers.length > 0

/** True when `policy` holds an approvals gate that nudges; a repo without one never reaches the evaluator. */
const hasNudgeGate = (policy: RepoPolicy | undefined): boolean => policy?.approvals?.some(nudges) === true

/** Pure: the nudges due on one PR now. The wait starts when the PR opened (`createdAt`); a draft PR has no wait. */
export function approvalNudgesOfPr(pr: PrSnapshot, policy: RepoPolicy | undefined, ownerLogin: string, now: Date): ApprovalNudge[] {
  if (policy?.approvals === undefined || !hasNudgeGate(policy) || pr.isDraft || pr.headSha === null || !ownedRepo(pr.repo, ownerLogin, [])) return []
  const subject = { stage: 'pr' as const, labels: pr.labels, paths: pr.files, approved: pr.reviewDecision === 'APPROVED', waitingSince: pr.createdAt }
  return dueOf(evaluateApprovals(policy.approvals.filter(nudges), subject, now, matchesHoldGlob).active, pr.headSha)
}

/** Pure: the nudges due on one open story now. The wait starts when the issue was filed (`createdAt`). A story carries no changed files, so only label gates match. */
export function approvalNudgesOfStory(issue: IssueFacts, policy: RepoPolicy | undefined, ownerLogin: string, now: Date): ApprovalNudge[] {
  if (policy?.approvals === undefined || !hasNudgeGate(policy) || issue.kind !== 'story' || issue.state !== 'open' || !ownedRepo(issue.repo, ownerLogin, [])) return []
  const approved = issue.labels.includes('approved') || issue.labels.includes('agent-in-progress')
  const subject = { stage: 'story' as const, labels: issue.labels, paths: [], approved, waitingSince: issue.createdAt }
  return dueOf(evaluateApprovals(policy.approvals.filter(nudges), subject, now, () => false).active, 'story')
}

function dueOf(active: ReturnType<typeof evaluateApprovals>['active'], window: string): ApprovalNudge[] {
  return active.flatMap((gate) => (gate.nudgeDue && gate.nudgeText !== null ? [{ gate: gate.id, window, text: gate.nudgeText }] : []))
}

/**
 * The PR and story subjects the github runner must read this pass although the row feed named none: an open PR or story held on a nudging gate whose wait passed `nudge_after`, with no `approval-nudge` record for it.
 * A clock opens the wait with no row change. One pass over the in-memory snapshot; the row's facts are read later, by `due()`.
 */
export function approvalWaitSubjects(prs: readonly PrSnapshot[], issues: readonly IssueFacts[], policyOf: (repo: string) => RepoPolicy | undefined, automation: readonly { rule: string; threadId: string; key?: string | null }[], ownerLogin: string, now: Date): Set<string> {
  const spent = new Set(automation.filter((r) => r.rule === 'approval-nudge').map((r) => `${r.threadId}|${r.key ?? ''}`))
  const out = new Set<string>()
  for (const pr of prs) {
    const open = approvalNudgesOfPr(pr, policyOf(pr.repo), ownerLogin, now).filter((n) => !spent.has(`${pr.key}|${approvalNudgeKey(n)}`))
    if (open.length > 0) out.add(pr.key)
  }
  for (const issue of issues) {
    const open = approvalNudgesOfStory(issue, policyOf(issue.repo), ownerLogin, now).filter((n) => !spent.has(`${issue.key}|${approvalNudgeKey(n)}`))
    if (open.length > 0) out.add(issue.key)
  }
  return out
}
