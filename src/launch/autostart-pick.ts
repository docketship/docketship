// docketship#2259: the autostart pick with its inputs, shared by the bridge's tick (src/app/autostart-tick.ts) and the hub's launch runner (packages/hub/src/automation-launch.ts).
// Each caller reads its own rows, issues, limits and counts; the allowlist gate, the repo rank, the hourly budget and `pickAutostartOps` are one piece of code.
import { flatten, type RepoOrder } from '../core/story-order.js'
import type { IssueFacts, LaunchRecord, AutomationRecord, PolicySnapshot, Row, SubjectKey } from '../core/model.js'
import { autostartBudget, autostartThreadCap, type EffectiveLimits } from '../limits/effective.js'
import { listedAutostart, pickAutostartOps, type AutostartInput, type AutostartOp } from './autostart.js'
import type { RunningCounts } from './start-queue.js'

/** `policyOf` for the autostart-gated ticks: with the allowlist set, an unlisted repo has no `autostart` and a listed repo gets the default when its policy sets none. */
export function gatedPolicy(policy: Pick<PolicySnapshot, 'repos'> | undefined, list: readonly string[] | null): AutostartInput['policyOf'] {
  return (repo) => {
    const own = policy?.repos[repo.toLowerCase()]
    return list === null ? own : { autostart: listedAutostart(own?.autostart, list, repo).autostart }
  }
}

/**
 * docketship#4855: the `autostart.max` of a repo whose lessons are promoted with no press, or null for any other repo. Such a repo's story policy resolves `merge: true` (`auto_merge` and
 * `risk: low`), so the hub merges the rule PR itself, and it has autostart, so the hub starts threads in it.
 */
export function lessonPromoteMax(policy: Pick<PolicySnapshot, 'repos'> | undefined, list: readonly string[] | null, repo: string): number | null {
  const own = policy?.repos[repo.toLowerCase()]
  if (own === undefined || !own.autoMerge || own.risk !== 'low') return null
  return gatedPolicy(policy, list)(repo)?.autostart?.max ?? null
}

export interface AutostartPickInput {
  list: readonly string[] | null
  limits: EffectiveLimits
  /** Autostarts this machine, or (on the hub) every machine, made in the last hour; null when they could not be counted. */
  ownLastHour: number | null
  peerLastHour: number | null
  /** What a peer runs now; 0 when no peer applies. */
  peerRunning: number
  /** Launches that answered and whose thread the rows do not show yet; each holds a slot of the cap. Default 0. */
  extraRunning?: number
  rows: readonly Row[]
  issues: readonly IssueFacts[]
  /** docketship#3833: the open PRs, for `autostart.pr_backlog_max`. Absent: no repo is held. */
  prs?: AutostartInput['prs']
  policy: Pick<PolicySnapshot, 'repos'> | undefined
  queued: (key: SubjectKey) => boolean
  automation: readonly AutomationRecord[]
  launches: readonly LaunchRecord[]
  now: Date
  /** docketship#2703: the running-thread counts the caller maintains, so `rows` may hold only the candidate rows. Absent: counted over `rows`. */
  running?: RunningCounts
  /** docketship#2952: a repo's priority order (`owner/repo`, any case), or null when the owner has not ordered it. Absent: no repo has one. */
  storyOrderOf?: (repo: string) => RepoOrder | null
}

/** docketship#2952: `storyRank` over the repos' orders, each flattened once per pick. */
function storyRankOf(orderOf: (repo: string) => RepoOrder | null): (repo: string, story: string) => number | null {
  const ranks = new Map<string, Map<string, number>>()
  return (repo, story) => {
    let byStory = ranks.get(repo.toLowerCase())
    if (byStory === undefined) {
      const order = orderOf(repo)
      byStory = new Map((order === null ? [] : flatten(order)).map((s, i) => [s, i + 1]))
      ranks.set(repo.toLowerCase(), byStory)
    }
    return byStory.get(story) ?? null
  }
}

/** The rows to press Start (or repro) on, oldest first within repo rank, as many as the thread cap, each repo's `autostart.max` and the hourly budget allow. */
export function pickAutostart(input: AutostartPickInput): Array<{ key: SubjectKey; op: AutostartOp }> {
  return pickAutostartOps({
    rankOf: (repo) => listedAutostart(undefined, input.list, repo).rank,
    ...(input.storyOrderOf === undefined ? {} : { storyRank: storyRankOf(input.storyOrderOf) }),
    slotBudget: autostartBudget(input.limits, input.ownLastHour, input.peerLastHour),
    rows: input.rows,
    issues: input.issues,
    ...(input.prs === undefined ? {} : { prs: input.prs }),
    policyOf: gatedPolicy(input.policy, input.list),
    maxThreads: autostartThreadCap(input.limits, input.peerRunning) - (input.extraRunning ?? 0),
    queued: input.queued,
    automation: input.automation,
    launches: input.launches,
    now: input.now,
    ...(input.running === undefined ? {} : { running: input.running }),
  })
}
