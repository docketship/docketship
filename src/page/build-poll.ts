// #2113: the rows stream used to carry the bridge's build id (LIVE-RELOAD, #79). The rows now come from the hub, which does not know the bridge's build,
// so the page asks the bridge for it: once at start, then on a fixed interval. The listener gets the id on the first answer and whenever it changes.
import { browserFetch } from '../adapters/browser.js'
import { startVisiblePoll } from './v2/visible-poll.js'

/** The old stream's heartbeat came every 15 s; a new build is noticed within one interval. */
export const BUILD_POLL_MS = 30_000

/** Polls `GET /api/build`; a failed read is skipped and tried again at the next interval. Returns the stop function. */
export function pollBridgeBuild(onBuild: (buildId: string) => void, intervalMs: number = BUILD_POLL_MS): () => void {
  let last: string | null = null
  let stopped = false
  const read = async (): Promise<void> => {
    try {
      const res = await browserFetch('/api/build')
      if (!res.ok) return
      const body: unknown = await res.json()
      const build = typeof body === 'object' && body !== null && 'build' in body && typeof body.build === 'string' ? body.build : null
      if (stopped || build === null || build === last) return
      last = build
      onBuild(build)
    } catch {
      // The bridge is restarting or unreachable; the next interval asks again.
    }
  }
  void read()
  const stopPoll = startVisiblePoll(() => void read(), intervalMs)
  return () => {
    stopped = true
    stopPoll()
  }
}
