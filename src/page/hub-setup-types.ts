// docketship#2347: what the hub's `setup` and `story-budget` services answer, as the setup page reads them. Types only, so the browser bundle carries none of the hub's code.
import type { StoryBudgetLimits } from '../budget/story-budget-limits.js'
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

export interface HubStoryBudgetView {
  limits: StoryBudgetLimits
  defaults: StoryBudgetLimits
  overridden: boolean
  problems: string[]
}
