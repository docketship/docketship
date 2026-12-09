// docketship#2952: the /priority page reads and writes the hub's `order` service (`GET`/`PUT <hub>/api/order/<repo>`) and reads `GET /api/autostart-repos` for the repos to order,
// with the hub URL and bearer token the rows reads use.
import type { RepoOrder } from '../core/story-order.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'
import { failureText } from './hub-writes.js'
import { failedText, fetchThroughRestart, HttpFailure } from './retry-after.js'
import type { OrderView, PriorityApi } from './priority-types.js'

const hub = (): { url: string; headers: Record<string, string> } => {
  const config = readHubConfig(document)
  if (config === null) throw new Error('This page has no hub to read the order from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN on the bridge')
  return { url: config.url.replace(/\/+$/, ''), headers: bearerHeaders(config) }
}

async function call(method: 'GET' | 'PUT', path: string, body?: unknown): Promise<unknown> {
  const { url, headers } = hub()
  const res = await fetchThroughRestart(`${url}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  if (!res.ok) throw new HttpFailure(res.status, failureText(await res.json().catch(() => null)) ?? failedText(`${method} ${url}${path}`, res))
  return res.json()
}

export const priorityApi: PriorityApi = {
  async repos() {
    const view = (await call('GET', '/api/autostart-repos')) as { repos: Array<{ repo: string }> }
    return view.repos.map((r) => r.repo)
  },
  async load(repo) {
    return (await call('GET', `/api/order/${encodeURIComponent(repo)}`)) as OrderView
  },
  async save(repo, order: RepoOrder) {
    return (await call('PUT', `/api/order/${encodeURIComponent(repo)}`, { version: order.version, epics: order.epics })) as OrderView
  },
}
