import type { PageHealth } from '../core/page-rows-types.js'
import type { StoryBudgetLimits } from '../budget/story-budget-limits.js'
import type { ThreadLimits } from '../limits/store.js'
import type { ProviderInstance } from '../config/config.js'
import type { ModelSelectConfig, ModelTable } from '../model-select/types.js'
import type { ProjectSummary } from '../config/project-path.js'
import type { ServerStopSetting } from '../core/server-stop.js'
import type { HubServerStopView, HubStatusReviewSave, HubStatusReviewView, HubStoryBudgetView } from './hub-setup-types.js'
import type { ThreadResult } from './page-state.js'
import type { TailnetAccess } from '../host/tailnet-access.js'
import type { Viewer } from './views-api.js'

// The server response shapes the `/settings` page reads. `ThreadLimits` comes from the limits store as a type import, which the browser bundle erases.

type TemplateSourceName = 'default' | 'repo' | 'personal'

/** #282: the variable names a template for the action may use, for one kind of row (`any`: every row supplies the same names). */
export interface VariableList {
  kind: 'issue' | 'pr' | 'any'
  names: string[]
  /** Names only some rows of the kind supply; a template naming one falls back to the next layer on a row without it. */
  some?: string[]
}


export interface TemplateEntry {
  action: string
  label: string
  source: TemplateSourceName
  /** The text that applies now: the personal copy, else the repo template, else the packaged default. */
  text: string
  variables: VariableList[]
}

/** docketship#4092: one repo's `auto_merge` and `risk`. */
interface CeilingGate { auto_merge: boolean; risk: string }

/** docketship#4092: the body of `GET /api/policy-ceiling`: the workspace ceiling, and each repo's declared and effective values. */
export interface PolicyCeilingView {
  ceiling: { auto_merge?: boolean; risk?: string }
  repos: Array<{ repo: string; declared: CeilingGate; effective: CeilingGate; capped: boolean }>
}

