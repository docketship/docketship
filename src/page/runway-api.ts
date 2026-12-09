import { browserFetch } from '../adapters/browser.js'
import type { RunwayResponse } from '../usage/runway-response.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'

/** docketship#3319: `GET /api/runway?series=24h` from the hub the page shell names, or from the page's own origin when the shell names none. Throws when the hub does not answer ok. */
export async function loadRunway(): Promise<RunwayResponse> {
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch('/api/runway?series=24h') : await browserFetch(`${hub.url}/api/runway?series=24h`, { headers: bearerHeaders(hub) })
  if (!res.ok) throw new Error(`GET /api/runway answered ${res.status}`)
  return (await res.json()) as RunwayResponse
}
