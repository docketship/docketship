import type { StatFailure, StatRow } from '../stats-types.js'

// docketship#5082 (reqts/v2-subpages.md, Stats): the numbers behind /v2/stats, from the hub's per-step statistics (`GET /api/replay/stats`). The layout is the approved mockup's (`reqts/mockups/v2-subpages/stats.html`).

/** A step fails or loops "a lot" at this rate or more: the mockup draws its bar amber and its figure bold. */
export const FLAG_RATE = 0.1
/** The steps table opens with this many rows; SHOW N MORE STEPS opens the rest. */
export const STEPS_SHOWN = 20
/** The Fails most and Loops most lists hold this many steps. */
const SIDE_SHOWN = 4

export const durationText = (ms: number): string => (ms < 1000 ? `${ms} ms` : ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`)
/** A non-zero rate that rounds to 0% reads `<1%`, so a failing step never shows the same `0%` as a clean one. */
export const percentText = (rate: number | null): string => (rate === null ? 'n/a' : rate > 0 && rate < 0.005 ? '<1%' : `${Math.round(rate * 100)}%`)
/** The table's fixed columns in px (every column but STEP) and the gap between columns: the STEP column gets what the row leaves over. */
export const STEP_COLUMNS_PX = [58, 70, 70, 150, 62, 66, 104] as const
export const STEP_GAP_PX = 12
/** A bar's fill, in percent of its track: the rate itself, at most the whole track. */
export const barWidth = (rate: number): number => Math.min(100, Math.max(0, rate * 100))

/** A thread's chip label: `#N` for an issue number, else the first group of the uuid that ends a `dk.<story>.<uuid>` id (its first eight characters), else the id. */
export function threadLabel(id: string): string {
  const issue = /^#?(\d+)$/.exec(id)
  if (issue !== null) return `#${issue[1]}`
  const dotted = id.split('.')
  if (dotted.length < 2) return id
  return (dotted[dotted.length - 1] ?? id).split('-')[0] ?? id
}

/** A thread's chip label: the subject (`owner/repo#N`) the hub knows for it, else its short id. */
export const threadSubject = (id: string, subjects: Readonly<Record<string, string>> | undefined): string => subjects?.[id] ?? threadLabel(id)

/** The failure time as `YYYY-MM-DD HH:MM` (UTC), as the journal stores it. */
export const failureTime = (at: string): string => `${at.slice(0, 10)} ${at.slice(11, 16)}`

/** One sentence per rule the hub's automation records (the `rule.<name>` and `delivery.<name>` journal kinds): every name in `RULE_NAMES` (`src/core/model.ts`) plus `park-waiting`. `heal:<invariant>` rules take the prefix sentence in `ruleDescription`. */
const RULE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'settle-on-done': 'Settles a thread that said its Done-when holds.',
  'settle-superseded': 'Settles an older thread once a newer thread carries the same story.',
  'settle-closed': 'Settles the threads of an issue or pull request that is already closed.',
  'settle-blocked': 'Settles a thread whose story waits on a merge, a person, a date or its children, and records the wait on the story.',
  'settle-untyped': 'Settles a thread that ended without naming its kind of ending.',
  'settle-stalled': 'Settles a thread whose run stalled before its first reply.',
  'settle-guard': 'Settles a thread because a budget or stop cap ran out.',
  'guard-ask': 'Sends a thread the reason its question was denied, as its next turn.',
  'settle-hand': 'Settles a thread the owner started by hand once its work is done.',
  'settle-undelivered': 'Settles a thread whose last message never arrived.',
  'settle-cancelled': 'Settles a thread whose run T3 cancelled.',
  'settle-row': 'Records the owner pressing Settle on a row, so the archive retries if it failed.',
  'archive-quiet': 'Asks the agent to archive a settled thread that has gone quiet.',
  'close-claimed': 'Closes a story whose thread claimed it done and whose pull request merged.',
  'close-epic': 'Closes an epic once all of its stories are done.',
  'close-superseded': 'Closes the stories a merged pull request supersedes.',
  'reviewer-nudge': 'Reminds the reviewers of a pull request that has waited on them.',
  'approval-nudge': 'Reminds the reviewers of an approval gate that a story or pull request has waited on past its nudge_after.',
  'stop-request': 'Records the owner pressing Stop on a row.',
  'budget-stop': 'Stops a run that spent its hour budget, once per run.',
  'stop-wakes': 'Stops the wake messages to a thread after its settle.',
  goal: 'Sends a thread its goal condition as a message.',
  wake: 'Wakes a thread that waits on a pull request result.',
  'wake-observation': 'Records when the hub reads a waiting pull request next.',
  'wake-parked': 'Parks a thread that got the same wake several times in a row.',
  nudge: 'Reminds a thread that has gone quiet to carry on.',
  'auto-merge': 'Merges a pull request whose checks are green and whose policy allows it.',
  'merge-queued': 'Records that a pull request entered the merge queue at a head sha.',
  'merge-landed': 'Records that a queued pull request merged.',
  'merge-pause': 'Pauses a repo\'s merge lane at the owner\'s request.',
  'merge-resume': 'Resumes a repo\'s paused merge lane.',
  'merge-updated': 'Records the lane updating a pull request\'s branch to the base.',
  retry: 'Starts a thread again after it failed to launch.',
  'config-retry': 'Retries a launch once after it was blocked by a disabled provider instance.',
  'internal-retry': 'Retries a launch once, 10 minutes after it failed with an internal error.',
  'review-relaunch': 'Relaunches a Review thread that T3 never listed, once.',
  'outage-retry': 'Retries a Fix run once, 30 minutes after it failed in an API outage.',
  recurring: 'Files the story a repo\'s recurring entry is due for.',
  'status-review': 'Writes the daily status review\'s report of stalls across every tracked repo.',
  'status-review-dismissed': 'Records that the owner dismissed the morning card an earlier build showed.',
  'ready-approval-answered': 'Records the answer to the ready-stories question, so docketship asks about those stories once.',
  'verify-armed': 'Records that a repo\'s policy gained or dropped its verify command.',
  restore: 'Restores a thread whose worktree is gone, once.',
  fix: 'Starts a Fix thread for a red pull request.',
  'fix-exhausted': 'Records that a red pull request has no Fix left on its head.',
  'fix-deferred': 'Holds a Fix back until its pull request may take one.',
  'fix-relaunch': 'Starts a Fix thread again after the first one never ran.',
  'fix-rerun': 'Reruns a failed check on a pull request before a Fix.',
  'fix-noop-base': 'Records a Fix that ended without a push on a given base.',
  'fix-base-retry': 'Spends the one more Fix after the base branch moved.',
  'fix-escalated': 'Starts one more Fix on the escalation model after two Fixes pushed nothing.',
  'develop-red': 'Records that develop was seen red.',
  'develop-green': 'Records that develop was seen green.',
  'stale-red-update': 'Updates a pull request whose red check predates a fix on develop.',
  'ai-review': 'Starts a review thread for a pull request.',
  'moscow-review': 'Starts a review thread for a red pull request that fails the MoSCoW review check.',
  'moscow-status': 'Writes the MoSCoW review success status for a head whose review found no open Must or Should.',
  'ai-fix': 'Starts a fix thread for a failed pull request.',
  'done-check': 'Runs a story\'s Done-when checks.',
  'done-check-finished': 'Records that a Done-when check run reported back.',
  'post-merge': 'Runs a story\'s post-merge check on the merge commit.',
  'post-merge-fix': 'Starts a Fix thread for a merge commit whose post-merge check failed.',
  'post-merge-intent': 'Records the merge commit and checkout a post-merge check will run on.',
  'looks-done': 'Dry-runs an open story\'s Done-when at a merge commit and asks the owner to close it when every item that can run passed.',
  'looks-done-pass': 'Records that the hub has read a merge for open stories it may have met.',
  'quota-lane': 'Blocks a provider lane after a thread ended on a quota error.',
  'quota-instance': 'Blocks one provider account after a quota error.',
  'lane-ok': 'Clears a lane block after a thread ran on it again.',
  'quota-relaunch': 'Starts again a thread that stopped on a quota error.',
  'epic-verify': 'Starts a verify thread for an epic whose children are all done.',
  'brief-rewrite': 'Starts a thread that rewrites a stored brief that breaks the Recommendation rule.',
  'parked-answer': 'Starts an Answer thread that decides a parked question.',
  'adopt-orphan': 'Starts a thread that files an idle issue under an epic.',
  'recommendation-write': 'Starts a thread that writes the missing recommendation on an answer card.',
  'brief-defect': 'Records a question a thread asked that is outside the owner-only list.',
  batch: 'Records a merge batch moving to its next state.',
  'batch-candidate': 'Records the candidate sha a batch check ran on.',
  'shared-check-intent': 'Records that the hub means to run a shared check.',
  'shared-check-issue': 'Records the issue filed for a failing shared check.',
  'shared-check-wait': 'Records that the hub waits on a shared check.',
  'verify-gate': 'Runs a repo\'s verify command before settling a done claim.',
  'verify-feedback': 'Sends a thread the output of a failed verify command.',
  'status-rerun': 'Reruns the workflow behind a status that stayed pending for 24 hours.',
  'fix-closed': 'Records the owner closing a pull request, so the hub does not close it again.',
  'story-reopened': 'Records the owner reopening a story, so an older thread cannot close it.',
  'park-waiting': 'Parks a thread whose question has waited on the owner past the park time.',
}

