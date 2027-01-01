import { randomUUID } from 'node:crypto'
import { createServer, Server, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { BadRequest, FeathersError, Forbidden, GeneralError, MethodNotAllowed, NotAuthenticated, NotFound, Unavailable } from '@feathersjs/errors'
import feathersExpress, { json, notFound, original as createExpress, rest } from '@feathersjs/express'
// `getServiceOptions` is not a named export Node's ESM loader finds in this CommonJS package, so it comes off the default export.
import feathersPackage, { feathers, type HookContext, type Params } from '@feathersjs/feathers'
import parseRpcVerb from 'feathers-rpc'
import type { CandidateContext } from '../../../src/core/batch-lane.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { subscriptionsOf, withAnyAccount } from '../../../src/model-select/any-account.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import type { StateStore } from '../../../src/state/state-store.ts'
import { createAgentLink, DEFAULT_COMMAND_TIMEOUT_MS, LIVE_EVENTS_PATH, type AgentLink, type SamplesMessage } from './agent-link.ts'
import socketio from '@feathersjs/socketio'
import { hasToken, tokenMatches } from './auth.ts'
import { DOCS_PATH, OPENAPI_PATH, docsMiddleware, openApiMiddleware } from './api-docs.ts'
import { clientKey, createPageSessions, isSameOrigin, pageMiddleware, type HubPage } from './page.ts'
import { createPageCredentials } from './page-credentials.ts'
import type { PageHealth } from '../../../src/core/page-rows-types.ts'
import { createHubGithub, type HubGithub } from './github.ts'
import { readGithubSnapshot } from './mirror-snapshot.ts'
import { storyPrCounts } from '../../../src/core/pr-backlog.ts'
import { createLiveFeed, healthLiveSource, type LiveSource } from './live-events.ts'
import { declaredMethods, declaredServices, declaredVerbs, findQuerySchema, getQuerySchema, serviceSchemas, type ServiceName } from './schemas.ts'
import { createMemoryThreadStore, createStateThreadStore } from './thread-store.ts'
import { createRowsService, type RowsOptions } from './rows-service.ts'
import { createRowsBodyCache, type RowsBodyCache } from './rows-body-cache.ts'
import { startRowLogObserver } from './row-log-observer.ts'
import { ROW_GITHUB_VERBS, type GithubWrites } from './row-github-verbs.ts'
import { ROW_LAUNCH_VERBS, wireOf, type LaunchAnswer, type LaunchOptions } from './row-launch-verbs.ts'
import { settingsFor } from '../../../src/config/config.ts'
import { JournalReview, JournalService, ThreadExportService, type ReviewLauncher } from './journal-service.ts'
import { createHubFollowUpModel, memorySentModels } from './launch-model.ts'
import { ROW_WORKTREE_VERBS } from './row-worktree-verbs.ts'
import { ROW_THREAD_VERBS, type AutomationWriter, type RowThreadVerbDeps } from './row-thread-verbs.ts'
import { ReplayStatsService } from './replay-stats.ts'
import type { Journal } from './journal.ts'
import { AllRowLogService, RowLogService, type AllRowLogReader, type RowLogReader } from './row-log-service.ts'
import { FlowService, type RowFlowReader } from './flow-service.ts'
import { AttemptRoomService } from './attempt-room-service.ts'
import { RowFilesService } from './row-files-service.ts'
import { RowPathService, type RowPathReader } from './row-path-service.ts'
import { LifecycleService, RowLifecycleService } from './row-lifecycle-service.ts'
import { createHealthService, type HealthOptions } from './health-service.ts'
import { createReadinessService, type ReadinessOptions } from './readiness-service.ts'
import { ThreadReplayService, type ReplayOptions } from './thread-replay.ts'
import { ThreadsService } from './threads-service.ts'
import { BindingsService, SeenService } from './seen-service.ts'
import { BudgetService } from './budget-service.ts'
import { ScorecardService, type ScorecardDeps } from './scorecard-service.ts'
import { AsksService, type Asks } from './ask-service.ts'
import { TouchpointService, touchpointRowOf, type TouchpointDeps } from './touchpoints.ts'
import { BugService, type BugDeps } from './bug-service.ts'
import { OrderService } from './order-service.ts'
import { RepoSettingsService, repoSwitchActor } from './misc-services.ts'
import { SessionsService } from './sessions-service.ts'
import { ApiTokensService } from './api-tokens-service.ts'
import { LessonsService } from './lesson-service.ts'
import { createLessonPromotions } from './lesson-promotion.ts'
import { lessonPolicyOf, lowestPromoteHelped } from '../../../src/core/lesson.ts'
import { lessonPromoteMax } from '../../../src/launch/autostart-pick.ts'
import type { LessonStore } from '../../../src/ports/lesson-store.ts'
import { createApiTokens } from './api-tokens.ts'
import { resolveRoute, mayReach, type Credential } from './auth-routes.ts'
import { createMachineFacts, MachineService, MachinesService, SetupService } from './machine-service.ts'
import { createPairing, pairRedeemMiddleware, PAIR_REDEEM_PATH, type PairingOptions } from './pairing.ts'
import { themeReportMiddleware, THEME_REPORT_PATH } from './theme-report.ts'
import type { StoryBudget } from '../../../src/budget/story-budget.ts'
import { ROW_LEDGER_VERBS } from './row-writes.ts'
import { createFrameServices, type FrameOptions } from './frame-service.ts'
import { MergeLaneService } from './merge-lane-service.ts'
import { EnvService, type EnvSources } from './env-service.ts'
import { ciRerunWith } from './ci-rerun.ts'
import { gatedPolicy } from '../../../src/launch/autostart-pick.ts'
import { HubResourceService } from './hub-resource-service.ts'
import type { HeapReader } from './hub-resource-live.ts'
import { DoctorService, PrefsService, ProjectsService, ProvidersService, UpdaterService, ViewerService, type SettingsOptions } from './settings-services.ts'
import { DISABLED_REPOS_KEY, parseDisabledRepos } from '../../../src/state/prefs-store.ts'
import { ensureLabels } from '../../../src/github-writes/ensure-labels.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { REPO_OFF_AT_PREFIX } from '../../../src/util/pref-keys.ts'
import { AutostartReposService, LimitsService, ModelSelectService, PolicyCeilingService, TemplatesService, ViewsService, type CardDeps } from './settings-card-services.ts'
import { RecurringListService, type RecurringListSource } from './recurring.ts'
import { SetupPageService, StoryBudgetService } from './setup-services.ts'
import { ServerStopService } from './server-stop-service.ts'
import { reportOf, StatusReviewService, type StatusReviewHooks } from './status-review-service.ts'
import { WalkthroughService } from './walkthrough-service.ts'
import type { StageRow } from '../../../src/core/walkthrough-stage.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'

export interface HubOptions {
  /** The bearer token every /api request must carry. Injected; this module reads no environment. Must not be empty. */
  token: string
  version: string
  /** docketship#4008: the cache of serialized `GET /api/rows` bodies. Absent: the hub makes its own. A test passes one to see which reads it serves. */
  rowsBodies?: RowsBodyCache
  /** docketship#2363: the commit the hub was built from, reported by `GET /api/system` as `buildId`. Absent: the field is left out. */
  buildId?: string
  /** docketship#2363: the story budget `POST /api/limits/budget:turn` counts a turn in (the bridge's `createStoryBudget` over the shared store). Absent: that verb answers 501. */
  budget?: Pick<StoryBudget, 'recordTurn' | 'limits'>
  /** docketship#4070: the lessons of the hub store behind `/api/lessons`. Absent: every lessons route answers 501. */
  lessons?: LessonStore
  /** docketship#2958: the typed asks behind `GET /api/asks` and `POST /api/asks/{id}:answer`. Absent: the list is empty and an answer is a 404. */
  asks?: Asks
  /** docketship#4095: writes the scorecard's day rows for a window, behind `POST /api/scorecard:backfill`. Absent: a request that names a window answers 400. */
  scorecardDayRows?: ScorecardDeps['dayRows']
  /** docketship#4092: the repo files' `recurring:` entries and their records, behind `GET /api/recurring`. Absent: no repo lists an entry. */
  recurring?: RecurringListSource
  /** docketship#303: the daily status review's deadline and reports behind `status-review`. Absent: a save writes the setting and no deadline is re-armed. */
  statusReview?: StatusReviewHooks
  /** docketship#4097: reads the scorecard's day rows for `GET /api/scorecard`. Absent: the read answers no rows. */
  scorecardRows?: ScorecardDeps['rows']
  /** docketship#4098: reads the scorecard's events for `GET /api/scorecard?events=true`. Absent: the read answers none. */
  scorecardEvents?: ScorecardDeps['events']
  /** docketship#409: the audit launch events of the drill-down. */
  scorecardAuditEvents?: ScorecardDeps['auditEvents']
  /** docketship#4097: the clock `GET /api/scorecard` counts its window from. Default: `Date.now`. */
  now?: () => number
  /** Where the `rows` service gets its clock, ledger and policy. Every field defaults to the real clock and an empty ledger and policy. */
  rows?: RowsOptions
  /** #2112: reads a subject's row log entries from the shared store, for `GET /api/rows/{id}/log`. Without it every log is empty. */
  rowLog?: RowLogReader
  /** STL-7: reads a subject's row log entries from the row log archive, for `GET /api/rows/{id}/path`. Without it every path has no steps. */
  rowPath?: RowPathReader
  /** STL-9: the reader behind `GET /api/flow`, over every subject of the row log archive. Absent: the route answers an empty flow. */
  rowFlow?: RowFlowReader
  /** docketship#3881: reads every subject's row log entries, for `GET /api/row-log`. Without it the answer is empty. */
  allRowLog?: AllRowLogReader
  /** The event journal behind `GET /api/replay/stats` (docketship#2340), `GET /api/threads/{id}/replay/export`, `GET /api/journal` and the review verbs (docketship#2339). Absent: each answers 503. */
  journal?: Journal
  /** docketship#2341: the records `GET /api/threads/{id}/replay` joins besides the agent link and `rowLog`. Every field defaults to nothing. */
  replay?: ReplayOptions
  /** Where `GET /api/system/health` gets the registry's projects. The clock, policy and disabled repos come from `rows`. */
  health?: HealthOptions
  /** docketship#133: the readiness run behind `GET /api/system/readiness`, and the loop that repeats it hourly. Absent: the route answers 404. */
  readiness?: ReadinessOptions
  /** What `POST /api/system:refresh` runs. Defaults to nothing. */
  refresh?: (options: { whole: boolean }) => void | Promise<void>
  /** docketship#2362: told by `POST /api/system:presence` whether an open page is visible (`clientId` names the tab). Defaults to nothing. */
  presence?: (clientId: string, visible: boolean) => void
  /** Where held threads persist; a hub restart reads them back. Without it (and without `link`) threads live in memory. */
  stateStore?: StateStore
  /** The agent link behind `/api/threads` and `/agent-link`. Overrides `stateStore`. */
  link?: AgentLink
  /**
   * The GitHub mirror behind `/api/repos/...` and the function that applies a relay frame to it (`createHubGithub`).
   * Without it the hub holds an empty mirror in `stateStore` (memory by default) and answers a gap read 503.
   */
  github?: HubGithub
  /**
   * Whether the command verbs run: the `threads` verbs (settle, interrupt, message, delete, open) and `repos/:owner/:name:token`. Default true.
   * False answers each with 403, for a hub in its read-only phase.
   */
  allowCommands?: boolean
  /** docketship#4855: true when this hub's launch runner promotes lessons, so a lesson it owes its automatic Promote waits as queued instead of asking for a press. Default false. */
  lessonAutoPromote?: boolean
  /** #2228: where `rows/{id}:stop` writes its `stop-request` record (the shared `automation` set). Without it, stop interrupts and writes none. */
  automation?: AutomationWriter
  /** docketship#4086: the check contexts the merge batch last read on a batch's candidate, for `GET /api/merge-lane`'s check progress. Absent: every required check reads queued. */
  mergeLaneChecks?: (batchId: string, candidateSha: string) => readonly CandidateContext[] | undefined
  /** #2228: the model a follow-up message (`rows/{id}:reply`, `:resume`) runs with. Without it the thread keeps its model; the hub's own selection arrives with launch routing (#2231). */
  followUpModel?: RowThreadVerbDeps['followUpModel']
  /**
   * #2230: the GitHub write verbs of `rows/{id}` (close, release, undefer, reopen, activate, approve, accept-item, file-follow-up, answer-input, merge, merge-now, mark-reviewed, close-pr). `gh` is the machine's
   * login, which every write runs on; reads run on the App token of `github`'s broker. `reviewed` is the shared mark set; the rows read their reviewed sha from it unless `rows.reviewedSha` is set.
   * Without it each verb answers 503.
   */
  githubWrites?: GithubWrites
  /**
   * docketship#2231: the launch verbs of `rows/{id}` (start, start-new, start-now, retry, answer, answer-with-text, review, define, repro, verify, unblock, fix, thread-on-this, discuss, and approve on a launch step).
   * `defaultMachine` runs a press whose `environmentId` is absent or `local`; `config` is the slice of the bridge's config the launch path reads. With `modelSelect` the hub also supplies `followUpModel`
   * (the bridge's selector over the hub's reads) when `followUpModel` is not set. Without `launch` each launch verb answers 503.
   */
  launch?: LaunchOptions & { gh?: GithubWrites['gh'] }
  /**
   * #2631: how the live feed learns that something changed. The hub calls `subscribe` once with the feed's `wake`; a write point (a store commit, a ledger refresh that moved, an agent report) calls it after
   * the write. No timer polls for changes. Absent: no wake, so a connected page receives only the events of a source's own deadline (a row that changes with the clock).
   */
  liveWake?: (wake: () => void) => () => void
  /** #2111: where a failed live-event pass is reported. Default: nowhere. */
  log?: (message: string) => void
  /**
   * #2364: the wall frame's sources (`GET /api/frame/{supply,tokens,closes}`, `GET /api/limits/usage`, `GET /api/system/activity`, `GET /api/runway` (#3318), `POST /api/limits:autostart`): the agents' samples, the hub machine's limits and the autostart write.
   * Rows, issues, policy and the ledger come from `rows`. The agent link, when `link` is not given, stores the samples through `frame.samples`. Without it each of those routes answers 503.
   */
  frame?: FrameOptions
  /** docketship#3321: how long `POST /api/machines/{id}:probe` waits for the agent's reading, in ms. Default 10 s. */
  machineProbeTimeoutMs?: number
  /** docketship#2951: the sources behind `GET /api/env` (machine health, slots, pace chips). Without it the route answers 503. */
  env?: Omit<EnvSources, 'issues'>
  /** docketship#2980: what `GET /api/bugs` and `POST /api/bugs:retier` take from outside the hub: the merged-PR read and the `gh` login a re-tier runs on. Absent `mergedPrs`: a bug list that needs it answers 503; absent `gh`: a re-tier that must write answers 503. */
  bugs?: Pick<BugDeps, 'mergedPrs' | 'gh'>
  /** docketship#3986: reads the hub's own heap for `GET /api/hub-resource/heap`. Absent: that route answers 503. */
  heap?: HeapReader
  /** docketship#2610: the hub's heal records behind `GET /api/doctor` (`HubHeal.all`). Absent: the list and the counts are empty. */
  heal?: { records(): readonly AutomationRecord[] }
  /** docketship#3836: what `GET /api/touchpoints` takes from outside the hub. `rows` overrides the rows it counts (default: the hub's own page rows); `gh` files a self-heal story (default: the launch or GitHub-write `gh`; absent: none is filed). */
  touchpoints?: Partial<Pick<TouchpointDeps, 'rows' | 'gh'>>
  /** docketship#2359: what the page's settings reads (`prefs`, `viewer`, `updater`, `providers`) take from outside the hub. Every field defaults to nothing. */
  settings?: SettingsOptions
  /** docketship#2346: how the setup page's pairing codes are timed and spelled. Default: the real clock and random secrets. */
  pairing?: PairingOptions
  /** #2113: origins whose browser pages may read `/api` (the tailnet addresses the bridge serves the page from). Default: none, so no CORS header is sent. */
  corsOrigins?: readonly string[]
  /** #3301: origins `/api/t3-theme-report` answers CORS for (the T3 frame and desktop app). Default `DEFAULT_T3_ORIGINS`. */
  t3Origins?: readonly string[]
  /**
   * #2358: the built picker page. Given, the hub serves the shell, its assets, `/login` and `/api/build` on the same origin as `/api`; a browser authenticates with the session cookie `/login` sets,
   * and the bearer token keeps working for everything else. Absent, the hub serves no page and accepts no cookie.
   */
  page?: HubPage
}

/** The channel every socket that passed the handshake joins; service events publish to it alone. */
const LIVE_CHANNEL = 'authenticated'

/** The verbs that act on a machine's threads or hand out a credential, by service. */
const COMMAND_VERBS: Readonly<Record<string, readonly string[]>> = {
  threads: ['settle', 'interrupt', 'message', 'delete', 'open', 'review-with-ai', 'suggest-improvement'],
  // docketship#2339: a review thread is a launch.
  journal: ['review'],
  // docketship#2958: a tap on a card sends the `answer` command to the thread's machine.
  // docketship#3834: `backfill` sends the recommended option of each open question outside the owner-only list.
  asks: ['answer', 'backfill'],
  repos: ['token', 'save'],
  // docketship#4162: the scorecard backfill writes PR rows through the hub's read-back.
  scorecard: ['backfill'],
  // docketship#2980: a re-tier edits an issue's labels on GitHub.
  bugs: ['retier'],
  // docketship#2362: an error toast's Fix starts a thread.
  system: ['fix-error'],
  // docketship#2984: a pace chip's Ask-why starts a thread.
  env: ['ask-why', 'rerun-release'],
  // docketship#2361: a theme sync launches a T3 thread on the machine, and the setup writes change its registry, GitHub repos and preferences.
  machine: ['sync-theme'],
  // docketship#3154: a revoke deletes a machine's tokens and ends its connection. docketship#4012: a journey run checks a commit out and builds it on the machine.
  machines: ['revoke', 'journey'],
  // #3298: a revoke deletes one browser session.
  sessions: ['revoke'],
  // #3300: a revoke deletes one API token.
  'api-tokens': ['revoke'],
  setup: ['apply-repos', 'apply-repo-setup', 'record-choice', 'sign-in', 'apply-first-view'],
  // #2228 the thread verbs, then docketship#2229 the ledger and queue verbs, which write the shared store, then #2230 the GitHub writes.
  // docketship#4075: a lesson card's Promote opens a PR, and its Retire writes the lesson store.
  rows: [...ROW_THREAD_VERBS, ...ROW_LEDGER_VERBS, ...ROW_GITHUB_VERBS, ...ROW_LAUNCH_VERBS, ...ROW_WORKTREE_VERBS, 'promote', 'retire-lesson', 'keep-attempt'],
  // docketship#2360: the Settings cards' writes. Each writes a shared pref key, or a file on the hub machine (templates, views).
  // #2364 the autostart pause writes the shared prefs; docketship#2360 the Settings card's save and reset.
  // docketship#2363: `limits/budget:turn` is a write to the shared `story-budget:` log.
  limits: ['autostart', 'save', 'reset', 'turn'],
  // docketship#4082: a pause or resume writes a `merge-pause` or `merge-resume` automation record.
  'merge-lane': ['pause', 'resume'],
  'model-select': ['save', 'reset'],
  'repo-settings': ['switch', 'add'],
  // docketship#2347: Go writes the watched repos and the completion time; the story budget's save and reset write `settings:story-budget`.
  // docketship#2346: pair issues a pairing code.
  'setup-page': ['go', 'pair'],
  // docketship#2350: the first-run walkthrough files issues through `gh` and writes `walkthrough:story`; dismiss writes `walkthrough:dismissed-at`.
  walkthrough: ['file', 'dismiss'],
  'story-budget': ['save', 'reset'],
  // docketship#350: the preview server limits write `settings:server-stop`.
  'server-stop': ['save'],
  // docketship#303: the daily status review's setting writes `settings:status-review`.
  'status-review': ['save'],
  templates: ['save', 'reset'],
  views: ['save', 'delete', 'share'],
}

/** docketship#2229: a write that is a standard method, not a `:verb`: `PATCH /api/rows/seen/{login}`, `POST /api/rows/bindings`, `POST /api/rows/{id}/log`, (docketship#2359) `POST /api/me/prefs` and (docketship#2952) `PUT /api/order/{repo}`. */
const isCommandWrite = (method: string | undefined, service: string, path: string): boolean => {
  if (method === undefined || method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
  return (service === 'me' && /^\/api\/me\/prefs\/?(?:\?.*)?$/.test(path)) || service === 'order' || service === 'api-tokens' || service === 'lessons' || (service === 'rows' && /\/(?:log|bindings|seen\/[^/?]+)\/?(?:\?.*)?$/.test(path))
}

/** Every row the hub derives, in pages of the most `find` returns, for the services that summarize them (docketship#2359). */
const allPageRows = async (rows: { find(params: Params): Promise<{ total: number; data: Array<Partial<PageRow>> }> }): Promise<Array<Partial<PageRow>>> => {
  const all: Array<Partial<PageRow>> = []
  for (;;) {
    const page = await rows.find({ query: { $limit: 5000, $skip: all.length } })
    all.push(...page.data)
    if (page.data.length === 0 || all.length >= page.total) break
  }
  return all
}

/** The rows `projects` summarizes. */
const pageRowsOf = async (rows: { find(params: Params): Promise<{ total: number; data: Array<Partial<PageRow>> }> }): Promise<Array<Pick<PageRow, 'project' | 'filedAt' | 'presentation'>>> => {
  const all = await allPageRows(rows)
  return all.flatMap((row) => (row.project === undefined || row.presentation === undefined || row.filedAt === undefined ? [] : [{ project: row.project, presentation: row.presentation, filedAt: row.filedAt }]))
}

class SystemService {
  constructor(
    private readonly version: string,
    private readonly buildId: string | undefined,
    private readonly policy: boolean,
    private readonly onRefresh: (options: { whole: boolean }) => void | Promise<void>,
    private readonly health: { find(params: Params): Promise<PageHealth> },
    private readonly revokeSessions: (() => Promise<void>) | undefined,
    private readonly onPresence: (clientId: string, visible: boolean) => void,
    private readonly runFix: (data: unknown) => Promise<LaunchAnswer>,
  ) {}
  async find(): Promise<{ ok: true; version: string; policy: boolean; buildId?: string }> {
    return { ok: true, version: this.version, policy: this.policy, ...(this.buildId === undefined ? {} : { buildId: this.buildId }) }
  }
  /** `GET /api/system/health`: the page header health. */
  async get(id: string, params: Params): Promise<PageHealth> {
    if (id !== 'health') throw new NotFound(`No system record ${id}`)
    return this.health.find(params)
  }
  /** #2358: replaces the session secret, so every browser must log in again. The auth middleware lets only the bearer token reach this. */
  async revoke(_data: unknown, _params: Params): Promise<{ revoked: true }> {
    if (this.revokeSessions === undefined) throw new NotFound('This hub serves no page, so it holds no browser sessions')
    await this.revokeSessions()
    return { revoked: true }
  }
  /** `{ "whole": true }` reads each repo's whole graph (the repair for held issues that lost their edges); without it a filled mirror reads only what changed since its newest issue. */
  async refresh(data: unknown, _params: Params): Promise<{ queued: true }> {
    await this.onRefresh({ whole: typeof data === 'object' && data !== null && 'whole' in data && data.whole === true })
    return { queued: true }
  }
  /** docketship#2362: one open page's visibility, as the bridge's `POST /api/presence` took it. */
  async presence(data: unknown, _params: Params): Promise<{ ok: true }> {
    const parsed = serviceSchemas.system.presence.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a clientId string and a visible boolean', { issues: parsed.error.issues })
    this.onPresence(parsed.data.clientId, parsed.data.visible)
    return { ok: true }
  }
  /** `POST /api/system:fix-error`: a Fix thread in the docketship checkout for the toast the page showed. */
  async 'fix-error'(data: unknown, _params: Params): Promise<LaunchAnswer> {
    return this.runFix(data)
  }
}

type Next = (error?: unknown) => void

/** The custom verbs a group declares on its own service or on a nested service (`limits/budget` declares `turn` for the `limits` group, docketship#96). */
const groupVerbs = (group: string): string[] => declaredServices().filter((name) => name === group || name.startsWith(`${group}/`)).flatMap(declaredVerbs)

/** The service path in `/api/<service>[/id][:verb]`, and the verb when there is one. */
const parseApiPath = (url: string): { service: string; verb: string | undefined } => {
  const path = url.split('?')[0] ?? ''
  const colon = path.indexOf(':')
  const service = (path.split('/')[2] ?? '').split(':')[0] ?? ''
  return { service, verb: colon > 0 ? path.slice(colon + 1) : undefined }
}

/** How many request paths keep a serialized rows body: the page's overall read and one read per row section, with room for a project filter. */
const ROWS_BODY_KEYS = 16

const isRowsPage = (value: unknown): value is { data: object[] } => typeof value === 'object' && value !== null && Array.isArray((value as { data?: unknown }).data)

/** Any error becomes a Feathers error; a body-parser failure is the client's 400, anything else a 500 that hides its message. */
const toFeathersError = (error: unknown): FeathersError => {
  if (error instanceof FeathersError) return error
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined
  if (typeof status === 'number' && status >= 400 && status < 500) return new BadRequest('The request body could not be read')
  return new GeneralError('Internal error')
}

/** docketship#4304: when each repo was switched off, from the `repo-off-at:<repo>` prefs (lowercase repo to ISO instant); an empty value (the repo is on again) is left out. */
/** The nightly review's reports and records, as the rows service reads them for the ready-approval cards. With `gh`, an Approve press adds the label to each story. */
function statusReviewCardOf(hooks: StatusReviewHooks, gh: Pick<GitHubPort, 'run'> | undefined): NonNullable<RowsOptions['statusReviewCard']> {
  const approve = gh === undefined ? undefined : async (repo: string, numbers: readonly number[]): Promise<void> => {
    await ensureLabels(gh, repo, ['approved'], { repo })
    for (const number of numbers) await gh.run(['api', `repos/${repo}/issues/${number}/labels`, '-X', 'POST', '-f', 'labels[]=approved'], { repo })
  }
  return { reports: () => hooks.records().flatMap((record) => reportOf(record) ?? []), records: hooks.records, ...(hooks.record === undefined ? {} : { record: hooks.record }), ...(approve === undefined ? {} : { approve }) }
}

function repoOffAtOf(prefs: Readonly<Record<string, string>>): Map<string, string> {
  return new Map(Object.entries(prefs).flatMap(([key, value]) => (key.startsWith(REPO_OFF_AT_PREFIX) && value !== '' ? [[key.slice(REPO_OFF_AT_PREFIX.length), value] as [string, string]] : [])))
}

/** #5549: the largest request header block the hub's listener accepts, 256 KiB. Node's default is 16 KiB; a cookie jar shared by many ports of one hostname passes it. */
const HUB_MAX_HEADER_BYTES = 256 * 1024

/** docketship#109: the page a browser gets when its cookies for the hub's hostname pass {@link HUB_MAX_HEADER_BYTES}. No hub route runs for that request, so the page is a constant. */
const OVERSIZED_COOKIE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Too many cookies</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}code{background:#8882;padding:0 .25em;border-radius:3px}</style></head>
<body><h1>Your browser holds too many cookies for this hostname</h1>
<p>Browsers send every cookie for a hostname to every port of it, so services on other ports of this hostname have filled the request past what the hub accepts. The hub cannot read the request, so it cannot show the sign-in page until the cookies for this hostname are cleared.</p>
<h2>Chrome</h2>
<ol><li>Open DevTools, then Application, then Cookies, and pick this hostname.</li><li>Sort by size and delete the largest cookies, or choose Clear all.</li><li>Reload this page.</li></ol>
<h2>Safari</h2>
<ol><li>Open Settings, then Privacy, then Manage Website Data.</li><li>Search for this hostname and choose Remove.</li><li>Reload this page.</li></ol>
<p>Clearing cookies for this hostname also signs the browser out of other services on it.</p></body></html>`

/**
 * docketship#109: answers a request Node rejects before any hub route runs. A header block past the limit gets the readable 431 page; any other parse error gets the
 * bare 400 Node's own handler writes. Both close the socket. A socket that cannot be written to is destroyed, as Node's handler does.
 */
const answerClientError = (error: Error & { code?: string }, socket: Duplex): void => {
  if (!socket.writable) {
    socket.destroy(error)
    return
  }
  if (error.code === 'HPE_HEADER_OVERFLOW') {
    const body = Buffer.from(OVERSIZED_COOKIE_PAGE, 'utf8')
    const head = Buffer.from(`HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`, 'latin1')
    socket.end(Buffer.concat([head, body]))
    return
  }
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
}

export const createHubApp = (options: HubOptions) => {
  if (options.token === '') throw new Error('createHubApp needs a non-empty token')
  // The package is CommonJS with `exports.default`, so Node's ESM interop hands back module.exports and the factory sits on `.default`.
  // `feathersExpress` mutates and returns the Express app it is given, so `expressApp` is the request listener of `app`.
  const expressApp = createExpress()
  const app = feathersExpress.default(feathers(), expressApp)
  // #5549: Express's `listen` builds the server with Node's 16 KiB header limit, and Node answers a larger request with an empty 431 before any hub code runs. A browser sends every cookie for the hostname to every port of it, so one tailnet name shared by many dev servers can pass 16 KiB and the sign-in page never loads. The hub builds the server itself with a larger limit, then runs the steps Feathers' `listen` runs.
  Object.assign(app, {
    listen: async (port: number, host: string): Promise<Server> => {
      const server = createServer({ maxHeaderSize: HUB_MAX_HEADER_BYTES }, expressApp)
      server.on('clientError', answerClientError)
      server.listen(port, host)
      Object.assign(app, { server })
      await app.setup(server)
      return server
    },
  })
  const allVerbs = declaredServices().flatMap(declaredVerbs)

  const frameSamples = options.frame?.samples ?? { accept: async () => undefined }
  const link =
    options.link ??
    createAgentLink({
      store: options.stateStore === undefined ? createMemoryThreadStore() : createStateThreadStore(options.stateStore),
      timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
      log: () => undefined,
      newId: randomUUID,
      ...(options.frame === undefined ? {} : { onSamples: (machineId: string, samples: SamplesMessage) => frameSamples.accept(machineId, samples) }),
    })
  // docketship#2361: machine-local facts come from the agent on the machine (the launch default machine when its agent serves them).
  const machineFacts = createMachineFacts(link, options.launch?.defaultMachine)

  // #2358: the session secret lives in the hub's store (memory when the hub has none), so a restart keeps sessions and `system:revoke` ends them.
  // #3300: the API tokens live in the same store, so a restart keeps them.
  // #3299: the passkeys and the password live there too, so they also survive a restart.
  const hubState = options.stateStore ?? createMemoryStateStore()
  const sessions = options.page === undefined ? undefined : createPageSessions(hubState, options.page.now)
  const credentials = options.page === undefined ? undefined : createPageCredentials(hubState, options.page.origin, options.page.now)
  const apiTokens = createApiTokens(hubState, options.page?.now === undefined ? {} : { now: () => new Date(options.page?.now?.() ?? 0) })
  // The page shell reads the Mac's appearance and the synced theme through the agent, unless the caller supplies its own readers.
  if (options.page !== undefined && sessions !== undefined && credentials !== undefined) app.use(pageMiddleware({ facts: machineFacts, ...options.page }, options.token, sessions, credentials))
  // docketship#2361: the frame of the theme setup thread posts here with no bearer token; the report's one-time token is its credential. It sits before the `/api` bearer check.
  app.use(THEME_REPORT_PATH, themeReportMiddleware(machineFacts, options.allowCommands !== false, options.t3Origins))
  // docketship#2346: a machine joining the hub holds no token yet; the one-time pairing code in the body is its credential, and the answer is a token that belongs to that machine alone (#3154).
  const pairing = createPairing(options.pairing)
  app.use(PAIR_REDEEM_PATH, pairRedeemMiddleware(
      pairing,
      async (machineName) => (machineName === undefined ? { hubToken: await link.mintMachineToken() } : { apiToken: (await apiTokens.create(machineName, 'write')).token }),
      options.allowCommands !== false,
    ))

  // #2113: CORS comes before the bearer check, because a browser's preflight carries no token. An origin outside `corsOrigins` gets no CORS header.
  const corsOrigins = new Set(options.corsOrigins ?? [])
  app.use('/api', (req: IncomingMessage, res: ServerResponse, next: Next) => {
    const origin = req.headers.origin
    if (typeof origin !== 'string' || !corsOrigins.has(origin)) {
      next()
      return
    }
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Expose-Headers', 'X-Merge-Updating')
    res.setHeader('Vary', 'Origin')
    if (req.method !== 'OPTIONS') {
      next()
      return
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Request-Id')
    res.setHeader('Access-Control-Max-Age', '600')
    res.statusCode = 204
    res.end()
  })
  // Order matters: authenticate first, so an unauthenticated verb or body gets 401 before anything parses it.
  // #2358: a session cookie also authenticates, for the page the hub serves; a write on a cookie needs the hub's own Origin, so another site cannot ride the cookie.
  // #3300: the kind of credential each request presented; the table check after the session check reads it.
  const credentialOf = new WeakMap<IncomingMessage, Credential | 'shared'>()
  // docketship#4304: the id of the named API token a request presented, for `params.apiTokenId`.
  const apiTokenOf = new WeakMap<IncomingMessage, string>()
  app.use('/api', (req: IncomingMessage, _res: ServerResponse, next: Next) => {
    if (hasToken(req.headers.authorization, options.token)) {
      credentialOf.set(req, 'shared')
      return next()
    }
    // docketship#3154: a machine that joined with a pairing code sends its own token to `/api` (the CLIs that write to the hub read `DOCKETSHIP_HUB_TOKEN`); a revoked token fails here too.
    // #3300: a named API token is the other bearer; its scope is its credential kind.
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice('Bearer '.length) : ''
    const kindOf = async (): Promise<Credential | undefined> => {
      if (bearer === '') return undefined
      if (await link.acceptsMachineToken(bearer)) return 'machine'
      const named = await apiTokens.lookup(bearer)
      if (named !== undefined) apiTokenOf.set(req, named.id)
      return named === undefined ? undefined : named.scope === 'read' ? 'api-read' : 'api-write'
    }
    kindOf().then((kind) => {
      if (kind === undefined) return checkSession(req, next)
      credentialOf.set(req, kind)
      next()
    }, next)
  })
  // #3298: the record id of the session a cookie request signed in as, for `params.sessionId`; the `/api` services run after the check.
  const sessionOf = new WeakMap<IncomingMessage, string>()
  const checkSession = (req: IncomingMessage, next: Next): void => {
    if (sessions === undefined) return next(new NotAuthenticated('A valid bearer token is required'))
    sessions.resolve(req.headers.cookie).then(
      (identity) => {
        if (identity === null) return next(new NotAuthenticated('A valid bearer token is required'))
        if (identity.kind === 'session') sessionOf.set(req, identity.id)
        credentialOf.set(req, 'session')
        // Revoking sessions is not something a session may do.
        const { service, verb } = parseApiPath(`/api${req.url ?? ''}`)
        if (service === 'system' && verb === 'revoke') return next(new NotAuthenticated('Revoking sessions needs the bearer token'))
        const read = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS'
        next(read || isSameOrigin(req.headers.origin, req.headers.host) ? undefined : new Forbidden('A session-cookie write must come from the hub\'s own origin'))
      },
      next,
    )
  }
  // #3300: each credential reaches only the routes `auth-routes.ts` lists for its kind. The shared bearer reaches every route; a route no service answers falls through to the router's 404 or 405.
  app.use('/api', (req: IncomingMessage, _res: ServerResponse, next: Next) => {
    const kind = credentialOf.get(req)
    if (kind === undefined || kind === 'shared') return next()
    const key = resolveRoute(req.method ?? 'GET', `/api${req.url ?? ''}`)
    if (key === undefined || mayReach(kind, key)) return next()
    next(new Forbidden(`A ${kind} credential does not reach ${key}`))
  })
  // #3302: the spec and the Swagger UI page. They sit after the credential checks, so a request here holds a session, an API token or the shared bearer; a machine token has no business reading the docs.
  const notMachine = (req: IncomingMessage, _res: ServerResponse, next: Next): void => next(credentialOf.get(req) === 'machine' ? new Forbidden('A machine token does not reach the API docs') : undefined)
  app.use(OPENAPI_PATH, notMachine, openApiMiddleware(options.version))
  app.use(DOCS_PATH, notMachine, docsMiddleware())
  // feathers-rpc 1.0.6 never enforces allowedRpcVerbs (`!allowedRpcVerbs[0] === 'any'` is always false), so this check does.
  app.use('/api', (req: IncomingMessage, _res: ServerResponse, next: Next) => {
    const { service, verb } = parseApiPath(`/api${req.url ?? ''}`)
    if (verb !== undefined && declaredServices().includes(service) && !groupVerbs(service).includes(verb)) {
      next(new MethodNotAllowed(`/api/${service} declares no method "${verb}"`))
      return
    }
    next()
  })
  if (options.allowCommands === false) {
    app.use('/api', (req: IncomingMessage, _res: ServerResponse, next: Next) => {
      const { service, verb } = parseApiPath(`/api${req.url ?? ''}`)
      const denied = (verb !== undefined && COMMAND_VERBS[service]?.includes(verb) === true) || isCommandWrite(req.method, service, `/api${req.url ?? ''}`)
      next(denied ? new Forbidden('This hub is read-only: command verbs are disabled') : undefined)
    })
  }
  // One line when a row verb arrives and one when it finishes, so the page's debug log (`src/page/picker-log.ts`) and this log correlate on the `X-Request-Id` the page sent.
  app.use('/api', (req: IncomingMessage, res: ServerResponse, next: Next) => {
    const { service, verb } = parseApiPath(`/api${req.url ?? ''}`)
    const rawId = /^\/api\/[^/?:]+\/([^/?:]+)/.exec(`/api${req.url ?? ''}`)?.[1]
    if (service !== 'rows' || verb === undefined || rawId === undefined || options.log === undefined) return next()
    const header = req.headers['x-request-id']
    const requestId = (Array.isArray(header) ? header[0] : header)?.slice(0, 80) || '-'
    const id = ((): string => { try { return decodeURIComponent(rawId) } catch { return rawId } })()
    const target = `page press ${service}/${id}:${verb} req=${requestId}`
    const started = performance.now()
    options.log(`${target} received`)
    res.on('close', () => options.log?.(`${target} -> ${res.statusCode} in ${Math.round(performance.now() - started)}ms`))
    next()
  })
  app.use(json())
  app.use(parseRpcVerb({ allowedRpcVerbs: allVerbs }))
  // Feathers drops the id of a custom-method call, so `POST /api/<service>/<id>:<verb>` hands it to the service as `params.recordId`.
  app.use((req: IncomingMessage, _res: ServerResponse, next: Next) => {
    const id = /^\/api\/[^/?:]+\/([^/?]+)/.exec(req.url ?? '')?.[1]
    if (id !== undefined && 'feathers' in req && typeof req.feathers === 'object' && req.feathers !== null && 'rpcVerb' in req.feathers) {
      try {
        Object.assign(req.feathers, { recordId: decodeURIComponent(id) })
      } catch {
        next(new BadRequest('The id in the path is not valid URL encoding'))
        return
      }
    }
    next()
  })
  // #2687: the viewer's address (the rule the login limiter uses) reaches the services as `params.clientAddress`.
  app.use((req: IncomingMessage, _res: ServerResponse, next: Next) => {
    if ('feathers' in req && typeof req.feathers === 'object' && req.feathers !== null) Object.assign(req.feathers, { clientAddress: clientKey(req), ...(credentialOf.has(req) ? { credential: credentialOf.get(req) } : {}), ...(apiTokenOf.has(req) ? { apiTokenId: apiTokenOf.get(req) } : {}), ...(sessionOf.has(req) ? { sessionId: sessionOf.get(req) } : {}) })
    next()
  })
  // docketship#4008: a rows read of the same held rows is answered from one serialized Buffer, where a body built per request left about 90 MB resident for 180 reads of a 2 MB page.
  const rowsBodies = options.rowsBodies ?? createRowsBodyCache(ROWS_BODY_KEYS)
  // #2112: the row log's text form is a string result; everything else renders as JSON, as Feathers does by default.
  app.configure(
    rest({
      formatter: (req, res) => {
        if (typeof res.data === 'string') res.type('text/plain').send(res.data)
        else if (isRowsPage(res.data) && res.hook?.path === 'api/rows' && res.hook.method === 'find') {
          const gzipped = typeof req.headers['accept-encoding'] === 'string' && /\bgzip\b/i.test(req.headers['accept-encoding']) ? rowsBodies.gzippedBody?.(req.originalUrl, res.data) : undefined
          res.append('Vary', 'Accept-Encoding').type('json')
          if (gzipped !== undefined) res.setHeader('Content-Encoding', 'gzip').send(gzipped)
          else res.send(rowsBodies.body(req.originalUrl, res.data))
        }
        else res.json(res.data)
      },
    }),
  )

  // #2111: live events. The handshake carries the bearer token (`auth: { token }`, or an Authorization header) and goes through the same `tokenMatches` as REST;
  // a socket without it is refused before it connects, so every connected socket joins the one channel. Events publish to that channel only.
  const sources: LiveSource[] = []
  let feed: ReturnType<typeof createLiveFeed> | undefined
  app.configure(
    socketio({ path: LIVE_EVENTS_PATH }, (io) => {
      // A browser sends `Origin` on the handshake; one outside `corsOrigins` is refused, as REST CORS withholds its header. A client with no `Origin` (node) is not a browser page and still needs the token.
      io.use((socket, next) => {
        const origin = socket.handshake.headers.origin
        if (typeof origin === 'string' && !corsOrigins.has(origin) && !isSameOrigin(origin, socket.handshake.headers.host)) next(new Forbidden('This origin may not open the live-events socket', { code: 403 }))
        else next()
      })
      io.use((socket, next) => {
        const auth: unknown = socket.handshake.auth
        const presented = typeof auth === 'object' && auth !== null && 'token' in auth && typeof auth.token === 'string' ? auth.token : ''
        // #2358: a same-origin page presents the session cookie; the origin check above has already refused any other browser origin.
        const refused = () => next(new NotAuthenticated('A valid bearer token is required', { code: 401 }))
        if (tokenMatches(presented, options.token) || hasToken(socket.handshake.headers.authorization, options.token)) return next()
        if (sessions === undefined || !isSameOrigin(socket.handshake.headers.origin, socket.handshake.headers.host)) return refused()
        sessions.valid(socket.handshake.headers.cookie).then((valid) => (valid ? next() : refused()), next)
      })
      io.on('connection', (socket) => {
        void feed?.connected()
        socket.on('disconnect', () => feed?.disconnected())
      })
    }),
  )
  // `channel` and `publish` come from @feathersjs/transport-commons, which this package does not depend on directly, so its type augmentation is not in scope here.
  const channels = app as unknown as { channel(name: string): { join(connection: object): void }; publish(publisher: () => unknown): void }
  app.on('connection', (connection: object) => {
    channels.channel(LIVE_CHANNEL).join(connection)
  })
  channels.publish(() => channels.channel(LIVE_CHANNEL))
  // The socket carries events only: a service call over it would skip the REST checks above (verb allowlist, read-only phase).
  app.hooks({
    before: {
      all: [
        async (context: HookContext) => {
          if (context.params.provider === 'socketio') throw new MethodNotAllowed('The live-events socket carries events only; call the REST API')
        },
      ],
    },
  })

  // `listen` calls `setup` with the HTTP server; the agent link takes its WebSocket upgrades from there.
  app.hooks({
    setup: [
      async (context: HookContext, next: () => Promise<void>) => {
        if (!(context.server instanceof Server)) throw new Error('The agent link needs the HTTP server from app.listen')
        link.attach(context.server, options.token, (presented) => apiTokens.lookup(presented))
        await next()
      },
    ],
    teardown: [
      async (_context: HookContext, next: () => Promise<void>) => {
        link.close()
        healthService.close()
        readinessService.close()
        stopWake?.()
        stopObserve?.()
        await feed?.stop()
        app.io?.disconnectSockets(true)
        await next()
      },
    ],
  })

  const github = options.github ?? createHubGithub({ store: options.stateStore ?? createMemoryStateStore(), repos: [] })
  const sentModels = options.launch?.sentModels ?? memorySentModels()
  const launchFollowUp = options.launch === undefined ? undefined : createHubFollowUpModel({ options: options.launch, sentModels, link, warn: (message) => options.log?.(message) })
  const followUpModel = options.followUpModel ?? launchFollowUp
  /** docketship#2762: the clock the page's held reads age by. The lesson verbs read it too, so a rule PR's 14 days run on the clock the rows read. */
  const pageNow = (): number => (options.rows?.now ?? (() => new Date()))().getTime()
  // docketship#4075: the lessons' rows and their Promote and Retire verbs; the rule PR is written on the same `gh` login as the other card verbs.
  const lessonStore = options.lessons
  /** docketship#4585: each repo's `lesson_promote_after`, from the policy the rows are derived from. */
  const lessonPolicies = () => options.rows?.policy?.() ?? { repos: {} }
  const lessonPolicy = (repo: string) => lessonPolicyOf(lessonPolicies(), repo)
  const lessonVerbs = lessonStore === undefined ? undefined : createLessonPromotions({ lessons: lessonStore, gh: options.githubWrites?.gh, now: pageNow, policy: lessonPolicy })
  const lessonCards = lessonStore === undefined || lessonVerbs === undefined ? {} : { lessons: { facts: () => lessonStore.cardFacts(lowestPromoteHelped(lessonPolicies())), version: () => lessonStore.version(), carriedBrief: (story: string, threadId: string | null) => lessonStore.carriedBrief(story, threadId), verbs: lessonVerbs, autoPromotes: (repo: string) => options.lessonAutoPromote === true && !(options.rows?.disabledRepos?.() ?? []).some((off) => off.toLowerCase() === repo.toLowerCase()) && lessonPromoteMax(options.rows?.policy?.(), options.rows?.autostartRepos?.() ?? null, repo) !== null } }
  const rowsService = createRowsService({ ...lessonCards, github, threads: link, ...(options.launch === undefined ? {} : { launch: { options: options.launch, sentModels, gh: options.launch.gh ?? options.githubWrites?.gh, lessons: options.lessons } }), ...(options.log === undefined ? {} : { log: options.log }), fixPath: options.allowCommands === true, rerunsChecks: (options.launch?.gh ?? options.githubWrites?.gh) !== undefined, ...(options.githubWrites === undefined ? {} : { githubWrites: { ...options.githubWrites, ...(options.buildId === undefined || options.githubWrites.buildId !== undefined ? {} : { buildId: options.buildId }) }, reviewedSha: (key: string) => options.githubWrites?.reviewed.get(key) ?? null }), verbs: { link, reportedLaunches: (machineId) => new Set(link.reported().find((m) => m.machineId === machineId)?.ledger?.launches.flatMap((l) => (typeof l.threadId === 'string' ? [l.threadId] : [])) ?? []), ...(options.automation === undefined ? {} : { automation: options.automation }), ...(followUpModel === undefined ? {} : { followUpModel }) }, ...(options.statusReview === undefined ? {} : { statusReviewCard: statusReviewCardOf(options.statusReview, options.githubWrites?.gh) }), repoOffAt: async () => repoOffAtOf(await card.read()), turnRepoOn: async (repo, params) => { await repoSettings.switch({ repo, enabled: true }, params) }, ...options.rows })
  const readinessService = createReadinessService(options.readiness, () => (options.now === undefined ? new Date() : new Date(options.now())))
  const healthService = createHealthService({ github, threads: link, rows: options.rows ?? {}, rowsService, ...options.health })
  sources.push({ path: 'api/rows', changes: rowsService.changes, rebase: rowsService.rebase, wakeAt: rowsService.wakeAt }, healthLiveSource('api/system', () => healthService.find({}), () =>
      JSON.stringify([github.version(), github.problem(), options.health?.registry?.down() ?? [], link.connected(), link.reported().map((machine) => machine.machineId), rowsService.lastError(), rowsService.cards().failing, healthService.stamp(), options.health?.answerPass?.() ?? null]),
    ))
  feed = createLiveFeed({
    sources,
    publish: (path, change) => {
      // Feathers' own event emit; the publisher above picks the channel.
      app.service(path).emit(change.event, change.data)
    },
    onError: (error) => options.log?.(`live events: ${error instanceof Error ? error.message : String(error)}`),
  })
  const stopWake = options.liveWake?.(() => feed?.wake())
  // STL-12: with a row log, the hub derives after each change signal (at most once a second), so a transition is stamped when the change happened and not when a page next reads.
  const stopObserve = options.rows?.rowLog === undefined || options.liveWake === undefined ? undefined : startRowLogObserver({ subscribe: options.liveWake, derive: () => rowsService.observe(), warn: (message) => options.log?.(message) })
  const rowWrites = options.rows?.writes
  const frameServices = createFrameServices(options.frame, {
    rows: () => rowsService.coreRows(),
    issues: async (at) => (await readGithubSnapshot(github, options.rows ?? {}, at)).github.issues,
    policyOf: (repo) => gatedPolicy(options.rows?.policy?.(), options.rows?.autostartRepos?.() ?? null)(repo),
    queue: async () => (await options.rows?.startQueue?.()) ?? [],
    automation: () => options.rows?.ledger?.().automation ?? [],
    launches: () => { const ledger = options.rows?.ledger?.(); return ledger === undefined ? [] : [...ledger.launches, ...(ledger.foreign ?? [])] },
    connected: () => link.connected(),
    machines: () => [...new Set([...link.connected(), ...link.reported().map((m) => m.machineId), ...Object.keys(link.t3EnvironmentIds())])],
  })
  // docketship#2359: the viewer's access as the injected reader gives it; without one, the role of the viewer the rows resolve (no member-list detail), and without either, none.
  const rowsViewer = options.rows?.viewer
  const viewerAccess =
    options.settings?.access ??
    (rowsViewer === undefined
      ? undefined
      : async () => {
          const viewer = await rowsViewer()
          return viewer === null ? { login: null, role: 'guest' as const, readOnly: true } : { login: viewer.login, role: viewer.role, readOnly: viewer.role === 'guest' }
        })
  // docketship#2360: the Settings cards read the shared prefs and write them through the same writable scope as `prefs`; their other inputs come from `rows` and `launch`.
  const card: CardDeps = {
    read: options.settings?.readPrefs ?? (async () => ({})),
    write: rowWrites?.prefs,
    host: options.settings?.host ?? 'hub',
    configMaxThreads: options.settings?.configMaxThreads,
    load: options.settings?.load,
    usage: options.settings?.usage,
    connectedMachines: options.settings?.connectedMachines,
    rows: () => rowsService.coreRows(),
    autostartLaunches: options.settings?.autostartLaunches,
    now: options.rows?.now ?? (() => new Date()),
    // docketship#2474: the card's dropdowns list "Any Claude subscription" as the bridge's `/api/model-select` does.
    catalog: async () => withAnyAccount(options.launch?.config.providers ?? [], (await options.launch?.anyAccount?.instances()) ?? []),
    configModelSelect: options.settings?.modelSelect ?? (() => undefined),
    onModelSelectChange: options.settings?.onModelSelectChange,
    subscriptions: options.settings?.subscriptions ?? (async (providers) => subscriptionsOf(providers, (await options.launch?.anyAccount?.instances()) ?? [])),
    repos: () => [...new Set((options.rows?.projects?.() ?? []).map((project) => project.repo))],
    policy: () => options.rows?.policy?.(),
    // PR #4123: the open story PRs the launch runner's backlog hold counts, from the same snapshot (`storyPrCounts`).
    storyPrs: async () => storyPrCounts((await readGithubSnapshot(github, options.rows ?? {}, card.now())).github.prs),
    projects: () => options.rows?.projects?.() ?? [],
    templates: options.settings?.templates,
    views: options.settings?.views,
  }
  // docketship#2339: a review thread starts on the machine the launch verbs default to, in the docketship checkout, on the model the config names for that repo; the agent prepares its worktree.
  const launchConfig = options.launch
  const reviewLauncher: ReviewLauncher | undefined =
    launchConfig === undefined
      ? undefined
      : {
          async start({ title, brief, repo }) {
            const settings = settingsFor(launchConfig.config, repo)
            const id = `review-${randomUUID().slice(0, 8)}`
            const reply = await link.launchOn(launchConfig.defaultMachine, {
              title,
              brief,
              modelSelection: wireOf(settings.modelSelection),
              runtimeMode: settings.runtimeMode,
              interactionMode: settings.interactionMode,
              worktree: { strategy: 'new', ...(settings.baseBranch === undefined ? {} : { baseBranch: settings.baseBranch }), branch: `review/${id}`, prepare: { repo, id, title, branchPrefix: 'review' } },
            })
            return reply.threadId ?? reply.launch?.threadId
          },
        }
  const journalReview = new JournalReview(options.journal, reviewLauncher)
  const repoSettings = new RepoSettingsService(github, (options.rows?.disabledRepos !== undefined ? () => options.rows?.disabledRepos?.() ?? [] : async () => parseDisabledRepos((await card.read())[DISABLED_REPOS_KEY])), rowWrites, options.rows?.settle, options.journal === undefined ? undefined : { journal: options.journal, now: options.rows?.now ?? (() => new Date()), warn: (message) => options.log?.(message), actorOf: async (params) => repoSwitchActor(params, async (id) => (await apiTokens.list()).find((t) => t.id === id)?.name) }, { githubRepos: options.settings?.githubRepos, addToRegistry: options.settings?.addToRegistry })
  const implementations: Record<ServiceName, object> = {
    ...github.services,
    system: new SystemService(options.version, options.buildId, options.rows?.policy !== undefined, options.refresh ?? (() => undefined), healthService, sessions === undefined ? undefined : () => sessions.revokeAll(), options.presence ?? (() => undefined), (data) => rowsService.fixError(data)),
    'repo-settings': repoSettings,
    threads: new ThreadsService(link, rowWrites === undefined ? undefined : (threadId) => rowWrites.unadopt(threadId), journalReview),
    'threads/:id/replay': new ThreadReplayService({ thread: (threadId) => link.get(threadId), rowLog: options.rowLog ?? (async () => []), ledger: options.replay?.ledger ?? (() => ({ launches: [], adopted: {}, snoozes: [], automation: [] })) }),
    'threads/:id/replay/export': new ThreadExportService(options.journal),
    journal: new JournalService(options.journal, journalReview),
    'row-log': new AllRowLogService(options.allRowLog ?? (async () => [])),
    'rows/:id/log': new RowLogService(options.rowLog ?? (async () => []), { writes: rowWrites, row: (id) => rowsService.markerRow(id) }),
    'rows/:id/attempt-room': new AttemptRoomService(options.launch?.storyBudget),
    'rows/:id/files': new RowFilesService((id) => rowsService.heldRow(id), options.githubWrites?.gh ?? options.launch?.gh),
    'rows/:id/path': new RowPathService(options.rowPath ?? (async () => []), pageNow),
    'rows/:id/lifecycle': new RowLifecycleService(options.rowPath ?? (async () => []), pageNow),
    flow: new FlowService(options.rowFlow ?? (async () => []), pageNow),
    lifecycle: new LifecycleService(options.rowFlow ?? (async () => []), pageNow, async () => new Map((await rowsService.coreRows()).filter((row) => row.kind === 'story').map((row) => [row.key.slice(row.key.indexOf(':') + 1), row.title] as const))),
    'replay/stats': new ReplayStatsService(options.journal),
    rows: rowsService,
    asks: new AsksService(options.asks ?? { list: async () => [], answer: async (threadId) => { throw new NotFound(`Thread ${threadId} holds no open ask`) }, onThreadChange: async () => undefined, scan: async () => undefined, backfill: async () => ({ answered: 0, remaining: 0 }) }),
    'limits/budget': new BudgetService(options.budget),
    scorecard: new ScorecardService({ repos: () => github.repos(), prs: (repo) => github.snapshotRead.prs(repo), readBack: (repo, targets) => github.readBack(repo, targets), ...(options.scorecardDayRows === undefined ? {} : { dayRows: options.scorecardDayRows }), ...(options.scorecardRows === undefined ? {} : { rows: options.scorecardRows }), ...(options.scorecardEvents === undefined ? {} : { events: options.scorecardEvents }), ...(options.scorecardAuditEvents === undefined ? {} : { auditEvents: options.scorecardAuditEvents }), ...(options.now === undefined ? {} : { now: options.now }) }),
    machine: new MachineService(machineFacts),
    machines: new MachinesService(link, options.machineProbeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.machineProbeTimeoutMs }),
    sessions: new SessionsService(sessions),
    'api-tokens': new ApiTokensService(apiTokens, (id) => link.revokeApiToken(id)),
    lessons: new LessonsService(options.lessons, pageNow, lessonPolicy, lessonVerbs),
    setup: new SetupService(machineFacts),
    'rows/seen': new SeenService(rowWrites, options.rows?.viewer),
    'rows/bindings': new BindingsService(rowsService),
    frame: frameServices.frame,
    'system/activity': frameServices.activity,
    runway: frameServices.runway,
    env: new EnvService(options.env === undefined ? undefined : { ...options.env, issues: (at) => readGithubSnapshot(github, options.rows ?? {}, at).then((snapshot) => snapshot.github.issues) }, (data) => rowsService.askWhy(data), options.githubWrites === undefined ? undefined : { rerun: ciRerunWith(options.githubWrites.gh).rerunRelease, refusal: async (op) => { const gate = options.rows?.roleGate; return gate === undefined ? null : gate.refusal !== undefined ? gate.refusal(op) : gate.cachedRefusal(op) } }),
    'me/prefs': new PrefsService(options.settings?.readPrefs ?? (async () => ({})), rowWrites === undefined ? undefined : (key, value) => rowWrites.prefs.set(key, value), pageNow),
    'me/viewer': new ViewerService(viewerAccess, pageNow),
    'system/updater': new UpdaterService(options.settings?.updaterProblem ?? (() => null)),
    'system/readiness': readinessService,
    'hub-resource': new HubResourceService(options.heap),
    doctor: new DoctorService(() => options.heal?.records() ?? [], options.rows?.now ?? (() => new Date())),
    limits: new LimitsService(card, frameServices.limits),
    'merge-lane': new MergeLaneService({
      records: () => options.rows?.ledger?.().automation ?? [],
      policy: () => options.rows?.policy?.() ?? { repos: {} },
      rows: async () => (await rowsService.coreRows()).filter((row) => row.kind === 'pr'),
      checks: options.mergeLaneChecks ?? (() => undefined),
      automation: options.automation,
      now: () => new Date(pageNow()),
      newId: randomUUID,
    }),
    'model-select': new ModelSelectService(card),
    'repos/autostart': new AutostartReposService(card),
    'policy-ceiling': new PolicyCeilingService(card),
    recurring: new RecurringListService(options.recurring, options.rows?.now ?? (() => new Date())),
    'setup-page': new SetupPageService({
      card,
      github: options.settings?.github,
      githubApp: options.settings?.githubApp === true,
      hubOnly: options.settings?.hubOnly === true,
      githubRepos: options.settings?.githubRepos,
      addToRegistry: options.settings?.addToRegistry,
      pair: (hubUrl) => pairing.issue(hubUrl),
      machines: () => {
        const connected = new Set(link.connected())
        const ids = [...new Set([...connected, ...Object.keys(link.t3EnvironmentIds())])]
        const label = options.rows?.machineLabel ?? ((machineId: string) => machineId)
        return ids.map((id) => ({ id, label: label(id), connected: connected.has(id) })).sort((a, b) => Number(b.connected) - Number(a.connected) || a.id.localeCompare(b.id))
      },
    }),
    'story-budget': new StoryBudgetService(card),
    'server-stop': new ServerStopService(card),
    'status-review': new StatusReviewService(card, options.statusReview),
    walkthrough: new WalkthroughService({
      card,
      gh: options.settings?.walkthroughGh,
      rows: async (repo) => (await rowsService.find({ query: { repo, $limit: 5000, $select: ['key', 'kind', 'url', 'closes', 'presentation'] } })).data as StageRow[],
    }),
    bugs: new BugService({
      issues: (at) => readGithubSnapshot(github, options.rows ?? {}, at).then((snapshot) => snapshot.github.issues),
      ledger: () => options.rows?.ledger?.() ?? { launches: [] },
      threads: () => link.list(),
      mergedPrs: options.bugs?.mergedPrs ?? (async () => { throw new Unavailable('This hub has no merged-PR read configured') }),
      repos: () => github.repos(),
      gh: options.bugs?.gh,
      readBack: (repo, targets) => github.readBack(repo, targets),
      now: () => new Date(pageNow()),
    }),
    touchpoints: new TouchpointService({
      rows: options.touchpoints?.rows ?? (async () => (await allPageRows(rowsService)).flatMap((row) => touchpointRowOf(row) ?? [])),
      autostarted: () => new Set((options.rows?.ledger?.().launches ?? []).filter((launch) => launch.autostart === true).map((launch) => launch.subjectKey.toLowerCase())),
      readPrefs: card.read,
      writePref: rowWrites?.prefs.set,
      gh: options.touchpoints?.gh ?? options.launch?.gh ?? options.githubWrites?.gh,
      warn: options.log,
      now: card.now,
    }),
    order: new OrderService({ read: card.read, write: card.write, issues: (repo) => github.snapshotRead.issues(repo), prs: (repo) => github.snapshotRead.prs(repo), repos: () => github.repos(), rows: () => rowsService.servedCoreRows(), facts: async () => (await readGithubSnapshot(github, options.rows ?? {}, card.now())).github.issues, launch: { policy: card.policy, autostartRepos: () => options.rows?.autostartRepos?.() ?? null, host: card.host, configMaxThreads: card.configMaxThreads, load: card.load, usage: card.usage, autostartLaunches: card.autostartLaunches, now: card.now, storyPrs: card.storyPrs } }),
    templates: new TemplatesService(card),
    views: new ViewsService(card),
    'repos/projects': new ProjectsService(() => pageRowsOf(rowsService)),
    'limits/providers': new ProvidersService({
      launch: options.launch,
      projects: () => options.rows?.projects?.() ?? [],
      modelSelect: options.settings?.modelSelect ?? (() => undefined),
      machineLabel: options.rows?.machineLabel ?? ((machineId) => machineId),
      environmentIds: () => link.t3EnvironmentIds(),
      now: pageNow,
    }),
  }
  for (const [name, service] of Object.entries(implementations)) {
    app.use(`/api/${name}`, service, { methods: declaredMethods(name) })
  }

  // Every service with `find` (and every `get` that declares a query) gets its declared query schema; the schema is strict, so an unknown key is a 400.
  const validated = (query: ReturnType<typeof findQuerySchema>) => async (context: HookContext) => {
    const parsed = query?.safeParse(context.params.query ?? {})
    if (parsed === undefined) return
    if (!parsed.success) throw new BadRequest('Invalid query', { issues: parsed.error.issues })
    context.params.query = parsed.data
  }
  for (const name of declaredServices()) {
    const query = declaredMethods(name).includes('find') ? findQuerySchema(name) : undefined
    if (declaredMethods(name).includes('find') && query === undefined) throw new Error(`service ${name} declares find without a query schema`)
    const getQuery = getQuerySchema(name)
    if (query === undefined && getQuery === undefined) continue
    app.service(`api/${name}`).hooks({
      before: {
        ...(query === undefined ? {} : { find: [validated(query)] }),
        ...(getQuery === undefined ? {} : { get: [validated(getQuery)] }),
      },
    })
  }

  // #2893: a page reads its snapshot on `connect`, while the live feed is still reading its baseline. A change between the two reads would sit in the baseline and reach the page as no event, so the
  // read of a source's service waits for the baseline: the snapshot is then never newer than the baseline. A REST read with no socket connected waits for nothing.
  for (const source of sources) {
    app.service(source.path).hooks({
      before: {
        find: [async () => void (await feed?.baselined())],
        get: [async () => void (await feed?.baselined())],
      },
    })
  }

  // #2230: a GitHub verb whose read-back failed answers 200 with the row as the mirror holds it; this header says the mirror may not show the write yet (the verb names the failure in `params.mirrorReadFailed`).
  // docketship#5139: `x-merge-updating` says a Merge press only updated the branch (`params.mergeUpdating`), so the PR has not merged yet.
  app.service('api/rows').hooks({
    after: {
      all: [
        async (context: HookContext) => {
          const added: Record<string, string> = {
            ...(typeof context.params.mirrorReadFailed === 'string' ? { 'x-mirror-read': 'failed' } : {}),
            ...(context.params.mergeUpdating === true ? { 'x-merge-updating': 'true' } : {}),
          }
          if (Object.keys(added).length === 0) return
          const http = (context as HookContext & { http?: { headers?: Record<string, string> } }).http
          Object.assign(context, { http: { ...http, headers: { ...http?.headers, ...added } } })
        },
      ],
    },
  })

  // docketship#4101: start-attempts answers once its group is recorded, while the launches go on, so it answers 202 Accepted.
  app.service('api/rows').hooks({
    after: {
      all: [
        async (context: HookContext) => {
          if (context.method !== 'start-attempts') return
          const http = (context as HookContext & { http?: object }).http
          Object.assign(context, { http: { ...http, status: 202 } })
        },
      ],
    },
  })

  app.use(notFound())
  // Every error renders as the same JSON body, whatever the client accepts. `stack` and the original message of a non-Feathers error stay out.
  app.use((error: unknown, _req: IncomingMessage, res: ServerResponse, next: Next) => {
    if (res.headersSent) {
      next(error)
      return
    }
    const { name, message, code, className, data } = toFeathersError(error)
    res.statusCode = code
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ name, message, code, className, ...(data === undefined ? {} : { data }) }))
  })
  return app
}

/** `<service path>: [methods]` for every service registered on the app, read from the app itself. */
export const serviceMethods = (app: ReturnType<typeof createHubApp>): Record<string, string[]> =>
  Object.fromEntries(Object.keys(app.services).map((path) => [path, [...(feathersPackage.getServiceOptions(app.service(path)).methods ?? [])]]))
