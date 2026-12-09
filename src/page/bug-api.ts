// docketship#2980: the page reads the hub's bug list (`GET <hub>/api/bugs?repo=`) and writes a re-tier (`POST <hub>/api/bugs:retier`), with the hub URL and bearer token the rows reads use.
import type { BugList, ListedBug, Tier } from '../core/bug-budget.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'
import { failureText } from './hub-writes.js'
import { failedText, fetchThroughRestart, HttpFailure } from './retry-after.js'

export interface BugApi {
  /** The bugs the home lists for `repo`. */
  load(repo: string): Promise<BugList>
  /** Sets `bug`'s tier; throws the hub's message when the write fails. */
  retier(bug: Pick<ListedBug, 'key' | 'number'>, repo: string, tier: Tier): Promise<void>
}

const hub = (): { url: string; headers: Record<string, string> } => {
  const config = readHubConfig(document)
  if (config === null) throw new Error('This page has no hub to read the bugs from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN on the bridge')
  return { url: config.url.replace(/\/+$/, ''), headers: bearerHeaders(config) }
}

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
  const { url, headers } = hub()
  const res = await fetchThroughRestart(`${url}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  if (!res.ok) throw new HttpFailure(res.status, failureText(await res.json().catch(() => null)) ?? failedText(`${method} ${url}${path}`, res))
  return res.json()
}

export const bugApi: BugApi = {
  async load(repo) {
    return (await call('GET', `/api/bugs?repo=${encodeURIComponent(repo)}`)) as BugList
  },
  async retier(bug, repo, tier) {
    await call('POST', '/api/bugs:retier', { story: `${repo}#${bug.number}`, tier })
  },
}
