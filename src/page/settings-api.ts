import type { ProjectSummary } from '../config/project-path.js'
import type { ThreadResult } from './page-state.js'
import { hub, loadHubRows, pageHubConfig } from './api.js'
import type { HubRepoSetting } from './hub-reads.js'
import { pageHubSettings, type HubSettings } from './hub-settings.js'
import { hubMachine } from './hub-machine.js'
import { failedText, fetchThroughRestart } from './retry-after.js'
import type { TailnetAccess } from '../host/tailnet-access.js'
import type { RepoHealth, SettingsApi, SyncHealth } from './settings-types.js'

/** BRIEF-3 (#105): the real `SettingsApi`, thin `fetch` wrappers over `/api/templates` and `/api/repos/projects`; the preview rows come from the hub (#2113). */
async function call(path: string, method: string, body?: unknown): Promise<Response> {
  const res = await fetchThroughRestart(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!res.ok) {
    const errBody: unknown = await res.json().catch(() => null)
    const message = typeof errBody === 'object' && errBody !== null && 'error' in errBody && typeof errBody.error === 'string' ? errBody.error : failedText(`${method} ${path}`, res)
    throw new Error(message)
  }
  return res
}

const project = (root: string): string => `project=${encodeURIComponent(root)}`

/**
 * docketship#2362: the Settings card's read health from the hub's repo list. The hub reads each repo's issues and PRs in one backfill, so one `readAt` fills both ages. The hub holds no sync lease
 * (the bridge's `/api/sync` reported one), so a hub answer is never `stale`; `leaseExpiresAt` stays null and the shared store's state is not part of this answer.
 */
export function syncHealthOf(settings: HubRepoSetting[]): SyncHealth {
  const repos: RepoHealth[] = settings.map((s) => ({ repo: s.repo, tracker: s.tracker, issuesAt: s.readAt, prsAt: s.readAt, error: s.error, failingSince: s.failingSince, rateLimitedResetAt: s.rateLimitedResetAt, rateLimited: s.rateLimited }))
  return { repos, stale: false, store: 'ok', leaseExpiresAt: null }
}

/** The hub settings client, or a rejection the Story budget card shows when the page shell names no hub. */
function requireHubBudget(): HubSettings {
  const hub = pageHubSettings()
  if (hub === null) throw new Error('The story budget is kept by the hub, and this page names none.')
  return hub
}

/** The hub settings client, or a rejection the Preview servers card shows when the page shell names no hub. */
function requireHubServerStop(): HubSettings {
  const hub = pageHubSettings()
  if (hub === null) throw new Error('The preview server limits are kept by the hub, and this page names none.')
  return hub
}

/** The hub settings client, or a rejection the Daily status review card shows when the page shell names no hub. */
function requireHubStatusReview(): HubSettings {
  const hub = pageHubSettings()
  if (hub === null) throw new Error('The daily status review is kept by the hub, and this page names none.')
  return hub
}

/** The hub settings client, or a rejection the sessions card shows when the page shell names no hub. */
function requireHubSessions(): HubSettings {
  const hub = pageHubSettings()
  if (hub === null) throw new Error('Browser sessions are kept by the hub, and this page names none.')
  return hub
}

/** The hub settings client, or a rejection the Passkeys card shows when the page shell names no hub. */
function requireHubPasskeys(): HubSettings {
  const hub = pageHubSettings()
  if (hub === null) throw new Error('Passkeys are kept by the hub, and this page names none.')
  return hub
}

/** The hub settings client, or a rejection the API tokens card shows when the page shell names no hub. */
function requireHubApiTokens(): HubSettings {
  const hub = pageHubSettings()
  if (hub === null) throw new Error('API tokens are kept by the hub, and this page names none.')
  return hub
}

