import { pageHubSettings } from './hub-settings.js'
import type { ViewSnapshot } from './page-state.js'
import { failedText, fetchThroughRestart } from './retry-after.js'

/** VIEWS-2 (#40): a saved view as `GET /api/views` lists it. No zod here; `src/config/saved-view.ts` validates on the bridge. */
export interface ListedView extends ViewSnapshot {
  name: string
  source: 'personal' | 'shared'
}

/** TEAM-1 (#42): `GET /api/me/viewer`. The page reads the role; the Settings page also shows the login and whether it is missing from the members list. */
export interface Viewer {
  login?: string | null
  role: 'maintainer' | 'member' | 'guest'
  notListed?: true
}

export interface ViewsApi {
  list(): Promise<ListedView[]>
  save(name: string, snapshot: ViewSnapshot): Promise<void>
  /** `source` picks the layer; a shared delete rewrites and commits the default config. Default: personal. */
  remove(name: string, source?: ListedView['source']): Promise<void>
  publish(name: string): Promise<void>
  /** VIEWS-352 (#352): who is looking; the page shows Publish to a maintainer only. */
  viewer(): Promise<Viewer>
}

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

const named = (name: string): string => `/api/views/${encodeURIComponent(name)}`

export const viewsApi: ViewsApi = {
  // docketship#2360: the saved views are listed, saved, removed and published on the hub when the page shell names one.
  list: async () => pageHubSettings()?.listViews() ?? ((await (await call('/api/views', 'GET')).json()) as { views: ListedView[] }).views,
  save: async (name, snapshot) => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.saveView(name, snapshot)
    await call(named(name), 'PUT', snapshot)
  },
  remove: async (name, source = 'personal') => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.removeView(name, source)
    await call(source === 'shared' ? `${named(name)}?source=shared` : named(name), 'DELETE')
  },
  publish: async (name) => {
    const hub = pageHubSettings()
    if (hub !== null) return hub.publishView(name)
    await call(`${named(name)}/publish`, 'POST')
  },
  // docketship#2359: the hub answers who is looking when the page shell names one.
  viewer: async () => pageHubSettings()?.loadViewer() ?? ((await (await call('/api/me/viewer', 'GET')).json()) as Viewer),
}
