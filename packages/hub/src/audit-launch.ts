// docketship#409 (reqts/audit-scores.md, "Drift and launch" and "Brief templates"): after the nightly review writes the audit scores, an audit whose score is worse than its 30-day median by more than its
// band on three nights in a row gets one thread for that repo. The launch, the live-work lookup, the load reading and the rules file are ports, so a test passes fakes and no test starts a thread.
// A launch and a skipped launch are each an `AuditEvent` of the scorecard store; a skip leaves the trigger armed, so the next night evaluates the same rows again.
import { AUDIT_METRICS, type AuditMetric } from '../../../src/core/audit-scores.ts'
import {
  bandOf, describeDrift, driftOf, failedLimit,
  type AuditBand, type AuditDrift, type AuditEvent, type AuditName, type LaunchLimit,
} from '../../../src/core/audit-drift.ts'
import { dayOf } from '../../../src/core/scorecard.ts'
import { titleSlug, worktreeNames } from '../../../src/launch/worktree.ts'
import type { ScorecardStore } from '../../../src/ports/scorecard-store.ts'
import { renderTemplate } from '../../../src/templates/templates.ts'
import { errorMessage } from '../../../src/util/errors.ts'

const DAY_MS = 86_400_000
/** The rows a night reads: the three nights under test and the 30 days of baseline before them, with a few days spare. */
const ROW_DAYS = 40

/** What a launch carries: the thread's title, branch and whole first message. */
export interface AuditLaunchPlan {
  repo: string
  audit: AuditName
  day: string
  /** The branch the thread works on (`auditBranchOf`). */
  branch: string
  title: string
  brief: string
  drifts: AuditDrift[]
}

export interface AuditLaunchDeps {
  /** The registry repos. Names are lowercased and listed once, in this order. */
  repos: readonly string[]
  store: Pick<ScorecardStore, 'audits' | 'auditEvents' | 'putAuditEvent'>
  /** Bands from the config, over the defaults, field by field. */
  bands?: Partial<Record<AuditMetric, Partial<AuditBand>>>
  now: () => Date
  /** The text of the workspace's `audits/rules.md`, or null when the file does not exist. */
  rules: () => Promise<string | null>
  /** The audit has a live thread or an open PR on the repo. */
  hasLiveWork: (repo: string, audit: AuditName) => Promise<boolean>
  /** The agent machine's 1-minute load and the limit the load gate holds starts at; null when the machine reported none. */
  load: () => { one: number; max: number } | null
  /** Starts the audit's thread. A throw leaves the night without an event, so the next run tries again. */
  launch: (plan: AuditLaunchPlan) => Promise<{ threadId: string }>
  warn: (message: string) => void
}

export interface AuditLaunchResult {
  /** `owner/name:audit` of each thread launched. */
  launched: string[]
  skipped: Array<{ repo: string; audit: AuditName; limit: LaunchLimit }>
}

const dayBefore = (day: string, back: number): string => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) - back * DAY_MS).toISOString())

/** The branch and PR prefix of an audit's threads: an open PR from a branch with this prefix is live work of the audit. */
const auditBranchPrefix = (audit: AuditName): string => `audit/${audit}-`

/** The branch of the audit's thread for `repo` on `day`: `audit/<audit>-<yyyymmdd>-<repo slug>`, which starts with `auditBranchPrefix(audit)`. */
const auditBranchOf = (audit: AuditName, repo: string, day: string): string => worktreeNames({ id: `${audit}-${day.replaceAll('-', '')}`, title: repo }, 'audit').branch

/** The branch is an audit thread's or an audit PR's for `repo`: it starts with the audit's prefix and ends with the repo's slug. */
export const isAuditBranch = (branch: string, audit: AuditName, repo: string): boolean => branch.startsWith(auditBranchPrefix(audit)) && branch.endsWith(`-${titleSlug(repo)}`)

