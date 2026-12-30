import { z } from 'zod'
import { DEFAULT_FIX_SKIP_CHECKS } from '../core/process-checks.js'
import { ApprovalsSchema, JourneysPolicySchema } from './approvals.js'
import { AnswerPassSchema } from './owner-only.js'
import { RecurringSchema } from './recurring-entry.js'

const Duration = z.string().regex(/^[1-9]\d*[dh]$/, 'must be <n>d or <n>h')
const Minutes = z.string().regex(/^[1-9]\d*m$/, 'must be <n>m')

/** CONFIG-1 (#148): the repo-policy keys the layers can set. `projects.json` carries the same names today. */
export const PolicySchema = z
  .object({
    risk: z.enum(['low', 'some', 'high']),
    auto_merge: z.boolean(),
    scope_risk: z.object({ story: z.enum(['low', 'some', 'high']).optional() }),
    merge_hold: z.object({ hold: z.array(z.string()).default([]), hold_paths: z.array(z.string()).default([]), labels: z.array(z.string()).default([]) }),
    story_default: z.enum(['active', 'proposed']),
    tracker: z.string().min(1),
    /** INBOX-5: how long a ready, needs-input or blocked story may go unconfirmed before it reads `stale`. */
    stale_after: Duration,
    /** INBOX-9: how long an active epic may go without progress before it reads `stale`. */
    epic_stale_after: Duration,
    /** INBOX-1: how long a running thread may go quiet before it reads `likely stalled`. */
    stall_limit: Minutes,
    /** docketship#1146: how long an auto-merge PR waits after it opens. `0` merges as soon as checks pass. */
    merge_window: z.string().regex(/^(0|[1-9]\d*[dh])$/, 'must be 0, <n>d or <n>h'),
    /** docketship#724: the bridge starts eligible stories itself, up to `max` running threads in this repo. `labels` (default `approved`) must all sit on the issue. Unset: off. docketship#3833: `pr_backlog_max`, when set, holds new story starts while the repo has more open story PRs than that (Fix launches go on); unset: no limit. */
    autostart: z.object({ max: z.number().int().positive(), labels: z.array(z.string().min(1)).optional(), pr_backlog_max: z.number().int().positive().optional() }).strict(),
    /** policy holds: a story carrying one of these labels waits for approval even when `story_default` is `active`. An entry ending in `/*` matches any label with that prefix; others match exactly. */
    approval_labels: z.array(z.string().min(1)),
    /** policy holds: a story carrying any of `labels` and not `unless` waits on `waiting_on` (an outside reviewer) and never starts. Absent: none. */
    /** #1001: read from the repo's override file only (the merger), so it is not in `POLICY_KEYS`. The method `gh pr merge` uses (squash, merge or rebase), by the PR's base branch. A base branch not listed squashes. */
    merge_method: z.record(z.string().min(1), z.enum(['merge', 'squash', 'rebase'])),
    /** docketship#2700: the kinds of question the answer pass never answers, so they reach the owner. A kind name (`secret`, `service-restart`, `network-outage`, `owner-done-when`, `epic-closure`, `production-merge`, `spend`) or a phrase matched in the question. Replaces the default list. */
    answer_pass: AnswerPassSchema,
    /** docketship#3289: logins trusted beside the repo owner and the GitHub associations OWNER, MEMBER and COLLABORATOR. A story filed by anyone else is held until a trusted login adds `approved`. */
    trusted_authors: z.array(z.string().min(1)),
    holds: z.array(z.object({ labels: z.array(z.string().min(1)).min(1), unless: z.string().min(1).optional(), waiting_on: z.string().min(1) }).strict()),
    /** docketship#2349: what the loop waits for after a PR opens: CI (`checks`, the default), CI then a review thread (`ai-review`), or nothing (`none`). */
    after_pr: z.enum(['checks', 'ai-review', 'none']),
    /** docketship#2349: for `after_pr: ai-review`, the review procedure and the finding levels that must be resolved. MoSCoW takes `M`, `M,S` (default) or `M,S,C`; another procedure names its own severities. `required` is an array or a comma-separated string. */
    review_standard: z.object({ procedure: z.string().min(1).optional(), required: z.union([z.array(z.string().min(1)), z.string().min(1)]).optional() }).strict(),
    /** docketship#2349: the branch a promotion PR merges into (`main` for a Pipecraft repo). The develop-to-promotion-branch hold applies only when this is set. */
    promotion_branch: z.string().min(1),
    /** reqts/fix-skips-process-checks.md: `skip_checks` names the failing checks a Fix thread cannot clear (a label or a comment a person adds). A red head whose failing checks are all listed gets no Fix. `[]` turns the skip off. */
    fix: z.object({ skip_checks: z.array(z.string().min(1)) }).strict(),
    /** reqts/reviewer-nudge-72h.md: `false` stops the hub's one 72-hour reminder comment on a PR that waits on a requested reviewer. Unset: on. */
    reviewer_nudge: z.boolean(),
    /** docketship#4089: a command run in a thread's worktree before the hub settles the thread's done claim. A non-zero exit sends the last 40 lines of output to the thread once; a second failure goes to the owner. `timeout` is `<n>m`, default `10m`. The repo's file on the default branch sets it, so a PR cannot change what runs before it merges. */
    verify: z.object({ cmd: z.string().min(1), timeout: Minutes.optional() }).strict(),
    /** docketship#4566: a command the merge lane runs before it merges a PR in this repo, in a checkout of the PR's base branch tip, with the PR number appended as its last argument. A non-zero exit, a timeout or a command that cannot start sends no merge call, and the lane tries again later. A person's Merge press runs nothing. Read from the repo's override file at the base branch tip only (the lane), so it is not in `POLICY_KEYS`. `timeout` is `<n>m`, at most `8m` (the lane's merge claim lives 10 minutes), default `5m`. Unset: the lane merges as before. */
    pre_merge: z.object({ cmd: z.string().min(1), timeout: Minutes.refine((t) => Number.parseInt(t, 10) <= 8, 'must be at most 8m').optional() }).strict(),
    /** The limit on each done-check item in this repo, `<n>m`, where a suite runs past the 10-minute default. A PR body's `Done-check item limit:` line and `--item-timeout` win over it, and the hub's 25-minute run limit caps it. done-check reads it from the repo's file on the default branch only, so a PR cannot raise its own limit through the file, and it is not in `POLICY_KEYS`. Unset: 10 minutes. */
    done_check: z.object({ item_limit: Minutes.optional() }).strict(),
    /** docketship#4082: windows in which the merge lane lands nothing in this repo. `from` is inclusive and `to` exclusive, both ISO instants with an offset; the lane resumes at `to` with no tick. `reason` is the text the PR row shows. Unset: no window. */
    merge_freeze: z.array(z.object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }), reason: z.string().min(1) }).strict().refine((w) => Date.parse(w.from) < Date.parse(w.to), 'from must be before to')),
    /** docketship#4081 (reqts/merge-batch.md): `ready` names the checks a PR head needs to read ready (absent: the whole rollup); `batch` names the checks that run only on a batch's combined tree and never count on a PR head. */
    checks: z.object({ ready: z.array(z.string().min(1)).min(1).optional(), batch: z.array(z.string().min(1)).min(1).optional() }).strict(),
    /** docketship#4084 (reqts/merge-batch.md): on a base with no merge queue, the lane merges due PRs onto one candidate branch, runs the `checks.batch` checks there once and lands them in order. `max` is the PRs per batch (default 4), `form_window` how long the first due PR waits for company (default `10m`), `test_timeout` how long a batch waits for its checks (default `45m`). Batching is on only when `checks.batch` names a check too. Unset: off. */
    merge_batch: z.object({ max: z.number().int().min(2).max(8).optional(), form_window: Minutes.optional(), test_timeout: Minutes.optional() }).strict(),
    /** docketship#4108: `container` runs a start or fix thread's commands in its own container (`reqts/thread-sandbox.md`). `none` (the default) launches as before. */
    sandbox: z.enum(['none', 'container']),
    /** docketship#4585 (reqts/lessons.md § State machine): an active lesson of this repo shows the Promote card once it has `helped` credits over `stories` distinct stories and 0 harmed. Unset: 5 over 3 (`DEFAULT_LESSON_POLICY`, src/core/lesson.ts). */
    lesson_promote_after: z.object({ helped: z.number().int().positive(), stories: z.number().int().positive() }).strict(),
    /** reqts/approvals-policy.md: groups (design, product, security) that must approve a story or PR matching their labels or paths. A repo file cannot weaken or replace a gate a lower layer holds under the same `id`. Unset: none. */
    approvals: ApprovalsSchema,
    /** reqts/approvals-policy.md: where the repo keeps its journey features (`features_dir`, default `verify/features`) and what runs them (`runner`: `sandbox` default, or `cmd` with its `cmd`). docketship#112: `flux_ctl_repos` names the `owner/name` repos whose `journey:` items run through their own `scripts/flux-ctl` (done-check reads it from the default-branch repo file). */
    journeys: JourneysPolicySchema,
    /** docketship#4090: work that recurs (`recurring-entry.ts`). Read from the repo's override file only, so it is not in `POLICY_KEYS`. */
    recurring: RecurringSchema,
  })
  .partial()
  .strict()
