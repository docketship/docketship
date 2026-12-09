// reqts/reviewer-nudge-72h.md: the pure decision behind the `reviewer-nudge` rule. A PR that waited 72 hours on a requested reviewer gets one comment naming the reviewer. No I/O: the hub's github runner posts it.
import { onlyBlockers } from './blocker-hold.js'
import { withReadyChecks } from './checks.js'
import { isPromotionPr, mergeHoldListHolds } from './facts.js'
import type { PrSnapshot, RepoPolicy, Row } from './model.js'
import { processWaitOf } from './process-checks.js'

export const NUDGE_WAIT_MS = 72 * 60 * 60_000
const DAY_MS = 24 * 60 * 60_000

/** The product's own org: its PRs may get the comment on any install. Other orgs come from `ReviewerNudgeInput.orgs` (reqts/portable-loop.md O4: policy key `reviewer_nudge.orgs`). */
const PRODUCT_ORG = 'docketship'

export type ReviewerNudge =
  | { due: true; reviewers: string[]; /** The wait's start: the newest review request, else the newest ready-for-review event. */ since: string; waitedMs: number; text: string }
  | { due: false; reason: string }

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** `@a`, `@a and @b`, `@a, @b and @c`. */
const mention = (logins: readonly string[]): string => {
  const tagged = logins.map((login) => `@${login}`)
  return tagged.length <= 1 ? tagged.join('') : `${tagged.slice(0, -1).join(', ')} and ${tagged[tagged.length - 1]}`
}

/** The one sentence the hub posts: the reviewers, the whole days waited, and that the PR is ready for review. */
export function reviewerNudgeText(reviewers: readonly string[], waitedMs: number): string {
  const days = Math.floor(waitedMs / DAY_MS)
  return `${mention(reviewers)}, this PR has waited ${days} days for your review and is ready for it.`
}

/** True when the PR's repo belongs to the install's owner, the product's org, or one of `orgs` (compared in lowercase). */
export const ownedRepo = (repo: string, ownerLogin: string, orgs: readonly string[]): boolean => {
  const owner = repo.split('/')[0]?.toLowerCase() ?? ''
  return owner !== '' && (owner === ownerLogin.toLowerCase() || owner === PRODUCT_ORG || orgs.some((org) => org.toLowerCase() === owner))
}

/** A row waits on a person when its facts say the PR is ready for review, or red on failing checks that only a person can clear. */
function waitsOnPerson(facts: Row['state']['facts'], pr: PrSnapshot, policy: RepoPolicy): boolean {
  // docketship#4773: a PR held only by an open blocker waits on that issue, not on a reviewer.
  if (facts.kind === 'needs-review') return onlyBlockers(facts.holds) === null
  if (facts.kind === 'mergeable') return true
  return facts.kind === 'red' && processWaitOf(pr, facts.why, policy.fixSkipChecks) !== null
}

export interface ReviewerNudgeInput {
  pr: PrSnapshot
  /** The PR row's facts (`row.state.facts`). */
  facts: Row['state']['facts']
  /** The repo's resolved policy; absent: no policy, no comment. */
  policy: RepoPolicy | undefined
  /** The install's owner login (`currentOwner().login`); never mentioned. */
  ownerLogin: string
  /** Repo owners besides the install's owner and the product's org whose PRs may get the comment. Absent: none. */
  orgs?: readonly string[]
  now: Date
}

/** Whether `pr` has waited at least 72 hours on a requested reviewer and may be commented on, with the comment text when it is due. */
export function reviewerNudgeOf(input: ReviewerNudgeInput): ReviewerNudge {
  const { facts, policy, ownerLogin, now } = input
  const no = (reason: string): ReviewerNudge => ({ due: false, reason })
  if (policy === undefined) return no('the repo has no resolved policy')
  // docketship#4563: the PR reads through the repo's check tiers, so a failing batch context never hides a process check that waits on a person.
  const pr = withReadyChecks(input.pr, policy.checks)
  if (policy.risk !== 'low' || policy.autoMerge !== true) return no('the policy is not risk low with auto_merge on')
  if (policy.reviewerNudge === false) return no('reviewer_nudge is off for this repo')
  if (!ownedRepo(pr.repo, ownerLogin, input.orgs ?? [])) return no('the repo belongs to neither the owner nor a nudge org')
  if (pr.isDraft) return no('the PR is a draft')
  if (isPromotionPr(pr)) return no('the PR is a promotion PR')
  // CLAUDE.md "Public PRs and shared repos": a self-approved comment keeps the merge floors, so no comment on a PR with no CI or one the repo's merge_hold flags.
  // Story labels need the closing issues, which this pure check does not get; the title, body, head ref and path holds apply.
  if (pr.checks === 'none') return no('the PR has no CI') // tiered: pr came through withReadyChecks
  const held = mergeHoldListHolds(pr, policy.mergeHold, [])
  if (held.length > 0) return no(`the repo merge_hold flags the PR (${held.join(', ')})`)
  if (!waitsOnPerson(facts, pr, policy)) return no('the PR is not waiting on a person')
  const reviewers = (pr.requestedReviewers ?? []).filter((login) => !sameLogin(login, ownerLogin) && !sameLogin(login, pr.author ?? ''))
  if (reviewers.length === 0) return no('no requested reviewer other than the owner and the author')
  if (pr.reviewRequestedAt === undefined) return no('no review request time is known')
  const since = Date.parse(pr.reviewRequestedAt)
  if (!Number.isFinite(since)) return no('the review request time is not a date')
  const waitedMs = now.getTime() - since
  if (waitedMs < NUDGE_WAIT_MS) return no('the PR has waited under 72 hours')
  return { due: true, reviewers, since: pr.reviewRequestedAt, waitedMs, text: reviewerNudgeText(reviewers, waitedMs) }
}

/**
 * The PR subjects the github runner must read this pass although the row feed named none: a PR with a requested reviewer whose wait passed 72 hours and that holds no `reviewer-nudge` record. A clock opens the
 * 72 hours with no row change. One pass over the in-memory snapshot; the policy and the row's facts are read later, by `due()`.
 */
export function reviewerWaitSubjects(prs: readonly PrSnapshot[], automation: readonly { rule: string; threadId: string }[], now: Date): Set<string> {
  const out = new Set<string>()
  const waiting = prs.filter((pr) => !pr.isDraft && (pr.requestedReviewers?.length ?? 0) > 0 && pr.reviewRequestedAt !== undefined && now.getTime() - Date.parse(pr.reviewRequestedAt) >= NUDGE_WAIT_MS)
  if (waiting.length === 0) return out
  const spent = new Set(automation.filter((r) => r.rule === 'reviewer-nudge').map((r) => r.threadId))
  for (const pr of waiting) if (!spent.has(pr.key)) out.add(pr.key)
  return out
}