/** The brief: the audit's template with the trigger numbers filled in, then the workspace's rules text when the rules file holds any. The product template carries no private names. */
function auditBrief(plan: Pick<AuditLaunchPlan, 'repo' | 'audit' | 'day' | 'branch' | 'drifts'>, rules: string | null): string {
  const text = renderTemplate(`audits/${plan.audit}`, { repo: plan.repo, day: plan.day, branch: plan.branch, trigger: plan.drifts.map((drift) => `- ${describeDrift(drift)}`).join('\n') })
  return rules === null || rules.trim() === '' ? text : `${text}\n\nWorkspace rules for this run:\n${rules}`
}

/**
 * Evaluates every repo's audit scores for tonight and launches the audits that drifted. An audit whose metrics drift together (`ci-median` and `ci-unrelated-failure`) launches once, with every trigger in its brief.
 * A night's launch stands: a rerun of the night launches nothing and writes no event over it.
 */
export async function launchDriftedAudits(deps: AuditLaunchDeps): Promise<AuditLaunchResult> {
  const now = deps.now()
  const today = dayOf(now.toISOString())
  const result: AuditLaunchResult = { launched: [], skipped: [] }
  const all = deps.store.audits({ sinceDay: dayBefore(today, ROW_DAYS) })
  for (const repo of new Set(deps.repos.map((name) => name.toLowerCase()))) {
    const rows = all.filter((row) => row.repo.toLowerCase() === repo)
    const byAudit = new Map<AuditName, AuditDrift[]>()
    for (const metric of AUDIT_METRICS) {
      const drift = driftOf(rows, metric, today, bandOf(metric, deps.bands))
      if (drift !== null) byAudit.set(drift.audit, [...(byAudit.get(drift.audit) ?? []), drift])
    }
    for (const [audit, drifts] of byAudit) {
      try {
        await launchOne(deps, result, { repo, audit, today, drifts })
      } catch (error) {
        deps.warn(`hub audit launch: ${audit} on ${repo} was not launched: ${errorMessage(error)}`)
      }
    }
  }
  return result
}

async function launchOne(deps: AuditLaunchDeps, result: AuditLaunchResult, input: { repo: string; audit: AuditName; today: string; drifts: AuditDrift[] }): Promise<void> {
  const { repo, audit, today, drifts } = input
  const recent = deps.store.auditEvents({ sinceDay: dayBefore(today, 7) })
  const launches = recent.filter((event) => event.kind === 'launched')
  if (launches.some((event) => event.repo.toLowerCase() === repo && event.audit === audit && event.day === today)) return
  const mine = launches.filter((event) => event.repo.toLowerCase() === repo && event.audit === audit).map((event) => event.day).sort()
  const failed = failedLimit({
    liveWork: await deps.hasLiveWork(repo, audit),
    lastLaunchDay: mine[mine.length - 1] ?? null,
    launchesTonight: launches.filter((event) => event.day === today).length,
    load: deps.load(),
  }, today)
  const trigger = drifts.map(describeDrift).join('; ')
  const event = (rest: Pick<AuditEvent, 'kind' | 'limit' | 'threadId' | 'detail'>): AuditEvent => ({ repo, day: today, audit, ...rest })
  if (failed !== null) {
    deps.store.putAuditEvent(event({ kind: 'skipped', limit: failed.limit, threadId: null, detail: `Launch skipped, ${failed.reason}. Trigger: ${trigger}` }))
    result.skipped.push({ repo, audit, limit: failed.limit })
    return
  }
  const branch = auditBranchOf(audit, repo, today)
  const plan: AuditLaunchPlan = { repo, audit, day: today, branch, title: `Audit ${audit}: ${repo}`, brief: '', drifts }
  plan.brief = auditBrief(plan, await deps.rules())
  const { threadId } = await deps.launch(plan)
  deps.store.putAuditEvent(event({ kind: 'launched', limit: null, threadId, detail: `Launched. Trigger: ${trigger}` }))
  result.launched.push(`${repo}:${audit}`)
}