export interface SettingsApi {
  projects(): Promise<ProjectSummary[]>
  templates(project: string): Promise<{ repo: string | null; templates: TemplateEntry[] }>
  /** The rows a preview can render for. */
  rows(project: string): Promise<{ id: string; title: string }[]>
  save(action: string, text: string): Promise<void>
  remove(action: string): Promise<void>
  /** Rejects with the bridge's message, which names an unknown variable. */
  preview(action: string, id: string, text: string): Promise<{ text: string; source: TemplateSourceName }>
  /** #411: `GET /api/me/prefs`, the bridge's preference map. */
  loadPrefs(): Promise<Record<string, string>>
  /** #411: `PUT /api/me/prefs/:key`. */
  savePref(key: string, value: string): Promise<void>
  /** #1863: `POST /api/theme-setup`, the "Match T3" entry of the Theme select. Absent in a fake that has no sync; the entry then appears only after a report is saved. */
  syncTheme?(): Promise<ThreadResult>
  /** #1863: `GET /api/theme-setup`, when the saved T3 theme report arrived. */
  themeReportedAt?(): Promise<string | null>
  /** #651: `GET /api/tailnet-access`, the addresses another device on the tailnet opens the picker at. */
  tailnetAccess(): Promise<TailnetAccess>
  /** TEAM-666 (#666): `GET /api/me/viewer`, the login `gh` is signed in as and the role the default config's members list gives it. */
  viewer(): Promise<Viewer>
  /** `GET /api/limits/model-select`: the autostart selector's effective threshold and tier x lane table. */
  modelSelect(): Promise<ModelSelectView>
  /** `PUT /api/limits/model-select`: resolves with the bridge's warnings (a model this machine's T3 catalog does not list); the card shows the same text under each cell. */
  saveModelSelect(config: ModelSelectConfig): Promise<{ warnings: string[] }>
  /** `DELETE /api/limits/model-select`: drops the override. */
  resetModelSelect(): Promise<void>
  /** `GET /api/limits`: the saved thread limits, the numbers in force, this machine's usage and the peer's state. */
  limits(machine?: string): Promise<LimitsView>
  /** `PUT /api/limits`: rejects with the bridge's `error` text on a 400. */
  saveLimits(limits: ThreadLimits, machine?: string): Promise<LimitsView>
  /** `DELETE /api/limits`: drops the override. */
  resetLimits(): Promise<void>
  /** docketship#4092: the hub's `GET /api/policy-ceiling`. Resolves null on a page that names no hub. */
  policyCeiling?(): Promise<PolicyCeilingView | null>
  /** docketship#2417: the hub's `GET /api/story-budget`, the launches, turns and hours one story may spend, with the defaults and any saved value the hub could not use. */
  storyBudget(): Promise<HubStoryBudgetView>
  /** docketship#2417: the hub's `POST /api/story-budget:save`; resolves with the budget as it stands, rejects with the hub's message. */
  saveStoryBudget(limits: Partial<StoryBudgetLimits>): Promise<HubStoryBudgetView>
  /** docketship#2417: the hub's `POST /api/story-budget:reset`: drops the saved budget. */
  resetStoryBudget(): Promise<void>
  /** docketship#350: the hub's `GET /api/server-stop`, how long a quiet thread's preview servers stay up. */
  serverStop(): Promise<HubServerStopView>
  /** docketship#350: the hub's `POST /api/server-stop:save`; resolves with the view as it stands, rejects with the hub's message. */
  saveServerStop(setting: ServerStopSetting): Promise<HubServerStopView>
  /** docketship#303: the hub's `GET /api/status-review`, the daily status review's setting and newest reports. */
  statusReview(): Promise<HubStatusReviewView>
  /** docketship#303: the hub's `POST /api/status-review:save`; resolves with the view as it stands, rejects with the hub's message. */
  saveStatusReview(setting: HubStatusReviewSave): Promise<HubStatusReviewView>
  /** #905, docketship#2362: the hub's `GET /api/repo-settings`, every repo with its switch. */
  repos(): Promise<RepoSwitch[]>
  /** #905, docketship#2362: the hub's `PATCH /api/repo-settings/{repo}`: resolves with the list as it stands; rejects with the hub's message. */
  setRepoEnabled(repo: string, enabled: boolean, remind?: boolean): Promise<RepoSwitch[]>
  /** The hub's `GET /api/repo-settings/offered`: the GitHub repos its gh lists that the registry lacks, and gh's failure text when the list is empty or partial. */
  offeredRepos(): Promise<OfferedRepos>
  /** The hub's `POST /api/repo-settings:add`: adds each repo to the registry and switches it on; resolves with the list as it stands, rejects with the hub's message. */
  addRepos(repos: string[]): Promise<RepoSwitch[]>
  /** docketship autostart-allowlist: `GET /api/repos/autostart`, the ordered list autostart may start in (`set` false: unset, policy alone decides). */
  autostartRepos(): Promise<AutostartRepos>
  /** docketship autostart-allowlist: `PUT /api/repos/autostart` then the list as it stands; rejects with the bridge's message (a repo the registry does not list). */
  saveAutostartRepos(repos: string[]): Promise<AutostartRepos>
  /** #1122, #1172, docketship#2362: one health row per repo the hub serves, from the hub's `GET /api/repo-settings`; the hub holds no sync lease, so it is never stale. */
  syncHealth(): Promise<SyncHealth>
  /** #3298: the hub's `GET /api/sessions`, the browser sign-ins it holds; null when the page shell names no hub. Absent in a fake with no sessions card. */
  sessions?(): Promise<HubSession[] | null>
  /** #3298: the hub's `POST /api/sessions/{id}:revoke`: ends one browser session; rejects with the hub's message. */
  revokeSession?(id: string): Promise<void>
  /** #3370: the hub's `GET /account/passkey`; null when the page shell names no hub. Absent in a fake with no passkeys card. */
  passkeys?(): Promise<HubPasskeys | null>
  /** #3370: registers a passkey through the #3299 routes; rejects with the hub's message or the browser prompt's failure. */
  registerPasskey?(): Promise<void>
  /** #3373: the hub's `GET /api/api-tokens`, the named API tokens it holds, oldest first and without their text; null when the page shell names no hub. Absent in a fake with no API tokens card. */
  apiTokens?(): Promise<HubApiToken[] | null>
  /** #3373: the hub's `POST /api/api-tokens`. The answer carries the token text, which no later read does; rejects with the hub's message. */
  createApiToken?(name: string, scope: HubApiTokenScope): Promise<HubApiToken & { token: string }>
  /** #3373: the hub's `POST /api/api-tokens/{id}:revoke`: the token answers 401 from the next request on; rejects with the hub's message. */
  revokeApiToken?(id: string): Promise<void>
  /** docketship#5126: the hub's `GET /api/system/health`; null when the page shell names no hub. Absent in a fake with no System card. */
  systemHealth?(): Promise<PageHealth | null>
}

export type HubApiTokenScope = 'read' | 'write'

/** #3373: one named API token as `GET /api/api-tokens` lists it. `id` is the token's SHA-256 digest. */
export interface HubApiToken {
  id: string
  name: string
  scope: HubApiTokenScope
  createdAt: string
}

