// docketship#1930: the pure half of the heal record. An automatic repair writes an automation record with rule `heal:<invariant>`, `threadId` the subject it repaired
// and `key` the cause it repaired. One repair per subject and invariant runs in 24 h (per cause with `perCause`); a second goes to the owner. `GET /api/doctor` counts the records by invariant.
import type { AutomationRecord, HealRule } from './model.js'

export const HEAL_CAP_MS = 24 * 3_600_000
export const HEAL_WINDOW_DAYS = 7
const HEAL_PREFIX = 'heal:'

/** The rule name of a repair that restores `invariant`. */
export const healRule = (invariant: string): HealRule => `${HEAL_PREFIX}${invariant}`

export const isHealRule = (rule: string): rule is HealRule => rule.startsWith(HEAL_PREFIX) && rule.length > HEAL_PREFIX.length

const invariantOf = (rule: HealRule): string => rule.slice(HEAL_PREFIX.length)

export interface HealInput {
  /** The row's subject key (`story:owner/repo#N`, `pr:owner/repo#N`). */
  subject: string
  /** What the repair restores, e.g. `cause-cleared`. */
  invariant: string
  /** Why the invariant broke, e.g. `quota`. */
  cause: string
  /** docketship#2610: how to undo this repair. A hub repair puts it in the record's `value`; absent, `value` stays null. */
  reversal?: string
  /** docketship#4403: the 24 h cap counts per cause, not per subject, where one subject holds several things to repair (the threads of one PR). */
  perCause?: boolean
}

/** docketship#5009: a repair a writer recorded itself (outside `HubHeal.run`), as the hub heal reads it to file or comment a story: the input, the time the writer stamped, and the id the record was written under. */
export interface HealRepair extends HealInput {
  at: string
  commandId: string
}

/** The record a repair writes: rule `heal:<invariant>`, keyed on the subject (`threadId`) and the cause (`key`). */
export function healRecord(input: HealInput & { at: string }): AutomationRecord {
  return { threadId: input.subject, rule: healRule(input.invariant), key: input.cause, value: input.reversal ?? null, at: input.at }
}

/** True when `subject` already had a repair of `invariant` in the 24 h before `now`, whatever its cause; with `cause`, only a repair of that cause counts (docketship#4403). */
export function healBlocked(automation: readonly AutomationRecord[], subject: string, invariant: string, now: Date, cause?: string): boolean {
  const rule = healRule(invariant)
  return automation.some((r) => r.rule === rule && r.threadId === subject && (cause === undefined || r.key === cause) && now.getTime() - Date.parse(r.at) < HEAL_CAP_MS)
}

/** The heal records of the last {@link HEAL_WINDOW_DAYS} days, counted by invariant. Every invariant in {@link HEAL_INVARIANTS} is listed, at 0 when it has not repaired. A story-filing record (`heal:<invariant>:story`) and a closed-story record (`:closed`, `:quiet`) are not repairs and are not counted. */
export function healCounts(automation: readonly AutomationRecord[], now: Date): Record<string, number> {
  const since = now.getTime() - HEAL_WINDOW_DAYS * 86_400_000
  const counts: Record<string, number> = Object.fromEntries(Object.keys(HEAL_INVARIANTS).map((invariant) => [invariant, 0]))
  for (const r of automation) {
    if (!isHealRule(r.rule) || isMarkerRule(r.rule) || Date.parse(r.at) <= since) continue
    const invariant = invariantOf(r.rule)
    counts[invariant] = (counts[invariant] ?? 0) + 1
  }
  return counts
}

const STORY_SUFFIX = ':story'

/** docketship#2610: the rule of the record that says an invariant filed its defect story, so the filing is capped like a repair. */
export const storyRule = (invariant: string): HealRule => healRule(`${invariant}${STORY_SUFFIX}`)

const isStoryRule = (rule: HealRule): boolean => rule.endsWith(STORY_SUFFIX)

const CLOSED_SUFFIX = ':closed'
const QUIET_SUFFIX = ':quiet'

/** docketship#172: the rule of the record that says a self-heal story for `invariant` closed with a merged PR. Its `threadId` is the story's key, its `key` the merged PR (`owner/repo#N`) and its `value` the merge time. */
export const closedRule = (invariant: string): HealRule => healRule(`${invariant}${CLOSED_SUFFIX}`)

