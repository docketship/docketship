// Row lifecycle (reqts/row-lifecycle.md §2, §7): resolves each registry repo's `RepoPolicy` for src/core.
// The resolution itself stays where the bridge already does it (`parseStaleAfter`, `parseStallLimit`, `withRepoFile`,
// and the work graph's `scope_risk.story ?? risk ?? 'some'`); this module adapts those values. The caller injects
// the registry projects (already layered with the default config), so a test needs no filesystem.

import { AFTER_PR_VALUES, DEFAULT_REPO_POLICY, type AfterPr, type PolicySnapshot, type RepoPolicy } from '../../../../src/core/model.js'
import { parseReviewStandard, type ReviewStandard } from '../../../../src/core/review-standard.js'
import { ruleVersionOf } from '../owner-only-version.ts'
import { approvalGatesOf, journeysOf } from '../../../../src/policy/approvals.js'
import { applyCeiling, capRisk, type Ceiling } from '../../../../src/policy/ceiling.js'
import type { PolicyValues } from '../../../../src/policy/keys.js'
import { withRepoFile } from '../../../../src/policy/resolver.js'
import { parseEpicStaleAfter, parseStaleAfter } from '../../../../src/producer/common/stale-after.js'
import { parseStallLimit } from '../../../../src/producer/common/stall-limit.js'
import type { RegistryProject } from '../../../../src/config/registry.js'
import { parseGithubRepo } from '../../../../src/producer/picker/tracker.js'

/** The registry fields policy reads; every one is optional, as in `projects.json`. */
type PolicyProject = Partial<Pick<RegistryProject, 'name' | 'tracker' | 'risk' | 'scope_risk' | 'auto_merge' | 'merge_hold' | 'reviewer_nudge' | 'merge_freeze' | 'checks' | 'merge_batch' | 'story_default' | 'stale_after' | 'epic_stale_after' | 'stall_limit' | 'merge_window' | 'autostart' | 'approval_labels' | 'holds' | 'answer_pass' | 'trusted_authors' | 'after_pr' | 'review_standard' | 'promotion_branch' | 'fix' | 'verify' | 'sandbox' | 'lesson_promote_after'>> & Pick<PolicyValues, 'approvals' | 'journeys'>

export interface PolicySourceDeps {
  /** The registry's projects, read fresh on every snapshot. */
  projects: () => readonly PolicyProject[]
  /** A repo's committed override file (CONFIG-2), or null. Absent: no repo has one. */
  repoFile?: (repo: string) => PolicyValues | null
  /** docketship#4088: the workspace ceiling, read on every snapshot so an edited default config takes effect with the next one. Absent: no cap. */
  ceiling?: () => Ceiling | undefined
  warn?: (message: string) => void
}

export interface PolicySource {
  snapshot(): PolicySnapshot
}

/** `some` and `high` propose, anything else activates. Reads the story-scope risk (`scope_risk.story ?? risk`), the value the merge decision reads (policy holds). */
function storyDefaultOf(project: PolicyProject): RepoPolicy['storyDefault'] {
  if (project.story_default === 'active' || project.story_default === 'proposed') return project.story_default
  const risk = project.scope_risk?.story ?? project.risk
  return risk === 'some' || risk === 'high' ? 'proposed' : 'active'
}

const MERGE_WINDOW_RE = /^(?:0|(\d+)([dh]))$/

/** `merge_window` in milliseconds: `0`, `<n>h` or `<n>d`. Absent reads the default; an unreadable value reads the default and warns. */
function parseMergeWindow(value: unknown, warn: (message: string) => void): number {
  if (value === undefined) return DEFAULT_REPO_POLICY.autoMergeWindowMs
  const match = typeof value === 'string' ? MERGE_WINDOW_RE.exec(value) : null
  const count = match === null ? 0 : Number(match[1] ?? 0)
  if (match === null || (match[1] !== undefined && count <= 0)) {
    warn(`merge_window ${JSON.stringify(value)} is not 0, <n>h or <n>d, using 6h`)
    return DEFAULT_REPO_POLICY.autoMergeWindowMs
  }
  return match[1] === undefined ? 0 : count * (match[2] === 'd' ? 24 : 1) * 60 * 60_000
}

/** docketship#2349: `after_pr`. Absent reads `checks`; a value it cannot read reads `checks` and warns. */
export function parseAfterPr(value: unknown, warn: (message: string) => void): AfterPr {
  if (value === undefined) return DEFAULT_REPO_POLICY.afterPr
  const known = AFTER_PR_VALUES.find((candidate) => candidate === value)
  if (known !== undefined) return known
  warn(`after_pr ${JSON.stringify(value)} is not checks, ai-review or none, using checks`)
  return DEFAULT_REPO_POLICY.afterPr
}

