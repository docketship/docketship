// docketship#2347: what the hub's `setup` and `story-budget` services answer, as the setup page reads them. Types only, so the browser bundle carries none of the hub's code.
import type { StoryBudgetLimits } from '../budget/story-budget-limits.js'
import type { EvalNightReport } from '../core/eval-scores.js'
import type { ServerStopSetting } from '../core/server-stop.js'
import type { ModelTable } from '../model-select/types.js'

export interface HubSetupView {
  github: { ok: boolean; login: string | null; problem: string | null }
  /** docketship#5156: whether the hub holds a usable GitHub App key; false: the hub reads every repo through the `gh` login. */
  githubApp: boolean
  /** docketship#5197: whether the hub machine runs no agent of its own (`setup --hub-only`). */
  hubOnly: boolean
  machines: Array<{ id: string; label: string; connected: boolean }>
  defaults: { machineMaxThreads: number; machineAutostartsPerHour: number; storyBudget: StoryBudgetLimits }
  models: { table: ModelTable; changed: string[]; providers: number }
  /** The registry's repos, then the user's GitHub repos and their organisations' repos the registry does not list (`inRegistry: false`). */
  repos: Array<{ repo: string; watching: boolean; inRegistry: boolean }>
  reposProblem: string | null
  completedAt: string | null
}

/** docketship#350: the preview server limits, as the hub's `server-stop` service answers them. */
export interface HubServerStopView extends ServerStopSetting {
  defaults: ServerStopSetting
}

/** docketship#303: the daily status review's setting, and its newest reports as the hub's `status-review` service answers them. */
interface HubStatusReviewSetting {
  enabled: boolean
  /** The UTC time of day, `HH:MM`. */
  time: string
}

/** The body of `POST /api/status-review:save`. */
export type HubStatusReviewSave = HubStatusReviewSetting

interface HubStatusReviewRepairResult {
  repair: 'settleFinished' | 'settleReplaced' | 'restartReview' | 'retryStart'
  subject: string
  threadId?: string
  result: 'repaired' | 'skipped' | 'failed' | 'capped' | 'left'
  detail: string
}

interface HubStatusReviewStall {
  kind: 'owner-blocker' | 'stale-review' | 'checks-disagree' | 'ready-no-thread' | 'needs-approval' | 'start-failed' | 'thread-outlives-subject' | 'thread-superseded' | 'thread-ended-silent' | 'owner-step-waiting' | 'after-merge-step'
  subject: string
  threadId?: string
  repair?: 'settle' | 'restart' | 'review' | 'retry'
  headSha?: string
  failure?: string
  held?: number
  detail: string
  clears: string
}

type HubStatusReviewReport = { dueAt: string; kind: 'report'; stalls: HubStatusReviewStall[]; repairs?: HubStatusReviewRepairResult[]; stories?: string[]; evals?: EvalNightReport } | { dueAt: string; kind: 'skipped'; error: string }

export interface HubStatusReviewView extends HubStatusReviewSetting {
  defaults: HubStatusReviewSetting
  reports: HubStatusReviewReport[]
}

export interface HubStoryBudgetView {
  limits: StoryBudgetLimits
  defaults: StoryBudgetLimits
  overridden: boolean
  problems: string[]
}
