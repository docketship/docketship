// docketship#2954 (reqts/picker-home-redesign.md, piece 5): a bug carries a tier with a time budget. Pure: no clock, no I/O.
import type { IssueFacts, SubjectKey } from './model.js'

/** The four tiers, most severe first. The issue label is `tier:<tier>`. */
export const TIERS = ['stops-all', 'stops-project', 'broken', 'rough'] as const
export type Tier = (typeof TIERS)[number]

/** The time a bug may stay open per tier, in ms. `rough` has no budget. */
export const BUDGET_MS = { 'stops-all': 3_600_000, 'stops-project': 86_400_000, broken: 604_800_000, rough: null } as const satisfies Record<Tier, number | null>

/** The tier a bug reads as when no `tier:*` label is set. */
const DEFAULT_TIER: Tier = 'broken'

/** The share of the budget at which the bar turns orange. */
const WARN_AT = 0.7

/** True for an issue labelled `bug` (case-insensitive). */
export function isBug(labels: readonly string[]): boolean {
  return labels.some((label) => label.toLowerCase() === 'bug')
}

/** The most severe `tier:*` label on the issue, or null when it has none. An unknown `tier:` value is ignored. */
export function tierOf(labels: readonly string[]): Tier | null {
  const set = new Set(labels.map((label) => label.toLowerCase()))
  return TIERS.find((tier) => set.has(`tier:${tier}`)) ?? null
}

/** A tier that stops something: one of the two top tiers. */
export function stopsSomething(tier: Tier): boolean {
  return tier === 'stops-all' || tier === 'stops-project'
}

export interface BugInput {
  /** The issue's tier label; null reads as {@link DEFAULT_TIER}. */
  tier: Tier | null
  /** The issue's creation time (ISO). Age counts from here. */
  createdAt: string
  /** {@link failedFixes} for the issue. */
  failedFixes: number
}

export interface BugView {
  /** True when the home lists this bug. */
  show: boolean
  /** Age divided by budget; null for a tier with no budget. */
  used: number | null
  bar: 'ok' | 'warn' | 'over'
}

/** What the home shows for one bug: listed when it stops something, a fix failed, or its age reached its budget. */
export function bugView(bug: BugInput, now: number): BugView {
  const tier = bug.tier ?? DEFAULT_TIER
  const budget = BUDGET_MS[tier]
  const used = budget === null ? null : Math.max(0, now - Date.parse(bug.createdAt)) / budget
  const bar = used === null || used < WARN_AT ? 'ok' : used < 1 ? 'warn' : 'over'
  return { show: stopsSomething(tier) || bug.failedFixes > 0 || (used !== null && used >= 1), used, bar }
}

/** True when the bug is past its budget (a tier with no budget never is). */
export function pastBudget(bug: Pick<BugInput, 'tier' | 'createdAt'>, now: number): boolean {
  const used = bugView({ ...bug, failedFixes: 0 }, now).used
  return used !== null && used >= 1
}

/** The ordering of two bugs for a Fix: more severe tier first, then older first. */
export function compareBugs(a: Pick<BugInput, 'tier' | 'createdAt'>, b: Pick<BugInput, 'tier' | 'createdAt'>): number {
  return TIERS.indexOf(a.tier ?? DEFAULT_TIER) - TIERS.indexOf(b.tier ?? DEFAULT_TIER) || Date.parse(a.createdAt) - Date.parse(b.createdAt)
}

/** One launch as {@link failedFixes} reads it. */
export interface FixLaunch {
  threadId: string
  subjectKey: string
  kind: string
  createdAt: string
}

/** A merged PR as {@link failedFixes} reads it: the issues it closes and when it merged. */
export interface MergedPr {
  closes: readonly SubjectKey[]
  mergedAt: string
}

/**
 * docketship#2954: the Fix launches for `issue` whose thread settled with no merged PR naming the issue after the launch.
 * A launch whose thread `threads` does not list, or lists unsettled, is not counted.
 */