/** docketship#172: the rule of the record that says the hub commented that the repair stopped, once per closed story. */
export const quietRule = (invariant: string): HealRule => healRule(`${invariant}${QUIET_SUFFIX}`)

/** A record that is bookkeeping about a story, not a repair: the filing, the close and the quiet comment. */
const isMarkerRule = (rule: HealRule): boolean => [STORY_SUFFIX, CLOSED_SUFFIX, QUIET_SUFFIX].some((suffix) => rule.endsWith(suffix))

/** What the hub says about an invariant it repairs: the repair, its default reversal, and the test that names it in a filed story's Done when. */
export interface HealInvariantInfo {
  repair: string
  reversal: string
  test: string
}

/** The invariants the hub repairs (reqts/self-healing.md). An invariant not listed here reads as `Repaired <invariant>` with no default reversal. */
export const HEAL_INVARIANTS: Readonly<Record<string, HealInvariantInfo>> = {
  'record-not-final': {
    repair: 'Wrote the final status with the record',
    reversal: 'Mark the record pending again in the shared automation set',
    test: 'tests/integration/hub/heal-record-not-final.test.ts',
  },
  'issue-stale': {
    repair: 'Marked the issue row "possibly done or obsolete"',
    reversal: 'No GitHub change; the note clears when the issue closes',
    test: 'tests/integration/hub/heal-issue-stale.test.ts',
  },
  'claim-stuck': {
    repair: 'Released a merge or effect claim nothing confirmed',
    reversal: 'None needed: any pass takes the effect claim again, and a claim that lapses frees itself',
    test: 'tests/integration/hub/heal-claim-stuck.test.ts',
  },
  'merge-stalled': {
    repair: 'Named why an auto-merge PR did not merge, and released a stuck claim when that was the blocker',
    reversal: 'No GitHub change; the note clears when the PR merges or closes',
    test: 'tests/integration/hub/heal-merge-stalled.test.ts',
  },
  'batch-tree-mismatch': {
    repair: 'Paused a repo\'s merge lane after a batch landed a base tree that differs from the tree the batch tested',
    reversal: 'Press Resume on the repo\'s merge lane; the landed commits stay on the base',
    test: 'tests/integration/hub/merge-batch.test.ts',
  },
  'batch-failed': {
    repair: 'Marked a PR red that a bisect of a failed merge batch blamed, so one Fix thread reads the failed batch run',
    reversal: 'No GitHub change; the record names one head sha, and a push gives a new sha that reads green again',
    test: 'tests/integration/hub/merge-batch-bisect.test.ts',
  },
  'queue-ejected': {
    repair: 'Marked a PR red that GitHub removed from its merge queue, so one Fix thread reads the failed queue run',
    reversal: 'No GitHub change; the record names one head sha, and a push gives a new sha that reads green again',
    test: 'tests/integration/hub/heal-queue-ejected.test.ts',
  },
  superseded: {
    repair: 'Dismissed a failed launch that an open closing PR superseded, so the row shows the PR instead of the failure',
    reversal: 'No GitHub change; the dismissed launch carried a failure and no work, and Start new launches the story again',
    test: 'tests/integration/hub/automation-launch-rules.test.ts',
  },
  'cause-cleared': {
    repair: 'Retried once a failed launch whose cause no longer holds (an instance enabled again, a worktree path clear, a new hub build)',
    reversal: 'Stop the retried thread from its row; the failed launch it replaced stays in the row log',
    test: 'tests/integration/hub/automation-launch-rules.test.ts',
  },
  'merge-cause-cleared': {
    repair: 'Cleared the refusal of a held PR whose merge GitHub refused for a repo setting, once the setting allows auto-merge, so the merge lane offers the head sha again',
    reversal: 'None needed: the record names one head sha, and GitHub refuses the merge again if the setting turns off, which writes a new refusal',
    test: 'tests/integration/hub/heal-merge-cause-cleared.test.ts',
  },
  'closed-with-open-pr': {
    repair: 'Reopened a story closed while an open PR closes it, and commented once',
    reversal: 'Close the story again, or merge or close the PR named in the comment',
    test: 'tests/integration/hub/heal-closed-with-open-pr.test.ts',
  },
  'epic-closed-unverified': {
    repair: 'Reopened an epic that GitHub closed from a merged PR\'s closing keyword with no passed verify run, and commented once',
    reversal: 'Close the epic again by hand; an owner close has no PR closer and stays closed',
    test: 'tests/integration/hub/heal-epic-closed-unverified.test.ts',
  },
  'question-on-closed-story': {
    repair: 'Dismissed the open question of a thread whose story closed, told the thread why, and settled it',
    reversal: 'Reopen the story and start a thread; the dismissed question carried no answer',
    test: 'tests/integration/hub/heal-question-on-closed-story.test.ts',
  },
  'question-on-closed-pr': {
    repair: 'Dismissed the open question of a PR thread whose PR merged or closed, told the thread why, and settled it',
    reversal: 'Reply in the thread to run it again; the dismissed question carried no answer',
    test: 'tests/integration/hub/heal-question-on-closed-pr.test.ts',
  },
  'ci-startup-failure': {
    repair: 'Reran a workflow run that failed with zero jobs',
    reversal: 'Cancel the rerun with `gh run cancel <run id>`; the first attempt had no jobs, so it holds nothing to restore',
    test: 'tests/integration/hub/heal-ci-startup-failure.test.ts',
  },
  'status-review-settle-finished': {
    repair: 'Settled a thread whose story or PR had closed or merged, from the nightly status review',
    reversal: 'Reply in the thread to run it again; the settle ended a thread whose subject was closed',
    test: 'tests/integration/hub/status-review.test.ts',
  },
  'status-review-settle-replaced': {
    repair: 'Settled a thread that a newer thread on the same story replaced, from the nightly status review',
    reversal: 'Reply in the thread to run it again; the row carries the newer thread',
    test: 'tests/integration/hub/status-review.test.ts',
  },
  'status-review-restart-review': {
    repair: 'Started a review on the current head of a PR whose newest review named an older head, from the nightly status review',
    reversal: 'Stop the review thread from its row; the PR keeps its earlier review and reads as before',
    test: 'tests/integration/hub/status-review.test.ts',
  },
  'status-review-retry-start': {
    repair: 'Pressed Retry on a row whose start had failed, from the nightly status review',
    reversal: 'Stop the thread from its row; the start that failed ran no work',
    test: 'tests/integration/hub/status-review.test.ts',
  },
  'ready-not-started': {
    repair: 'Noted a ready story that autostart had a free slot for and did not start',
    reversal: 'None needed: the note changed nothing on GitHub or in T3',
    test: 'tests/integration/hub/status-review.test.ts',
  },
  'checks-disagree': {
    repair: 'Noted a PR row that read "checks failing" while every check on its head passed on GitHub',
    reversal: 'None needed: the note changed nothing on GitHub or in T3',
    test: 'tests/integration/hub/status-review.test.ts',
  },
  'hub-resource': {
    repair: 'Wrote a CPU profile or heap snapshot to the hub state dir',
    reversal: 'Delete the file under heal/ in the hub state dir; no hub state changed',
    test: 'tests/integration/hub/heal-hub-resource.test.ts',
  },
}