/** The sentence for a rule name, or null for a name the hub does not define. */
function ruleDescription(name: string): string | null {
  if (name.startsWith('heal:')) return `Repairs the ${name.slice(5)} invariant the hub found broken.`
  return RULE_DESCRIPTIONS[name] ?? null
}

/** Step kinds the journal writes: `rule.*` and `delivery.*` (automation), `launch.*` and `verb.*` (row actions), `attempts.*`, `t3.*` (what T3 reported) and `budget.*`. */
export function stepDescription(kind: string): string {
  const dot = kind.indexOf('.')
  const head = dot === -1 ? kind : kind.slice(0, dot)
  const name = dot === -1 ? '' : kind.slice(dot + 1)
  switch (head) {
    case 'rule':
      return `Rule ${name}: ${ruleDescription(name) ?? `the automation rule ${name} decided to act on a thread.`}`
    case 'delivery':
      return `Delivery of rule ${name}: ${ruleDescription(name) ?? `sends the message the ${name} rule decided on to its thread.`}`
    case 'launch':
      return `A launch action (${name}) that starts a thread from a row.`
    case 'verb':
      return `A row action (${name}) the owner pressed on a row.`
    case 'attempts':
      return `A parallel-attempts action (${name}).`
    case 't3':
      return `Something T3 reported about a thread (${name}), such as a message or a run starting or ending.`
    case 'budget':
      return `A launch budget record (${name}).`
    default:
      return `A journal event of kind ${kind}.`
  }
}

