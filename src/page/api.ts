import { pollBridgeBuild } from './build-poll.js'
import { createHubReads, readHubConfig, type HubConfig, type HubReads } from './hub-reads.js'
import { pageHubSettings } from './hub-settings.js'
import { hubMachine } from './hub-machine.js'
import { createHubWrites, failureText, type HubWrites } from './hub-writes.js'
import type { PageRowsPayload } from '../core/page-rows-types.js'
import type { PageApi, RowsEvent, StreamStatus, ThreadResult } from './page-state.js'
import type { ProvidersPayload } from './provider-pref.js'
import { failedText, fetchThroughRestart, HttpFailure } from './retry-after.js'

export type {  PageApi,  } from './page-state.js'

/**
 * The real `PageApi` (`main.tsx`'s bootstrap, split out here so it's testable without mounting the page): every method a thin
 * `fetch`/`EventSource` wrapper. #2113: rows, health and the row log come from the hub (`hub-reads.ts`); every button posts its args to
 * the hub's `rows/{id}:<verb>` (#2233, `hub-writes.ts`); the other reads keep `fetch`'s no-body default.
 */
async function call(path: string, method: string, body?: unknown): Promise<Response> {
  const res = await fetchThroughRestart(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!res.ok) {
    const errBody: unknown = await res.json().catch(() => null)
    throw new HttpFailure(res.status, failureText(errBody) ?? failedText(`${method} ${path}`, res))
  }
  return res
}

/** The hub the bridge (or the hub itself) named in the page shell, or null when the shell names none. */
export function pageHubConfig(): HubConfig | null {
  return typeof document === 'undefined' ? null : readHubConfig(document)
}

/** #2113: the hub the bridge named in the page shell; read on first use and kept. A page with no config throws each time it is asked. */
let hubReads: HubReads | undefined
export function hub(): HubReads {
  if (hubReads !== undefined) return hubReads
  const config = typeof document === 'undefined' ? null : readHubConfig(document)
  if (config === null) throw new Error('This page has no hub to read rows from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN on the bridge')
  hubReads = createHubReads(config)
  return hubReads
}

/** #413, #2113: the row's status log as text, one line per entry, from the hub's `GET /api/rows/{id}/log?format=text`. `key` is the row subject key. A non-2xx answer throws its status code. */
export const fetchRowLog = (key: string): Promise<string> => hub().fetchRowLog(key)

/** docketship#4216: the file names of a PR row's pull request, from the hub's `GET /api/rows/{id}/files`. `key` is the row subject key. A non-2xx answer, or a page with no hub, rejects (the box reads it with `.then`, so a synchronous throw would escape the effect). */
export const fetchRowFiles = async (key: string): Promise<string[]> => hub().fetchRowFiles(key)

/** docketship#4105: the launches a story's budget window has left, from the hub's `GET /api/rows/{id}/attempt-room`; null when the hub keeps no budget. A non-2xx answer, or a page with no hub, rejects. */
export const fetchAttemptRoom = async (key: string): Promise<number | null> => hub().fetchAttemptRoom(key)

/** #2113: the rows `project` filters (or every row), and the health, from the hub. The Settings page reads its preview rows through this. */
export const loadHubRows = (project?: string | null): Promise<PageRowsPayload> => hub().loadRows(project)

/** The hub's rows and events, plus the bridge's build id (LIVE-RELOAD, #79), which the hub does not carry. */
function connectRows(onEvent: (event: RowsEvent) => void, onBuild?: (buildId: string) => void, onStatus?: (status: StreamStatus) => void): () => void {
  const stopBuild = onBuild === undefined ? () => undefined : pollBridgeBuild(onBuild)
  let stopRows: () => void
  try {
    stopRows = hub().connectRows(onEvent, undefined, onStatus)
  } catch {
    onStatus?.({ state: 'reconnecting', heardAt: null })
    stopRows = () => undefined
  }
  return () => {
    stopBuild()
    stopRows()
  }
}

/** #2233: row actions and the seen record go to the hub, which names the viewer whose record it keeps. */
let hubWrites: HubWrites | undefined
export function writes(): HubWrites {
  if (hubWrites !== undefined) return hubWrites
  const config = typeof document === 'undefined' ? null : readHubConfig(document)
  if (config === null) throw new Error('This page has no hub to send actions to: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN on the bridge')
  hubWrites = createHubWrites(config)
  return hubWrites
}

export const api: PageApi & Required<Pick<PageApi, 'loadSeen' | 'saveSeen'>> = {
  loadRows: () => loadHubRows(),
  // docketship#2359: the settings reads and the pref write go to the hub when the page shell names one, and to the bridge otherwise.
  loadUpdaterProblem: async () => (pageHubSettings()?.loadUpdaterProblem() ?? ((await call('/api/system/updater', 'GET')).json() as Promise<{ problem: string | null }>).then((b) => b.problem)),
  connectRows,
  act: (key, op, args) => writes().act(key, op, args),
  attemptRoom: fetchAttemptRoom,
  // #2361: the theme sync launches a T3 thread on a machine; with a hub, the hub asks the agent on it.
  syncTheme: async () => hubMachine()?.syncTheme() ?? ((await call('/api/theme-setup', 'POST')).json() as Promise<ThreadResult>),
  themeReportedAt: async () => hubMachine()?.themeReportedAt() ?? (((await (await call('/api/theme-setup', 'GET')).json()) as { reportedAt: string | null }).reportedAt),
  // docketship#2362: the toast's Fix and the Refresh button go to the hub when the page names one; a page with none still reaches the bridge's routes.
  setRepoEnabled: async (repo, enabled, remind) => pageHubSettings()?.setRepoEnabled(repo, enabled, remind) ?? (await call(`/api/repos/${repo}`, 'PUT', { enabled })).json(),
  fixError: async (error) => (pageHubConfig() === null ? ((await call('/api/errors/fix', 'POST', error)).json() as Promise<ThreadResult>) : writes().fixError(error)),
  refresh: async () => (pageHubConfig() === null ? void (await call('/api/refresh', 'POST')) : writes().refresh()),
  loadProviders: async (project) => pageHubSettings()?.loadProviders(project) ?? ((await call(`/api/limits/providers?project=${encodeURIComponent(project)}`, 'GET')).json() as Promise<ProvidersPayload>),
  loadPrefs: async () => pageHubSettings()?.loadPrefs() ?? ((await call('/api/me/prefs', 'GET')).json() as Promise<Record<string, string>>),
  savePref: async (key, value) => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.savePref(key, value)
    await call(`/api/me/prefs/${encodeURIComponent(key)}`, 'PUT', { value })
  },
  loadSeen: () => writes().loadSeen(),
  saveSeen: (kind, entries) => writes().saveSeen(kind, entries),
}