/** The test file a filed story names for `invariant`. */
export const testOf = (invariant: string): string => HEAL_INVARIANTS[invariant]?.test ?? `tests/integration/hub/heal-${invariant}.test.ts`

/** One heal record as the page lists it. */
export interface HealEntry {
  invariant: string
  subject: string
  repair: string
  /** The cause that broke the invariant (the record's `key`). */
  key: string | null
  reversal: string
  /** The issue the invariant's story filing points at (URL), when it filed one in the window; null otherwise. */
  story: string | null
  at: string
}

/** The repairs of the last `windowMs` (default 24 h), newest first. `story` is the newest `heal:<invariant>:story` record's key for the invariant. */
export function healEntries(automation: readonly AutomationRecord[], now: Date, windowMs = HEAL_CAP_MS): HealEntry[] {
  const since = now.getTime() - windowMs
  const stories = new Map<string, { at: number; key: string | null }>()
  for (const r of automation) {
    if (!isHealRule(r.rule) || !isStoryRule(r.rule)) continue
    const invariant = invariantOf(r.rule).slice(0, -STORY_SUFFIX.length)
    const at = Date.parse(r.at)
    const held = stories.get(invariant)
    if (held === undefined || at > held.at) stories.set(invariant, { at, key: r.key })
  }
  return automation
    .filter((r) => isHealRule(r.rule) && !isMarkerRule(r.rule) && Date.parse(r.at) > since)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((r) => {
      const invariant = invariantOf(r.rule as HealRule)
      const info = HEAL_INVARIANTS[invariant]
      return { invariant, subject: r.threadId, repair: info?.repair ?? `Repaired ${invariant}`, key: r.key, reversal: r.value ?? info?.reversal ?? '', story: stories.get(invariant)?.key ?? null, at: r.at }
    })
}