export type ThreadOutcome = 'failed' | 'refused' | 'looped'

/** A thread a step fired on, with the outcomes the hub recorded for it on this step. */
interface ThreadChip {
  id: string
  outcomes: ThreadOutcome[]
}

export interface StepLine {
  kind: string
  count: number
  median: string
  p90: string
  /** Zero is drawn faint, like the mockup's `0 ms`. */
  medianZero: boolean
  p90Zero: boolean
  failureRate: number
  failure: string
  refused: string
  refusedRate: number
  loop: string
  loopRate: number | null
  failing: boolean
  looping: boolean
  threadIds: readonly string[]
  subjects: Readonly<Record<string, string>>
  recentFailures: readonly StatFailure[]
  /** Every thread of the step: failed ones first, then refused, then looped, then the rest. */
  threads: readonly ThreadChip[]
}

export interface StatsV2Model {
  steps: StepLine[]
}

/** The step's threads, the failed ones first, then the refused, then the looped, then the rest in the hub's order, each with its outcomes. */
function orderedThreads(r: StatRow): ThreadChip[] {
  const outcomes = new Map<string, ThreadOutcome[]>()
  const note = (ids: readonly string[], outcome: ThreadOutcome): void => {
    for (const id of ids) outcomes.set(id, [...(outcomes.get(id) ?? []), outcome])
  }
  note(r.failedThreadIds, 'failed')
  note(r.refusedThreadIds, 'refused')
  note(r.loopThreadIds, 'looped')
  const ids = [...new Set([...r.failedThreadIds, ...r.refusedThreadIds, ...r.loopThreadIds, ...r.threadIds])]
  return ids.map((id) => ({ id, outcomes: outcomes.get(id) ?? [] }))
}