export function failedFixes(launches: readonly FixLaunch[], threads: ReadonlyArray<{ threadId: string; settledAt: string | null }>, mergedPrs: readonly MergedPr[], issue: SubjectKey): number {
  const settledIds = new Set(threads.filter((thread) => thread.settledAt !== null).map((thread) => thread.threadId))
  const key = issue.toLowerCase()
  const merges = mergedPrs.filter((pr) => pr.closes.some((closed) => closed.toLowerCase() === key)).map((pr) => Date.parse(pr.mergedAt))
  return launches.filter((launch) => launch.kind === 'fix' && launch.subjectKey.toLowerCase() === key && settledIds.has(launch.threadId) && !merges.some((merged) => merged >= Date.parse(launch.createdAt))).length
}

/** The fold line under the bug list, or null when no bug is folded: `14 more inside budget · found 9, fixed 11 this week`. */
export function foldLine(counts: { hidden: number; found: number; fixed: number }): string | null {
  return counts.hidden === 0 ? null : `${counts.hidden} more inside budget · found ${counts.found}, fixed ${counts.fixed} this week`
}

/** The labels a re-tier changes: the `tier:*` labels to remove (every one but the new tier) and the new tier's label when the issue lacks it. */
export function retierLabels(labels: readonly string[], tier: Tier): { add: string[]; remove: string[] } {
  const target = `tier:${tier}`
  const tiers = labels.filter((label) => label.toLowerCase().startsWith('tier:') && TIERS.some((t) => label.toLowerCase() === `tier:${t}`))
  return { add: tiers.some((label) => label.toLowerCase() === target) ? [] : [target], remove: tiers.filter((label) => label.toLowerCase() !== target) }
}

/** One bug the home lists. */
export interface ListedBug {
  key: SubjectKey
  number: number
  title: string
  url: string
  /** The tier the bug reads as: its label, else {@link DEFAULT_TIER}. */
  tier: Tier
  /** False when the bug carries no `tier:*` label and reads as the default. */
  tierSet: boolean
  createdAt: string
  failedFixes: number
  /** `fix failed ×2`, `fixing` while a Fix thread runs, else `no fix yet`. */
  fixState: string
  view: BugView
}

export interface BugList {
  listed: ListedBug[]
  /** Open bugs inside budget with no failed fix and no top tier: they fold into one line. */
  hidden: number
  /** Bugs created in the last 7 days. */
  found: number
  /** Bugs closed as completed in the last 7 days. */
  fixed: number
}

export interface BugListInput {
  issues: readonly IssueFacts[]
  launches: readonly FixLaunch[]
  threads: ReadonlyArray<{ threadId: string; settledAt: string | null }>
  mergedPrs: readonly MergedPr[]
  now: number
}

const WEEK_MS = 7 * 86_400_000

/** docketship#2954: the home's bug list from the issues, the Fix launches and their threads, and the merged PRs. Only issues labelled `bug` count. */
export function bugList(input: BugListInput): BugList {
  const bugs = input.issues.filter((issue) => isBug(issue.labels))
  const withinWeek = (iso: string | null): boolean => iso !== null && input.now - Date.parse(iso) < WEEK_MS
  const running = new Set(input.threads.filter((thread) => thread.settledAt === null).map((thread) => thread.threadId))
  const listed: ListedBug[] = []
  let hidden = 0
  for (const issue of bugs.filter((b) => b.state === 'open')) {
    const tier = tierOf(issue.labels)
    const failed = failedFixes(input.launches, input.threads, input.mergedPrs, issue.key)
    const view = bugView({ tier, createdAt: issue.createdAt, failedFixes: failed }, input.now)
    if (!view.show) {
      hidden += 1
      continue
    }
    const fixing = input.launches.some((launch) => launch.kind === 'fix' && launch.subjectKey.toLowerCase() === issue.key.toLowerCase() && running.has(launch.threadId))
    listed.push({ key: issue.key, number: issue.number, title: issue.title, url: issue.url, tier: tier ?? DEFAULT_TIER, tierSet: tier !== null, createdAt: issue.createdAt, failedFixes: failed, fixState: failed > 0 ? `fix failed ×${failed}` : fixing ? 'fixing' : 'no fix yet', view })
  }
  listed.sort((a, b) => compareBugs(a, b))
  return {
    listed,
    hidden,
    found: bugs.filter((b) => withinWeek(b.createdAt)).length,
    fixed: bugs.filter((b) => b.state === 'closed' && b.stateReason?.toUpperCase() === 'COMPLETED' && withinWeek(b.closedAt)).length,
  }
}