/** #3370: what `GET /account/passkey` answers: how many passkeys the owner has registered, and whether the hub has a `hub.origin` for one to bind to. */
export interface HubPasskeys {
  count: number
  configured: boolean
}

/** #3298: one browser sign-in as `GET /api/sessions` lists it. */
export interface HubSession {
  id: string
  createdAt: string
  lastSeenAt: string
  userAgent: string
  method: string
  /** True for the session whose cookie made the request. */
  current: boolean
}

/** docketship autostart-allowlist: one listed repo with the `autostart` it runs under and the threads it holds now. */
interface AutostartRepo {
  repo: string
  position: number
  max: number
  labels: string[]
  running: number
  /** PR #4123: the open story PRs and the cap while the count is over `autostart.pr_backlog_max`, which starts no story in the repo; null otherwise. Absent from an older hub. */
  backlog?: { open: number; max: number } | null
}

export interface AutostartRepos {
  set: boolean
  repos: AutostartRepo[]
}

export interface RepoSwitch {
  repo: string
  enabled: boolean
}

/** The GitHub repos the registry lacks, and why that list is empty or partial. */
export interface OfferedRepos {
  offered: string[]
  problem: string | null
}

/** #1172: the verdict on the sync as a whole, next to the per-repo rows. */
export interface SyncHealth {
  repos: RepoHealth[]
  /** True when no holder has a status record or its lease end is in the past: the ages in `repos` no longer move. */
  stale: boolean
  /** `unreachable` when the bridge's `sync:status` read threw. */
  store: 'ok' | 'unreachable'
  /** The holder's lease end, or null when no status record exists. */
  leaseExpiresAt: string | null
}

/** #1122: one tracked repo's GitHub read health, read from the bridge's `/api/sync` status. */
export interface RepoHealth {
  repo: string
  /** The registry tracker's name, `github <repo>`; a stale tracker names this. */
  tracker: string
  /** The last successful issues read, or null when none has succeeded. */
  issuesAt: string | null
  /** The last successful PR read, or null when none has succeeded. */
  prsAt: string | null
  /** The current read error, or null when the repo reads clean. */
  error: string | null
  /** When the current error began, or null with no error. */
  failingSince: string | null
  /** When GitHub's rate limit for this repo resets, or null while it does not (or the reset time is not known). */
  rateLimitedResetAt: string | null
  /** docketship#2362: true when the repo's last read failed on a rate limit, whether or not the reset time is known. The hub sets it; an older bridge answer leaves it out. */
  rateLimited?: boolean
}

interface LimitUsage {
  running: number
  /** #840: null when the bridge could not count autostarts in the last hour. */
  autostartsLastHour: number | null
}

export interface LimitsView {
  limits: ThreadLimits
  /** docketship#3005: the machine `limits.machine` belongs to, and the hub's connected machines the card offers. Absent from a bridge's view, which has one machine. */
  forMachine?: string
  machines?: string[]
  effective: { machineMaxThreads: number; totalMaxThreads: number | null; machineAutostartsPerHour: number | null; totalAutostartsPerHour: number | null; autostartPausedAt: string | null; /** docketship#2951: thread slots automation leaves free for the owner's own threads. */ reserveSlots: number; /** docketship#2500: this machine's load limit, once a load reading exists. */ maxLoad?: number; /** docketship#2500: "Starts wait: load <n> is above <limit>" while the load is above the limit. */ loadHold?: string; /** docketship#4934: the saved machine rate, present while the rate in force is below it. */ savedMachineAutostartsPerHour?: number; /** docketship#4934: why the rates are below the saved ones. */ usagePace?: string; /** docketship#4934: why automation launches nothing. */ usageHold?: string }
  usage: LimitUsage
  /** #840: the peer's status as the bridge reads it; the peer's own saved limits ride in `usage.limits`. */
  peer: { url: string | null; state: 'none' | 'ok' | 'stale' | 'unreachable'; usage?: LimitUsage & { limits?: ThreadLimits }; readAt?: string; failingSince?: string; error?: string }
  /** #840: why a saved limit or a count cannot be trusted (an unreadable limits file, an uncountable row log). */
  problems: string[]
  /** The `thread-limits.json` this bridge reads and Save writes. */
  file: string
}

interface ModelSelectView {
  threshold: number
  overridden: boolean
  table: ModelTable
  /** T3's provider catalog, the choices each cell's dropdowns offer. */
  providers: ProviderInstance[]
  /** The provider ids that run on a claude-swap subscription ("Any Claude subscription" included); the rest are API-billed. Absent (older bridges) or empty: one flat list. */
  subscriptions?: string[]
}