export const settingsApi: SettingsApi = {
  // docketship#2359: projects, prefs and the viewer come from the hub when the page shell names one, and from the bridge otherwise.
  projects: async () => pageHubSettings()?.loadProjects() ?? ((await (await call('/api/repos/projects', 'GET')).json()) as { projects: ProjectSummary[] }).projects,
  // docketship#2360: the cards below read and write on the hub when the page shell names one, and on the bridge otherwise. A template preview stays on the bridge.
  templates: async (root) => pageHubSettings()?.templates(root) ?? ((await call(`/api/templates?${project(root)}`, 'GET')).json() as ReturnType<SettingsApi['templates']>),
  rows: async (root) => {
    const payload = await loadHubRows(root)
    // A story or epic previews by its bare `owner/repo#7`, a PR or environment row by its subject key: the ids the preview route resolves.
    return payload.rows.map((row) => ({ id: row.kind === 'story' || row.kind === 'epic' ? row.key.slice(row.key.indexOf(':') + 1) : row.key, title: row.title }))
  },
  save: async (action, text) => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.saveTemplate(action, text)
    await call(`/api/templates/${action}`, 'PUT', { text })
  },
  remove: async (action) => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.removeTemplate(action)
    await call(`/api/templates/${action}`, 'DELETE')
  },
  loadPrefs: async () => pageHubSettings()?.loadPrefs() ?? ((await call('/api/me/prefs', 'GET')).json() as Promise<Record<string, string>>),
  savePref: async (key, value) => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.savePref(key, value)
    await call(`/api/me/prefs/${encodeURIComponent(key)}`, 'PUT', { value })
  },
  // #2361: the theme sync and the tailnet addresses are machine facts; the hub reads them through the agent when the page has one.
  syncTheme: async () => hubMachine()?.syncTheme() ?? ((await call('/api/theme-setup', 'POST')).json() as Promise<ThreadResult>),
  themeReportedAt: async () => hubMachine()?.themeReportedAt() ?? ((await (await call('/api/theme-setup', 'GET')).json()) as { reportedAt: string | null }).reportedAt,
  viewer: async () => pageHubSettings()?.loadViewer() ?? ((await call('/api/me/viewer', 'GET')).json() as ReturnType<SettingsApi['viewer']>),
  tailnetAccess: async () => hubMachine()?.tailnetAccess() ?? ((await call('/api/tailnet-access', 'GET')).json() as Promise<TailnetAccess>),
  modelSelect: async () => pageHubSettings()?.modelSelect() ?? ((await call('/api/limits/model-select', 'GET')).json() as ReturnType<SettingsApi['modelSelect']>),
  saveModelSelect: async (config) => pageHubSettings()?.saveModelSelect(config) ?? ((await call('/api/limits/model-select', 'PUT', config)).json() as Promise<{ warnings: string[] }>),
  resetModelSelect: async () => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.resetModelSelect()
    await call('/api/limits/model-select', 'DELETE')
  },
  limits: async (machine) => pageHubSettings()?.limits(machine) ?? ((await call('/api/limits', 'GET')).json() as ReturnType<SettingsApi['limits']>),
  saveLimits: async (limits, machine) => pageHubSettings()?.saveLimits(limits, machine) ?? ((await call('/api/limits', 'PUT', limits)).json() as ReturnType<SettingsApi['saveLimits']>),
  resetLimits: async () => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.resetLimits()
    await call('/api/limits', 'DELETE')
  },
  // docketship#4092: the ceiling is the hub's; a page that names no hub has none to show.
  policyCeiling: async () => pageHubSettings()?.policyCeiling() ?? null,
  // docketship#2417: the story budget is the hub's; the bridge serves no route for it.
  storyBudget: async () => requireHubBudget().storyBudget(),
  saveStoryBudget: async (limits) => requireHubBudget().saveStoryBudget(limits),
  resetStoryBudget: async () => requireHubBudget().resetStoryBudget(),
  // docketship#303: the daily status review runs in the hub; the bridge serves no route for it.
  serverStop: async () => requireHubServerStop().serverStop(),
  saveServerStop: async (setting) => requireHubServerStop().saveServerStop(setting),
  statusReview: async () => requireHubStatusReview().statusReview(),
  saveStatusReview: async (setting) => requireHubStatusReview().saveStatusReview(setting),
  // docketship#2362: with a hub, the repo switches come from its `GET /api/repo-settings` (the switch writes `POST /api/repo-settings:switch`); with none, from the bridge's `/api/repos`.
  repos: async () => (pageHubConfig() === null ? ((await call('/api/repos', 'GET')).json() as ReturnType<SettingsApi['repos']>) : (await hub().repoSettings()).map(({ repo, enabled }) => ({ repo, enabled }))),
  setRepoEnabled: async (repo, enabled) => pageHubSettings()?.setRepoEnabled(repo, enabled) ?? ((await call(`/api/repos/${repo}`, 'PUT', { enabled })).json() as ReturnType<SettingsApi['setRepoEnabled']>),
  // Adding a repo writes the hub's registry; a page that names no hub has no registry to add to.
  offeredRepos: async () => requireHubRegistry().offeredRepos(),
  addRepos: async (repos) => requireHubRegistry().addRepos(repos),
  autostartRepos: async () => pageHubSettings()?.autostartRepos() ?? ((await call('/api/repos/autostart', 'GET')).json() as ReturnType<SettingsApi['autostartRepos']>),
  saveAutostartRepos: async (repos) => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.saveAutostartRepos(repos)
    await call('/api/repos/autostart', 'PUT', { repos })
    return settingsApi.autostartRepos()
  },
  // #3298: browser sessions are the hub's; a page that names no hub has none to list.
  sessions: async () => pageHubSettings()?.sessions() ?? null,
  revokeSession: async (id) => requireHubSessions().revokeSession(id),
  // #3370: passkeys are the hub's; a page that names no hub has none to register.
  passkeys: async () => pageHubSettings()?.passkeys() ?? null,
  registerPasskey: async () => requireHubPasskeys().registerPasskey(),
  // #3373: API tokens are the hub's; a page that names no hub has none to list or create.
  apiTokens: async () => pageHubSettings()?.apiTokens() ?? null,
  createApiToken: async (name, scope) => requireHubApiTokens().createApiToken(name, scope),
  revokeApiToken: async (id) => requireHubApiTokens().revokeApiToken(id),
  // docketship#5126: the System card reads the hub's health; a page that names no hub has none to show.
  systemHealth: async () => pageHubSettings()?.loadSystemHealth() ?? null,
  // Read health is the hub's; a page that names no hub has none to show (the bridge's `/api/sync` is no longer parsed here).
  syncHealth: async () => (pageHubConfig() === null ? syncHealthOf([]) : syncHealthOf(await hub().repoSettings())),
  preview: async (action, id, text) => (await call(`/api/templates/${action}/preview`, 'POST', { id, text })).json() as ReturnType<SettingsApi['preview']>,
}

function requireHubRegistry(): HubSettings {
  const hub = pageHubSettings()
  if (hub === null) throw new Error('The registry is kept by the hub, and this page names none.')
  return hub
}
