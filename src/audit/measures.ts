// docketship#824: the stop measures of `docketship audit`, each with the target the 2026-10-24 run audit set
// (the run audit report, "Audit path"). Pure: the readers hand in the data.
import { laneHoldOf } from '../core/merge-pause.js'
import { prFacts } from '../core/facts.js'
import { prKeyOf, type AutomationRecord, type PrSnapshot, type RepoPolicy } from '../core/model.js'
import { parkedQuestions } from '../producer/issue-graph/classify.js'
import type { VerifyDailyRecord } from '../verify/daily-record.js'
import { escapedDefects, type MergedPr } from '../verify/daily.js'
import { providerDeaths, questionsOf, restartMessages, startedStories, TIER_ZERO_CATEGORIES, type QuestionCategory } from './threads.js'
import type { AuditIssue, AuditPr, AuditWindow, LedgerFailure, Measure, T3AuditThread } from './types.js'
import { ownerName } from '../core/owner.js'

export interface AuditData {
  threads: T3AuditThread[]
  ledger: LedgerFailure[]
  prs: AuditPr[]
  issues: AuditIssue[]
  /** The repo's resolved story-scope policy. */
  policy: RepoPolicy
  /** The repo as `owner/name`; the PR snapshots carry it. */
  repo?: string
  /** docketship#4197: the merge lane's `merge-pause` / `merge-resume` records; a paused repo holds its green PRs on purpose. Absent: none. */
  automation?: AutomationRecord[]
  /** Why `gh` could not read the open PRs; the PR measures then read `unavailable`. */
  prsError?: string
  /** Why `gh` could not read the labelled issues; the label measure then reads `unavailable`. */
  issuesError?: string
  /** #951: PRs merged from 7 days before the window to its end. Absent: the escaped-defect measure is left out. */
  merged?: MergedPr[]
  /** Why `gh` could not read the merged PRs; the escaped-defect measure then reads `unavailable`. */
  mergedError?: string
  /** #951: the repo's last `verify-daily` record; null when none exists. Absent: the failing-feature measure is left out. */
  verifyDaily?: VerifyDailyRecord | null
}

export interface MeasureOptions {
  /** Failing checks that belong to a human, not to the story thread (the audit report's `hygiene` for `domain-reviewed`). */
  externalHoldChecks?: readonly string[]
}

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
const LEDGER_FAILURE_LIMIT = 10
const GREEN_LABEL = 'green, unheld PRs open past the auto-merge window'
const RED_LABEL = 'red PRs with no push for 24 h, outside external holds'
const FAILING_LABEL = 'mapped features failing on develop'
const ESCAPED_LABEL = 'fix: PRs within 7 days of the story they fix'
/** A verify-daily record older than this no longer says what develop does today. */
export const VERIFY_FRESH_MS = 36 * HOUR_MS
const STALE_LABEL = 'stories with needs-decision and no open Parked item, and stale agent-in-progress'

