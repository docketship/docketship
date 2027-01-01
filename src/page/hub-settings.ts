// docketship#2359: the page's settings reads and the pref write go to the hub, not the bridge: `GET /api/me/prefs`, `POST /api/me/prefs` (the key rides in the body), `GET /api/limits/providers`, `GET /api/me/viewer`,
// `GET /api/repos/projects` and `GET /api/system/updater`. docketship#2360: the Settings cards' reads and writes go there too (`limits`, `model-select`, `repo-settings`, `autostart-repos`, `templates`, `views`;
// a write is `POST /api/<service>:<verb>`). The hub URL and bearer token are the ones the rows reads use (`readHubConfig`); a page whose shell names no hub keeps the bridge routes (`pageHubSettings` is null).
import type { PageHealth } from '../core/page-rows-types.js'
import type { AskAnswerResult, AskCardData } from './asks-api.js'
import type { StoryBudgetLimits } from '../budget/story-budget-limits.js'
import type { ProjectSummary } from '../config/project-path.js'
import type { ServerStopSetting } from '../core/server-stop.js'
import type { HubServerStopView, HubSetupView, HubStatusReviewSave, HubStatusReviewView, HubStoryBudgetView } from './hub-setup-types.js'
import type { HubConfig } from './hub-reads.js'
import { readHubConfig } from './hub-reads.js'
import { failureText } from './hub-writes.js'
import type { ProvidersPayload } from './provider-pref.js'
import { registerPasskey } from './passkey-register.js'
import { failedText, fetchThroughRestart, HttpFailure } from './retry-after.js'
import type { HubApiToken, HubApiTokenScope, HubPasskeys, HubSession, PolicyCeilingView, SettingsApi } from './settings-types.js'
import type { ListedView, Viewer } from './views-api.js'
import type { ViewSnapshot } from './page-state.js'

export interface HubSettings {
  loadPrefs(): Promise<Record<string, string>>
  savePref(key: string, value: string): Promise<void>
  loadProviders(project: string): Promise<ProvidersPayload>
  loadViewer(): Promise<Viewer>
  loadProjects(): Promise<ProjectSummary[]>
  /** docketship#5126: `GET /api/system/health`, the state store, the relay and the machines as the hub reports them. */
  loadSystemHealth(): Promise<PageHealth>
  loadUpdaterProblem(): Promise<string | null>
  limits: SettingsApi['limits']
  saveLimits: SettingsApi['saveLimits']
  resetLimits: SettingsApi['resetLimits']
  modelSelect: SettingsApi['modelSelect']
  saveModelSelect: SettingsApi['saveModelSelect']
  resetModelSelect: SettingsApi['resetModelSelect']
  repos: SettingsApi['repos']
  setRepoEnabled: SettingsApi['setRepoEnabled']
  offeredRepos: SettingsApi['offeredRepos']
  addRepos: SettingsApi['addRepos']
  autostartRepos: SettingsApi['autostartRepos']
  saveAutostartRepos: SettingsApi['saveAutostartRepos']
  templates: SettingsApi['templates']
  saveTemplate: SettingsApi['save']
  removeTemplate: SettingsApi['remove']
  /** docketship#2347: the setup page's reads and writes. */
  setup(): Promise<HubSetupView>
  setupGo(repos: string[]): Promise<void>
  /** docketship#2346: a pairing code that names `hubUrl`, the URL another machine reaches the hub at. */
  setupPair(hubUrl: string): Promise<{ code: string; expiresAt: string; command: string }>
  /** docketship#3163: `POST /api/machines/{id}:revoke` deletes the machine's agent tokens and ends its connection (docketship#3154). A machine with neither answers 404. */
  revokeMachine(machineId: string): Promise<void>
  /** #3298: `GET /api/sessions`, the browser sign-ins the hub holds, newest first. */
  sessions(): Promise<HubSession[]>
  /** #3298: `POST /api/sessions/{id}:revoke` ends one browser session; an unknown id answers 404. */
  revokeSession(id: string): Promise<void>
  /** #3370: `GET /account/passkey`, the registered passkey count and whether `hub.origin` is set. */
  passkeys(): Promise<HubPasskeys>
  /** #3370: the #3299 registration routes, `POST /account/passkey/options` then `POST /account/passkey`, around the browser's passkey prompt. Rejects with the hub's text or the prompt's failure. */
  registerPasskey(): Promise<void>
  /** #3373: `GET /api/api-tokens`, the named API tokens, oldest first, without their text. */
  apiTokens(): Promise<HubApiToken[]>
  /** #3373: `POST /api/api-tokens`; the answer holds the token text once. */
  createApiToken(name: string, scope: HubApiTokenScope): Promise<HubApiToken & { token: string }>
  /** #3373: `POST /api/api-tokens/{id}:revoke`; an unknown id answers 404. */
  revokeApiToken(id: string): Promise<void>
  /** docketship#4092: `GET /api/policy-ceiling`. */
  policyCeiling(): Promise<PolicyCeilingView>
  storyBudget(): Promise<HubStoryBudgetView>
  saveStoryBudget(limits: Partial<StoryBudgetLimits>): Promise<HubStoryBudgetView>
  /** docketship#350: `GET /api/server-stop`. */
  serverStop(): Promise<HubServerStopView>
  /** docketship#350: `POST /api/server-stop:save`; rejects with the hub's message on a limit out of range. */
  saveServerStop(setting: ServerStopSetting): Promise<HubServerStopView>
  /** docketship#303: `GET /api/status-review`. */
  statusReview(): Promise<HubStatusReviewView>
  /** docketship#303: `POST /api/status-review:save`; rejects with the hub's message on a time that is not HH:MM. */
  saveStatusReview(setting: HubStatusReviewSave): Promise<HubStatusReviewView>
  resetStoryBudget(): Promise<void>
  listViews(): Promise<ListedView[]>
  saveView(name: string, snapshot: ViewSnapshot): Promise<void>
  removeView(name: string, source: ListedView['source']): Promise<void>
  publishView(name: string): Promise<void>
  /** docketship#2958: `GET /api/asks`, the open typed asks. */
  asks(): Promise<AskCardData[]>
  answerAsk(threadId: string, input: { label: string } | { more: string }): Promise<AskAnswerResult>
  openThread(threadId: string): Promise<void>
}

