import { browserFetch } from '../adapters/browser.js'
import type { LaneView } from '../core/merge-lane-card.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'

// docketship#4086: the picker home's Merge lane line and the `/merge-lane` page read `GET /api/merge-lane` (one lane per repo that batches) and presses its pause switch through `POST /api/merge-lane:pause` and `:resume`.

export interface MergeLaneApi {
  load(): Promise<LaneView[]>
  /** Stops the lane of `repo` landing PRs until a resume, or every repo's lane when `repo` is undefined; the reason is the text the PR rows show after `paused:`. */
  pause(repo: string | undefined, reason: string): Promise<void>
  /** Lifts the switch of `repo`, or the workspace switch when `repo` is undefined. */
  resume(repo: string | undefined): Promise<void>
}

async function hubFetch(path: string, init?: RequestInit): Promise<Response> {
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch(path, init) : await browserFetch(`${hub.url}${path}`, { ...init, headers: { ...(init?.headers ?? {}), ...bearerHeaders(hub) } })
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path} answered ${res.status}`)
  return res
}

const post = (path: string, body: unknown): Promise<Response> => hubFetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export const mergeLaneApi: MergeLaneApi = {
  async load() {
    return ((await (await hubFetch('/api/merge-lane')).json()) as { lanes: LaneView[] }).lanes
  },
  async pause(repo, reason) {
    await post('/api/merge-lane:pause', repo === undefined ? { reason } : { repo, reason })
  },
  async resume(repo) {
    await post('/api/merge-lane:resume', repo === undefined ? {} : { repo })
  },
}
