// docketship#2340: the /stats page reads `GET /api/replay/stats` on the hub, with the hub URL and bearer token the rows reads use.
import { readHubConfig } from './hub-reads.js'
import { failureText } from './hub-writes.js'
import { failedText, fetchThroughRestart, HttpFailure } from './retry-after.js'
import type { ReplayStats, StatsApi } from './stats-types.js'

export const statsApi: StatsApi = {
  async stats(since) {
    const config = readHubConfig(document)
    if (config === null) throw new Error('This page has no hub to read statistics from: set DOCKETSHIP_HUB_URL and DOCKETSHIP_API_TOKEN on the bridge')
    const url = `${config.url.replace(/\/+$/, '')}/api/replay/stats${since === null ? '' : `?since=${encodeURIComponent(since)}`}`
    const res = await fetchThroughRestart(url, { method: 'GET', headers: { authorization: `Bearer ${config.token}` } })
    if (!res.ok) throw new HttpFailure(res.status, failureText(await res.json().catch(() => null)) ?? failedText(`GET ${url}`, res))
    return (await res.json()) as ReplayStats
  },
}