/** Worst first, in the hub's own order (`packages/hub/src/replay-stats.ts`): failure rate, then how often the step fired, then its name. */
export function statsV2Model(rows: readonly StatRow[]): StatsV2Model {
  const steps = rows.map((r): StepLine => ({
    kind: r.kind,
    count: r.count,
    median: durationText(r.medianMs),
    p90: durationText(r.p90Ms),
    medianZero: r.medianMs === 0,
    p90Zero: r.p90Ms === 0,
    failureRate: r.failureRate,
    failure: percentText(r.failureRate),
    refused: percentText(r.refusedRate),
    refusedRate: r.refusedRate,
    loop: percentText(r.loopRate),
    loopRate: r.loopRate,
    failing: r.failureRate >= FLAG_RATE,
    looping: r.loopRate !== null && r.loopRate >= FLAG_RATE,
    threadIds: r.threadIds,
    subjects: r.subjects ?? {},
    recentFailures: r.recentFailures ?? [],
    threads: orderedThreads(r),
  }))
  steps.sort((a, b) => b.failureRate - a.failureRate || b.count - a.count || a.kind.localeCompare(b.kind))
  return { steps }
}

export interface StatusParts {
  steps: number
  failing: number
  /** The lowest failure rate among the failing steps, as a percent text; null when none fails. */
  failingFrom: string | null
  looping: number
  /** Steps whose loop rate the hub could measure (`loopRate` is not null). */
  loopTracked: number
}

export function statusParts(model: StatsV2Model): StatusParts {
  const failing = model.steps.filter((s) => s.failing)
  const lowest = failing.reduce<number | null>((low, s) => (low === null || s.failureRate < low ? s.failureRate : low), null)
  return { steps: model.steps.length, failing: failing.length, failingFrom: lowest === null ? null : percentText(lowest), looping: model.steps.filter((s) => s.looping).length, loopTracked: model.steps.filter((s) => s.loopRate !== null).length }
}

export interface SideLine {
  kind: string
  percent: string
  /** The bar's fill in percent of its track. */
  width: number
  flagged: boolean
  step: StepLine
  /** The sample the rate is out of: runs for a failure rate, threads for a loop rate. */
  sample: string
  /** The percent where the bar's track ends (the next ten above the largest rate in the list). */
  ceiling: number
}

/** The top steps by one rate, non-zero only (a rate under 1% still counts). A bar's track ends at the next ten percent above the largest rate (69% → 70, 33% → 40, 0.4% → 10), as the mockup draws it. */
export function sideList(steps: readonly StepLine[], by: 'failure' | 'loop'): SideLine[] {
  const rateOf = (s: StepLine): number => (by === 'failure' ? s.failureRate : (s.loopRate ?? 0))
  const top = steps.filter((s) => rateOf(s) > 0).sort((a, b) => rateOf(b) - rateOf(a) || a.kind.localeCompare(b.kind)).slice(0, SIDE_SHOWN)
  const largest = top[0] === undefined ? 0 : rateOf(top[0]) * 100
  const ceiling = Math.max(10, Math.ceil(largest / 10) * 10)
  const sampleOf = (s: StepLine): string => (by === 'failure' ? `${s.count} ${s.count === 1 ? 'run' : 'runs'}` : `${s.threadIds.length} ${s.threadIds.length === 1 ? 'thread' : 'threads'}`)
  return top.map((s) => ({ kind: s.kind, percent: percentText(rateOf(s)), width: (rateOf(s) * 100 / ceiling) * 100, flagged: rateOf(s) >= FLAG_RATE, step: s, sample: sampleOf(s), ceiling }))
}