/** docketship#2349: `review_standard`. Absent reads MoSCoW with M and S; a value it cannot read does too, and warns. */
export function reviewStandardOf(value: unknown, warn: (message: string) => void): ReviewStandard {
  const parsed = parseReviewStandard(value)
  if (parsed.ok) return parsed.standard
  warn(`${parsed.error}, using the default review standard`)
  return { ...DEFAULT_REPO_POLICY.reviewStandard, required: [...DEFAULT_REPO_POLICY.reviewStandard.required] }
}

/** docketship#4089: the repo's `verify` key as a `RepoPolicy` field. A command that is empty, or a timeout that is not `<n>m`, warns and sets no gate. */
const VERIFY_DEFAULT_TIMEOUT_MS = 10 * 60_000
/** docketship#4081: the repo's `checks` tiers when either is set; a repo with no `checks` key carries no field, so its rows derive as before. */
function checksOf(value: PolicyProject['checks']): Pick<RepoPolicy, 'checks'> | Record<string, never> {
  if (value === undefined || ((value.ready ?? []).length === 0 && (value.batch ?? []).length === 0)) return {}
  return { checks: { ...(value.ready === undefined ? {} : { ready: [...value.ready] }), ...(value.batch === undefined ? {} : { batch: [...value.batch] }) } }
}

/** docketship#4084: the repo's `merge_batch` key with its defaults (max 4, `form_window` 10m, `test_timeout` 45m). A repo with no key carries no field. The repo file's schema has already checked the values; a value from another layer that does not parse keeps the default. */
function mergeBatchOf(value: PolicyProject['merge_batch']): Pick<RepoPolicy, 'mergeBatch'> | Record<string, never> {
  if (value === undefined) return {}
  const minutesOr = (text: string | undefined, fallback: number): number => {
    const found = /^([1-9]\d*)m$/.exec(text ?? '')
    return (found?.[1] === undefined ? fallback : Number(found[1])) * 60_000
  }
  const max = typeof value.max === 'number' && Number.isInteger(value.max) && value.max >= 2 && value.max <= 8 ? value.max : 4
  return { mergeBatch: { max, formWindowMs: minutesOr(value.form_window, 10), testTimeoutMs: minutesOr(value.test_timeout, 45) } }
}

function verifyOf(value: PolicyProject['verify'], label: (message: string) => void): Pick<RepoPolicy, 'verify'> | Record<string, never> {
  if (value === undefined) return {}
  const cmd = typeof value.cmd === 'string' ? value.cmd.trim() : ''
  if (cmd === '') {
    label('verify needs a non-empty cmd; no verify gate is set')
    return {}
  }
  if (value.timeout === undefined) return { verify: { cmd, timeoutMs: VERIFY_DEFAULT_TIMEOUT_MS } }
  const minutes = /^([1-9]\d*)m$/.exec(value.timeout)
  if (minutes?.[1] === undefined) {
    label(`verify.timeout "${value.timeout}" is not <n>m; no verify gate is set`)
    return {}
  }
  return { verify: { cmd, timeoutMs: Number(minutes[1]) * 60_000 } }
}

/** docketship#4585: `lesson_promote_after` as a `RepoPolicy` field. A value without two positive whole numbers warns and keeps the default threshold. */
function lessonPromoteAfterOf(value: PolicyProject['lesson_promote_after'], label: (message: string) => void): Pick<RepoPolicy, 'lessonPromoteAfter'> | Record<string, never> {
  if (value === undefined) return {}
  const { helped, stories } = value
  const positive = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0
  if (positive(helped) && positive(stories)) return { lessonPromoteAfter: { helped, stories } }
  label(`lesson_promote_after ${JSON.stringify(value)} does not give helped and stories as positive whole numbers, using the default threshold`)
  return {}
}

/** reqts/approvals-policy.md: `approvals` and `journeys` as `RepoPolicy` fields. They come from the repo's override file or the default config, never the registry entry, so `project` is read as the layered policy values. */
function approvalsAndJourneysOf(project: PolicyProject): Pick<RepoPolicy, 'approvals' | 'journeys'> | Record<string, never> {
  const approvals = approvalGatesOf(project.approvals)
  const journeys = journeysOf(project.journeys)
  return { ...(approvals.length === 0 ? {} : { approvals }), ...(journeys === undefined ? {} : { journeys }) }
}

/** A story-scope PR reads `scope_risk.story` before `risk`; no `risk` reads `some`. */
const storyRiskOf = (project: PolicyProject): string => project.scope_risk?.story ?? project.risk ?? 'some'