const measure = (id: string, label: string, value: string, target: string, over: boolean): Measure => ({ id, label, value, target, over })
const refs = (numbers: readonly number[]): string => (numbers.length === 0 ? '0' : `${numbers.length} (${numbers.map((n) => `#${n}`).join(', ')})`)

function questionMeasures(data: AuditData, window: AuditWindow): Measure[] {
  const stories = startedStories(data.threads, window).length
  const counts = new Map<QuestionCategory, number>()
  for (const q of questionsOf(data.threads, window)) counts.set(q.category, (counts.get(q.category) ?? 0) + 1)
  const categories = [...new Set<QuestionCategory>([...TIER_ZERO_CATEGORIES, ...counts.keys()])]
  return categories.map((category) => {
    const n = counts.get(category) ?? 0
    const tierZero = TIER_ZERO_CATEGORIES.includes(category)
    const rate = stories === 0 ? 0 : n / stories
    return measure(`questions:${category}`, `questions per started story: ${category}`, `${n} (${rate.toFixed(2)} per story)`, tierZero ? '0' : '-', tierZero && n > 0)
  })
}

function mergeAllowed(data: AuditData, window: AuditWindow): Measure {
  // No per-PR merge verdict is recorded yet (audit report fix path row 3), so every merge question in a `merge=true` brief counts, as in the report's
  // "merge question in a merge=true brief" row. The question text names a floor (promotion, hold path) for some; the value says how many.
  const asked = questionsOf(data.threads, window).filter((q) => q.category === 'merge-approval' && q.mergeBrief)
  const floor = asked.filter((q) => q.sub === 'floor').length
  return measure('merge-allowed', 'merge questions where the PR merge verdict read allowed', asked.length === 0 ? '0' : `${asked.length} (${floor} name a floor)`, '0', asked.length > 0)
}

function deaths(data: AuditData, window: AuditWindow): Measure {
  const { died, relaunched } = providerDeaths(data.threads, window)
  return measure('provider-deaths', 'threads that died on a provider error, and how many were relaunched', `${died.length} died, ${relaunched} relaunched`, 'all relaunched', relaunched < died.length)
}

function restarts(data: AuditData, window: AuditWindow): Measure {
  const days = Math.max(1, Math.round((Date.parse(window.until) - Date.parse(window.since)) / DAY_MS))
  const n = restartMessages(data.threads, window)
  return measure('restarts', ownerName() + ' restart messages per day', `${(n / days).toFixed(1)} per day (${n} in ${days} day${days === 1 ? '' : 's'})`, 'falling', false)
}

function snapshotOf(repo: string, pr: AuditPr): PrSnapshot {
  return { ...pr, key: prKeyOf(repo, pr.number), repo, closes: [], reviewedSha: null }
}

const unavailable = (id: string, label: string, reason: string): Measure => measure(id, label, `unavailable (${reason})`, '0', false)

function prMeasures(data: AuditData, now: Date, options: MeasureOptions): Measure[] {
  if (data.prsError !== undefined) return [unavailable('green-unmerged', GREEN_LABEL, data.prsError), unavailable('red-stale', RED_LABEL, data.prsError)]
  const repo = data.repo ?? ''
  const external = options.externalHoldChecks ?? ['hygiene']
  const green: number[] = []
  const red: number[] = []
  for (const pr of data.prs) {
    // Closing-issue facts are not read here, so a story-label hold is not seen.
    // docketship#4082, #4197: a repo inside a `merge_freeze` window, or one whose lane (or the workspace's) a `merge-pause` record holds, keeps its green PRs on purpose, so they are not unmerged.
    const facts = prFacts(snapshotOf(repo, pr), [], data.policy, now, null, null, null, false, laneHoldOf(repo, data.automation ?? [], data.policy.mergeFreeze ?? [], now))
    if (facts.kind === 'auto' && facts.held === undefined && Date.parse(facts.mergesAt) <= now.getTime()) green.push(pr.number)
    const onlyExternal = pr.failing !== undefined && pr.failing.length > 0 && pr.failing.every((name) => external.includes(name))
    if (facts.kind === 'red' && !onlyExternal && now.getTime() - Date.parse(pr.lastPushAt) >= DAY_MS) red.push(pr.number)
  }
  return [
    measure('green-unmerged', GREEN_LABEL, refs(green), '0', green.length > 0),
    measure('red-stale', RED_LABEL, refs(red), '0', red.length > 0),
  ]
}

function ledgerMeasure(data: AuditData, window: AuditWindow): Measure {
  const counts = new Map<string, number>()
  for (const f of data.ledger) {
    if (f.at < window.since || f.at >= window.until) continue
    const key = `${f.rule} ${f.subject}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const over = [...counts].filter(([, n]) => n > LEDGER_FAILURE_LIMIT)
  return measure('ledger-failures', 'ledger rules with more than 10 failures for one subject', over.length === 0 ? '0' : `${over.length} (${over.map(([key, n]) => `${key}: ${n}`).join(', ')})`, '0', over.length > 0)
}

function staleLabels(data: AuditData, now: Date): Measure {
  if (data.issuesError !== undefined) return unavailable('stale-labels', STALE_LABEL, data.issuesError)
  const stale: string[] = []
  for (const issue of data.issues) {
    if (issue.labels.includes('needs-decision') && parkedQuestions(issue) === null) stale.push(`needs-decision #${issue.number}`)
  }
  for (const issue of data.issues) {
    if (!issue.labels.includes('agent-in-progress') || now.getTime() - Date.parse(issue.updatedAt) < DAY_MS) continue
    const closes = new RegExp(`#${issue.number}\\b`)
    const openPr = data.prs.some((pr) => closes.test(pr.body))
    const liveThread = data.threads.some((t) => t.story === issue.number && t.items.some((i) => now.getTime() - Date.parse(i.at) < DAY_MS))
    if (!openPr && !liveThread) stale.push(`agent-in-progress #${issue.number}`)
  }
  return measure('stale-labels', STALE_LABEL, stale.length === 0 ? '0' : `${stale.length} (${stale.join(', ')})`, '0', stale.length > 0)
}

/** #951: the features the last verify-daily run sorted as anything but pass, against a target of 0. */
function failingFeatures(data: AuditData, now: Date): Measure[] {
  if (data.verifyDaily === undefined) return []
  const record = data.verifyDaily
  if (record === null) return [unavailable('failing-features', FAILING_LABEL, 'no verify-daily run recorded')]
  if (now.getTime() - Date.parse(record.at) > VERIFY_FRESH_MS) return [unavailable('failing-features', FAILING_LABEL, `last verify-daily run ${record.at}`)]
  const failing = record.results.filter((r) => r.verdict !== 'pass').map((r) => r.feature)
  return [measure('failing-features', FAILING_LABEL, failing.length === 0 ? '0' : `${failing.length} (${failing.join(', ')})`, '0', failing.length > 0)]
}

/** #951: escaped defects. Informational: the target is a falling count, not a hard 0. */
function escapedDefectMeasure(data: AuditData, window: AuditWindow): Measure[] {
  if (data.mergedError !== undefined) return [measure('escaped-defects', ESCAPED_LABEL, `unavailable (${data.mergedError})`, 'falling', false)]
  if (data.merged === undefined) return []
  const found = escapedDefects(data.merged, window)
  return [measure('escaped-defects', ESCAPED_LABEL, found.length === 0 ? '0' : `${found.length} (${found.map((d) => `#${d.fix} fixes #${d.story}`).join(', ')})`, 'falling', false)]
}

/**
 * The data as it stood at `asOf` (an ISO instant): items, threads and ledger rows after it are dropped. The audit report's counts were taken at
 * 2026-10-24T22:45Z, and a thread that the owner retried since then has spoken, so a count of threads with no output moves with the clock.
 */
export function cutAt(data: AuditData, asOf: string): AuditData {
  return {
    ...data,
    threads: data.threads.filter((t) => t.createdAt <= asOf).map((t) => ({ ...t, items: t.items.filter((i) => i.at <= asOf) })),
    ledger: data.ledger.filter((f) => f.at <= asOf),
    ...(data.automation === undefined ? {} : { automation: data.automation.filter((record) => record.at <= asOf) }),
  }
}

export function computeMeasures(data: AuditData, window: AuditWindow, now: Date, options: MeasureOptions = {}): Measure[] {
  return [
    ...questionMeasures(data, window),
    mergeAllowed(data, window),
    deaths(data, window),
    ...prMeasures(data, now, options),
    ledgerMeasure(data, window),
    staleLabels(data, now),
    restarts(data, window),
    ...failingFeatures(data, now),
    ...escapedDefectMeasure(data, window),
  ]
}
