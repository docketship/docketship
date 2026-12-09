import { browserFetch } from '../adapters/browser.js'
import { bearerHeaders, type HubConfig } from './hub-reads.js'

// DAEMON-10: tells the picker bridge whether this page is visible, so the bridge's in-process options
// runtime (src/producer/runtime/) polls GitHub every 30 s while a page is visible and every 2 minutes
// while none is. A visible page repeats its report every heartbeat; the bridge drops a page that stops
// reporting (a closed tab, a sleeping laptop).

const HEARTBEAT_MS = 20_000

export interface PresenceOptions {
  send(visible: boolean): void
  heartbeatMs?: number
}

/** Reports the page's visibility now, on every change, and on a heartbeat while visible. Returns a stop function. */
export function startPresence(opts: PresenceOptions): () => void {
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS
  let timer: ReturnType<typeof setInterval> | undefined

  function report(): void {
    const visible = document.visibilityState === 'visible'
    opts.send(visible)
    if (visible && timer === undefined) timer = setInterval(() => opts.send(true), heartbeatMs)
    if (!visible && timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  document.addEventListener('visibilitychange', report)
  report()
  return () => {
    document.removeEventListener('visibilitychange', report)
    if (timer !== undefined) clearInterval(timer)
  }
}

/**
 * The page's presence client id. `crypto.randomUUID` exists only in a secure context, so a page opened over
 * plain HTTP on a tailnet IP (an `allowedHosts` entry) builds the v4 UUID from `getRandomValues`, which every context has.
 */
export function newClientId(c: Pick<Crypto, 'getRandomValues'> & Partial<Pick<Crypto, 'randomUUID'>> = crypto): string {
  if (typeof c.randomUUID === 'function') return c.randomUUID()
  const bytes = c.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The real sender: a keepalive POST, so a hide on tab close still gets out. A failure is ignored; the next heartbeat retries.
 * docketship#2362: with a hub configured the report goes to the hub's `POST /api/system:presence`; without one it goes to the bridge's `/api/presence`.
 */
export function sendPresence(clientId: string, hub: HubConfig | null = null): (visible: boolean) => void {
  const url = hub === null ? '/api/presence' : `${hub.url.replace(/\/+$/, '')}/api/system:presence`
  return (visible) => {
    void browserFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(hub === null ? {} : bearerHeaders(hub)) },
      body: JSON.stringify({ clientId, visible }),
      keepalive: true,
    }).catch(() => undefined)
  }
}