/** docketship#4466: oldest first, a record less than 24 h after the last one counted for its subject is left out. A `perCause` cap writes one record per thread of one closed story, and they are one repair of it. */
function oncePerSubjectAndDay(records: readonly AutomationRecord[]): AutomationRecord[] {
  const counted = new Map<string, number>()
  return [...records]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .filter((r) => {
      const at = Date.parse(r.at)
      const last = counted.get(r.threadId)
      if (last !== undefined && at - last < HEAL_CAP_MS) return false
      counted.set(r.threadId, at)
      return true
    })
}

/** docketship#5355: the invariant's repair records after its newest story filing (`heal:<invariant>:story`); every repair record when it never filed one. */
export function repairsSinceFiling(automation: readonly AutomationRecord[], invariant: string): AutomationRecord[] {
  const rule = healRule(invariant)
  const story = storyRule(invariant)
  let filedAt = -Infinity
  for (const r of automation) if (r.rule === story) filedAt = Math.max(filedAt, Date.parse(r.at))
  return automation.filter((r) => r.rule === rule && Date.parse(r.at) > filedAt)
}

/**
 * docketship#5355: `escalationDue` over the repairs after the invariant's newest story filing, the test for filing a new story when none is open. The filed story holds the earlier repairs,
 * so a closed story's repairs file no second story while they stay inside the 7-day window.
 */
export function filingDue(automation: readonly AutomationRecord[], invariant: string, now: Date): boolean {
  return escalationDue(repairsSinceFiling(automation, invariant), invariant, now)
}

/** Three repairs of one invariant in 24 h, or two of one subject in 7 days: the invariant keeps breaking and its defect goes to a story. One subject's records less than 24 h apart count once. */
export function escalationDue(automation: readonly AutomationRecord[], invariant: string, now: Date): boolean {
  const rule = healRule(invariant)
  const own = oncePerSubjectAndDay(automation.filter((r) => r.rule === rule))
  const day = own.filter((r) => now.getTime() - Date.parse(r.at) < HEAL_CAP_MS)
  if (day.length >= 3) return true
  const week = own.filter((r) => now.getTime() - Date.parse(r.at) < HEAL_WINDOW_DAYS * 86_400_000)
  const perSubject = new Map<string, number>()
  for (const r of week) perSubject.set(r.threadId, (perSubject.get(r.threadId) ?? 0) + 1)
  return [...perSubject.values()].some((n) => n >= 2)
}

/**
 * The note a row shows after a heal marked it: the newest `heal:issue-stale` record of the subject names the merged PR, the newest `heal:merge-stalled` record names why an auto-merge PR did not merge
 * (docketship#2610). The newer of the two wins; null when the subject has neither.
 */
export function staleNoteOf(automation: readonly AutomationRecord[], subject: string): string | null {
  return staleNoteIndexOf(automation)(subject)
}

/**
 * `staleNoteOf` for many subjects over one ledger: one pass over `automation` builds the newest note per subject, so each lookup is a map read (a row list of thousands read the whole ledger once per row before).
 * The first of two records with the same `at` wins, as in `staleNoteOf`'s scan.
 */
export function staleNoteIndexOf(automation: readonly AutomationRecord[]): (subject: string) => string | null {
  const stale = healRule('issue-stale')
  const stalled = healRule('merge-stalled')
  const newest = new Map<string, { at: number; note: string }>()
  for (const r of automation) {
    if ((r.rule !== stale && r.rule !== stalled) || r.key === null) continue
    const at = Date.parse(r.at)
    const held = newest.get(r.threadId)
    if (held === undefined || at > held.at) newest.set(r.threadId, { at, note: r.rule === stalled ? `merge stalled: ${r.key}` : `possibly done or obsolete: ${r.key}` })
  }
  return (subject) => newest.get(subject)?.note ?? null
}