export type PolicyValues = z.infer<typeof PolicySchema>

export const POLICY_KEYS = [
  'risk',
  'auto_merge',
  'scope_risk',
  'merge_hold',
  'story_default',
  'tracker',
  'stale_after',
  'epic_stale_after',
  'stall_limit',
  'merge_window',
  'autostart',
  'approval_labels',
  'holds',
  'answer_pass',
  'trusted_authors',
  'after_pr',
  'review_standard',
  'promotion_branch',
  'fix',
  'reviewer_nudge',
  'verify',
  'merge_freeze',
  'checks',
  'merge_batch',
  'sandbox',
  'lesson_promote_after',
  'approvals',
  'journeys',
] as const satisfies readonly (keyof PolicyValues)[]
export type PolicyKey = (typeof POLICY_KEYS)[number]

/** The values a key takes when neither the default config nor the repo sets it. A key absent here reads `unset`. */
export const PACKAGE_DEFAULTS: PolicyValues = {
  risk: 'low',
  auto_merge: false,
  scope_risk: {},
  merge_hold: { hold: [], hold_paths: [], labels: [] },
  stale_after: '3d',
  epic_stale_after: '14d',
  stall_limit: '30m',
  approval_labels: ['risk/security', 'risk/irreversible', 'compliance/*', 'needs-decision'],
  after_pr: 'checks',
  fix: { skip_checks: [...DEFAULT_FIX_SKIP_CHECKS] },
  reviewer_nudge: true,
  sandbox: 'none',
}
