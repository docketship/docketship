import { browserFetch } from '../adapters/browser.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'

// The home's autostart control (the owner, 2026-11-11): the hub's pause state, this hour's starts and the ready stories in autostart repos, and the pause/resume write.

export interface AutostartState {
  paused: boolean
  startsThisHour: number
  perHour: number
  running: number
  /** Stories autostart can start or will start once the blockers that close without the owner do (the hub's `GET /api/frame/supply` `queue`). */
  ready: number
}

export interface AutostartApi {
  load(): Promise<AutostartState>
  setPaused(paused: boolean): Promise<void>
}

async function hubFetch(path: string, init?: RequestInit): Promise<Response> {
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch(path, init) : await browserFetch(`${hub.url}${path}`, { ...init, headers: { ...(init?.headers ?? {}), ...bearerHeaders(hub) } })
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path} answered ${res.status}`)
  return res
}

export const autostartApi: AutostartApi = {
  async load() {
    // `ready` is the hub's supply queue (`buildSupply`): the stories autostart could start, which applies each repo's label gate, blocking labels and repo max. Counting the ready rows of every autostart repo
    // read 53 while 52 of them sat in repos that require an `approved` label none carried.
    const [limits, supply] = await Promise.all([
      hubFetch('/api/limits').then((r) => r.json() as Promise<{ effective: { autostartPausedAt: string | null; totalAutostartsPerHour: number }; usage: { running: number; autostartsLastHour: number } }>),
      hubFetch('/api/frame/supply').then((r) => r.json() as Promise<{ queue: number }>),
    ])
    return {
      paused: limits.effective.autostartPausedAt !== null,
      startsThisHour: limits.usage.autostartsLastHour,
      perHour: limits.effective.totalAutostartsPerHour,
      running: limits.usage.running,
      ready: supply.queue,
    }
  },
  async setPaused(paused) {
    await hubFetch('/api/limits:autostart', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'total', paused }) })
  },
}