export interface HubSettingsDeps {
  /** A test's `fetch`. Default: the page's own, which waits out a 503 Retry-After. */
  fetch?: typeof fetch
}

export function createHubSettings(config: HubConfig, deps: HubSettingsDeps = {}): HubSettings {
  const base = config.url.replace(/\/+$/, '')
  const send = (url: string, init: RequestInit): Promise<Response> => (deps.fetch === undefined ? fetchThroughRestart(url, init) : deps.fetch(url, init))
  const call = async (path: string, method: string, body?: unknown): Promise<Response> => {
    const url = `${base}${path}`
    const headers = { authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }
    const res = await send(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if (!res.ok) throw new HttpFailure(res.status, failureText(await res.json().catch(() => null)) ?? failedText(`${method} ${url}`, res))
    return res
  }
  const readJson = async <T>(path: string): Promise<T> => (await (await call(path, 'GET')).json()) as T
  const writeJson = async <T>(path: string, body: unknown = {}): Promise<T> => (await (await call(path, 'POST', body)).json()) as T
  /** The `/account` routes answer plain text on a failure, so the message is the response text. */
  const accountPost = async (path: string, body: unknown): Promise<unknown> => {
    const res = await send(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    if (!res.ok) throw new HttpFailure(res.status, (await res.text().catch(() => '')).trim() || failedText(`POST ${base}${path}`, res))
    return res.json().catch(() => ({}))
  }
  const hub: HubSettings = {
    loadPrefs: async () => (await call('/api/me/prefs', 'GET')).json() as Promise<Record<string, string>>,
    savePref: async (key, value) => void (await call('/api/me/prefs', 'POST', { key, value })),
    loadProviders: async (project) => (await call(`/api/limits/providers?project=${encodeURIComponent(project)}`, 'GET')).json() as Promise<ProvidersPayload>,
    loadViewer: async () => (await call('/api/me/viewer', 'GET')).json() as Promise<Viewer>,
    loadProjects: async () => ((await (await call('/api/repos/projects', 'GET')).json()) as { projects: ProjectSummary[] }).projects,
    loadSystemHealth: () => readJson('/api/system/health'),
    loadUpdaterProblem: async () => ((await (await call('/api/system/updater', 'GET')).json()) as { problem: string | null }).problem,
    limits: (machine) => readJson(machine === undefined ? '/api/limits' : `/api/limits?machine=${encodeURIComponent(machine)}`),
    saveLimits: (limits, machine) => writeJson('/api/limits:save', machine === undefined ? limits : { ...limits, forMachine: machine }),
    resetLimits: async () => void (await writeJson('/api/limits:reset')),
    modelSelect: () => readJson('/api/limits/model-select'),
    saveModelSelect: (config) => writeJson('/api/limits/model-select:save', config),
    resetModelSelect: async () => void (await writeJson('/api/limits/model-select:reset')),
    repos: () => readJson('/api/repo-settings'),
    setRepoEnabled: (repo, enabled, remind) => writeJson('/api/repo-settings:switch', { repo, enabled, ...(remind === true ? { remind } : {}) }),
    offeredRepos: () => readJson('/api/repo-settings/offered'),
    addRepos: (repos) => writeJson('/api/repo-settings:add', { repos }),
    autostartRepos: () => readJson('/api/repos/autostart'),
    saveAutostartRepos: async (repos) => {
      await writeJson('/api/repos/autostart:save', { repos })
      return hub.autostartRepos()
    },
    templates: (root) => readJson(`/api/templates?project=${encodeURIComponent(root)}`),
    saveTemplate: async (action, text) => void (await writeJson('/api/templates:save', { action, text })),
    removeTemplate: async (action) => void (await writeJson('/api/templates:reset', { action })),
    setup: () => readJson('/api/setup-page'),
    setupGo: async (repos) => void (await writeJson('/api/setup-page:go', { repos })),
    setupPair: (hubUrl) => writeJson('/api/setup-page:pair', { hubUrl }),
    revokeMachine: async (machineId) => void (await writeJson(`/api/machines/${encodeURIComponent(machineId)}:revoke`)),
    sessions: async () => (await readJson<{ sessions: HubSession[] }>('/api/sessions')).sessions,
    revokeSession: async (id) => void (await writeJson(`/api/sessions/${encodeURIComponent(id)}:revoke`)),
    passkeys: () => readJson('/account/passkey'),
    registerPasskey: () => registerPasskey({ post: accountPost }),
    apiTokens: async () => (await readJson<{ tokens: HubApiToken[] }>('/api/api-tokens')).tokens,
    createApiToken: (name, scope) => writeJson('/api/api-tokens', { name, scope }),
    revokeApiToken: async (id) => void (await writeJson(`/api/api-tokens/${encodeURIComponent(id)}:revoke`)),
    policyCeiling: () => readJson('/api/policy-ceiling'),
    storyBudget: () => readJson('/api/story-budget'),
    saveStoryBudget: (limits) => writeJson('/api/story-budget:save', limits),
    serverStop: () => readJson('/api/server-stop'),
    saveServerStop: (setting) => writeJson('/api/server-stop:save', setting),
    statusReview: () => readJson('/api/status-review'),
    saveStatusReview: (setting) => writeJson('/api/status-review:save', setting),
    resetStoryBudget: async () => void (await writeJson('/api/story-budget:reset')),
    listViews: async () => (await readJson<{ views: ListedView[] }>('/api/views')).views,
    saveView: async (name, snapshot) => void (await writeJson('/api/views:save', { name, ...snapshot })),
    removeView: async (name, source) => void (await writeJson('/api/views:delete', { name, source })),
    publishView: async (name) => void (await writeJson('/api/views:share', { name })),
    asks: () => readJson('/api/asks'),
    answerAsk: (threadId, input) => writeJson(`/api/asks/${encodeURIComponent(threadId)}:answer`, input),
    openThread: async (threadId) => void (await writeJson(`/api/threads/${encodeURIComponent(threadId)}:open`)),
  }
  return hub
}

/** The hub settings client for the hub the page shell names, built on first use and kept; null while the shell names none (or there is no document). */
let held: HubSettings | undefined
export function pageHubSettings(): HubSettings | null {
  if (held !== undefined) return held
  const config = typeof document === 'undefined' ? null : readHubConfig(document)
  if (config === null) return null
  held = createHubSettings(config)
  return held
}