/** `autoMerge` and `risk` in force: `project` is the declared entry under the ceiling. docketship#4092: `declared` rides along when the ceiling changed either, for the Settings card. */
function gateOf(declared: PolicyProject, project: PolicyProject, ceiling: Ceiling | undefined): Pick<RepoPolicy, 'autoMerge' | 'risk' | 'declared'> {
  const own = { autoMerge: declared.auto_merge === true, risk: storyRiskOf(declared) }
  const effective = { autoMerge: project.auto_merge === true, risk: capRisk(storyRiskOf(project), ceiling) }
  return own.autoMerge === effective.autoMerge && own.risk === effective.risk ? effective : { ...effective, declared: own }
}

/** The ceiling as the snapshot carries it, or undefined when it caps no key. */
function ceilingView(ceiling: Ceiling | undefined): PolicySnapshot['ceiling'] {
  if (ceiling?.auto_merge === undefined && ceiling?.risk === undefined) return undefined
  return { ...(ceiling.auto_merge === undefined ? {} : { autoMerge: ceiling.auto_merge }), ...(ceiling.risk === undefined ? {} : { risk: ceiling.risk }) }
}

export function createPolicySource(deps: PolicySourceDeps): PolicySource {
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  return {
    snapshot(): PolicySnapshot {
      const repos: Record<string, RepoPolicy> = {}
      const ceiling = deps.ceiling?.()
      for (const entry of deps.projects()) {
        const repo = parseGithubRepo(entry.tracker ?? null)
        if (repo === null) continue
        const key = repo.toLowerCase()
        const declared = withRepoFile(entry, deps.repoFile?.(repo) ?? null)
        const project = applyCeiling(declared, ceiling)
        const label = (message: string): void => warn(`${project.name ?? repo}: ${message}`)
        repos[key] = {
          stallLimitMs: parseStallLimit(project.stall_limit, label) * 60_000,
          staleAfterMs: parseStaleAfter(project.stale_after, label),
          epicStaleAfterMs: parseEpicStaleAfter(project.epic_stale_after, label),
          ...gateOf(declared, project, ceiling),
          mergeHold: { hold: [...(project.merge_hold?.hold ?? [])], holdPaths: [...(project.merge_hold?.hold_paths ?? [])], labels: [...(project.merge_hold?.labels ?? [])] },
          storyDefault: storyDefaultOf(project),
          autoMergeWindowMs: parseMergeWindow(project.merge_window, label),
          autostart: project.autostart === undefined ? null : { max: project.autostart.max, labels: [...(project.autostart.labels ?? ['approved'])], ...(project.autostart.pr_backlog_max === undefined ? {} : { prBacklogMax: project.autostart.pr_backlog_max }) },
          approvalLabels: [...(project.approval_labels ?? DEFAULT_REPO_POLICY.approvalLabels)],
          ...(project.answer_pass === undefined ? {} : { answerOwnerOnly: [...project.answer_pass.owner_only] }),
          answerRuleVersion: ruleVersionOf(project.answer_pass?.owner_only),
          trustedAuthors: [...(project.trusted_authors ?? DEFAULT_REPO_POLICY.trustedAuthors)],
          holds: (project.holds ?? []).map((hold) => ({ labels: [...hold.labels], unless: hold.unless ?? null, waitingOn: hold.waiting_on })),
          afterPr: parseAfterPr(project.after_pr, label),
          reviewStandard: reviewStandardOf(project.review_standard, label),
          promotionBranch: typeof project.promotion_branch === 'string' && project.promotion_branch.length > 0 ? project.promotion_branch : null,
          fixSkipChecks: [...(project.fix?.skip_checks ?? DEFAULT_REPO_POLICY.fixSkipChecks)],
          reviewerNudge: project.reviewer_nudge !== false,
          ...verifyOf(project.verify, label),
          ...lessonPromoteAfterOf(project.lesson_promote_after, label),
          ...approvalsAndJourneysOf(project),
          ...(project.merge_freeze === undefined || project.merge_freeze.length === 0 ? {} : { mergeFreeze: project.merge_freeze.map((w) => ({ from: w.from, to: w.to, reason: w.reason })) }),
          ...checksOf(project.checks),
          ...mergeBatchOf(project.merge_batch),
          ...(project.sandbox === 'none' || project.sandbox === 'container' ? { sandbox: project.sandbox } : {}),
        }
      }
      const cap = ceilingView(ceiling)
      return cap === undefined ? { repos } : { repos, ceiling: cap }
    },
  }
}
