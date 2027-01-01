// #2113: the page's rows, health and row log come from the hub, not the bridge. The bridge serves the page and writes the hub's URL and bearer token
// into it (`pageHtml`); this client reads them from the document. REST carries the bearer header; the live socket carries the token in its auth step
// (a browser cannot set a header on a WebSocket). Contract: reqts/hub-rows-read.md, story 3 "Client contract".
import { io, type Socket } from 'socket.io-client'
import { browserFetch, browserNow } from '../adapters/browser.js'
import type { PageHealth, PageRow, PageRowsPayload } from '../core/page-rows-types.js'
import { logEvent } from './picker-log.js'
import type { RowsEvent, StreamStatus } from './page-state.js'

export interface HubConfig {
  url: string
  token: string
}

/** The element `pageHtml` writes the hub config into. */
const HUB_CONFIG_ELEMENT_ID = 'picker-hub-config'

/**
 * The hub config the bridge put in the page, or null when the bridge has no hub configured (or the element is unreadable).
 * #2358: a shell the hub serves says `{"sameOrigin":true}`; the config is then the page's own origin with an empty token, and requests ride the session cookie.
 */
export function readHubConfig(doc: Document, origin: string | undefined = globalThis.location?.origin): HubConfig | null {
  const text = doc.getElementById(HUB_CONFIG_ELEMENT_ID)?.textContent
  if (text === undefined || text === null || text === '') return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && 'sameOrigin' in parsed && parsed.sameOrigin === true) return origin === undefined || origin === '' ? null : { url: origin.replace(/\/+$/, ''), token: '' }
    if (typeof parsed !== 'object' || parsed === null || !('url' in parsed) || !('token' in parsed)) return null
    const { url, token } = parsed
    return typeof url === 'string' && typeof token === 'string' && url !== '' && token !== '' ? { url: url.replace(/\/+$/, ''), token } : null
  } catch {
    return null
  }
}

/** The bearer header for `config`; none when the token is empty (a page the hub serves), which then rides the session cookie. */
export const bearerHeaders = (config: HubConfig): Record<string, string> => (config.token === '' ? {} : { authorization: `Bearer ${config.token}` })

/** The hub caps one rows page at 5000 (`MAX_LIMIT` in packages/hub/src/rows-service.ts); a larger set is read in pages of this size. */
const PAGE_SIZE = 5000

interface RowsPage {
  total: number
  data: PageRow[]
}

/** A hub answer outside 2xx; `status` 401 or 403 means the hub refused the token. */
class HubStatusError extends Error {
  constructor(
    path: string,
    readonly status: number,
  ) {
    super(`hub GET ${path} answered ${status}`)
  }
}

/** First wait before a reconnect after a failed snapshot, doubled per failure up to the cap, and reset by a good snapshot. */
const RECONNECT_FIRST_MS = 1000
const RECONNECT_CAP_MS = 30_000

/** True when a failed hub read was the hub refusing the token (a 401 or 403 answer). */
export function isHubRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && (error.status === 401 || error.status === 403)
}

/** One repo the hub serves, as `GET /api/repo-settings` answers it (docketship#2362): its switch and the health of its last GitHub read. */
export interface HubRepoSetting {
  repo: string
  enabled: boolean
  tracker: string
  readAt: string | null
  error: string | null
  failingSince: string | null
  rateLimited: boolean
  rateLimitedResetAt: string | null
}

export interface HubReads {
  /** docketship#2362: `GET /api/repo-settings`, every repo the hub serves with its switch and read health. */
  repoSettings(): Promise<HubRepoSetting[]>
  /** docketship#2362: `GET /api/system/activity`, the per-machine thread counts behind the activity strip. A non-2xx answer throws its status code. */
  activity(): Promise<unknown>
  /** Every row (all pages) and the health, as the bridge's `GET /api/rows` answered them. `project` filters both. */
  loadRows(project?: string | null): Promise<PageRowsPayload>
  /** `GET /api/rows/{id}/log?format=text`. A non-2xx answer throws its status code. */
  fetchRowLog(key: string): Promise<string>
  /** docketship#4216: `GET /api/rows/{id}/files`, the file names of a PR row's pull request. A non-2xx answer throws its status code. */
  fetchRowFiles(key: string): Promise<string[]>
  /** docketship#4105: `GET /api/rows/{id}/attempt-room`, the launches the story's budget window has left; null when the hub keeps no story budget. A non-2xx answer throws its status code. */
  fetchAttemptRoom(key: string): Promise<number | null>
  /** Reads the full state, then follows the hub's events; returns the unsubscribe. Reconnects by itself, and re-reads the full state each time. */
  connectRows(onEvent: (event: RowsEvent) => void, onBuild?: (buildId: string) => void, onStatus?: (status: StreamStatus) => void): () => void
}

export interface HubReadsDeps {
  fetch?: typeof fetch
}

export function createHubReads(config: HubConfig, deps: HubReadsDeps = {}): HubReads {
  const doFetch = deps.fetch ?? browserFetch
  const base = config.url.replace(/\/+$/, '')
  const getRaw = (path: string): Promise<Response> => doFetch(`${base}${path}`, { headers: bearerHeaders(config) })
  const get = async (path: string): Promise<Response> => {
    const res = await getRaw(path)
    if (!res.ok) throw new HubStatusError(path.split('?')[0] ?? path, res.status)
    return res
  }
  const projectQuery = (project: string | null | undefined): string => (project === null || project === undefined ? '' : `&project=${encodeURIComponent(project)}`)

  async function loadHealth(project?: string | null): Promise<PageHealth> {
    const query = project === null || project === undefined ? '' : `?project=${encodeURIComponent(project)}`
    return (await (await get(`/api/system/health${query}`)).json()) as PageHealth
  }

  async function loadRows(project?: string | null): Promise<PageRowsPayload> {
    const readRows = async (): Promise<PageRow[]> => {
      const rows: PageRow[] = []
      for (;;) {
        const page = (await (await get(`/api/rows?%24limit=${PAGE_SIZE}&%24skip=${rows.length}${projectQuery(project)}`)).json()) as RowsPage
        rows.push(...page.data)
        if (page.data.length === 0 || rows.length >= page.total) return rows
      }
    }
    const [rows, health] = await Promise.all([readRows(), loadHealth(project)])
    return { rows, health }
  }

  function connectRows(onEvent: (event: RowsEvent) => void, onBuild?: (buildId: string) => void, onStatus?: (status: StreamStatus) => void): () => void {
    void onBuild // The hub does not know the bridge's build; `api.ts` polls the bridge for it.
    let heardAt: number | null = null
    let disposed = false
    let health: PageHealth | null = null
    /** Events that arrive between a (re)connect and its snapshot; applied after it. */
    let pending: Array<() => RowsEvent | null> | null = null
    let failures = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    let messages = 0
    let lastState: StreamStatus['state'] | null = null
    const report = (state: StreamStatus['state'], reason?: string): void => {
      if (state !== lastState || reason !== undefined) logEvent('live-status', { state, messages, ...(reason === undefined ? {} : { reason }) })
      lastState = state
      onStatus?.({ state, heardAt })
    }
    const heard = (): void => {
      messages += 1
      heardAt = browserNow()
      report('live')
    }
    const upsert = (row: PageRow): RowsEvent | null => (health === null ? null : { type: 'diff', diff: { upsert: [row], remove: [], health } })
    const apply = (make: () => RowsEvent | null): void => {
      if (pending !== null) {
        pending.push(make)
        return
      }
      const event = make()
      if (event !== null) onEvent(event)
      heard()
    }

    const socket: Socket = io(base, { auth: { token: config.token }, transports: ['websocket'], reconnectionDelay: 1000, reconnectionDelayMax: 30_000 })
    socket.on('connect', () => {
      logEvent('live-connect', { url: base, messagesBefore: messages })
      pending = []
      void loadRows().then(
        (payload) => {
          if (disposed) return
          health = payload.health
          onEvent({ type: 'snapshot', payload })
          const queued = pending ?? []
          pending = null
          failures = 0
          for (const make of queued) {
            const event = make()
            if (event !== null) onEvent(event)
          }
          heard()
        },
        (error: unknown) => {
          pending = null
          if (disposed) return
          // A refused token cannot succeed on a retry; anything else (a hub restart, a 503) reconnects after a growing wait.
          if (error instanceof HubStatusError && (error.status === 401 || error.status === 403)) {
            report('refused', `snapshot ${error.status}`)
            return
          }
          report('reconnecting', `snapshot failed: ${error instanceof Error ? error.message : String(error)}`)
          const wait = Math.min(RECONNECT_FIRST_MS * 2 ** failures, RECONNECT_CAP_MS)
          failures += 1
          clearTimeout(retry)
          retry = setTimeout(() => {
            if (!disposed) socket.disconnect().connect()
          }, wait)
        },
      )
    })
    for (const name of ['created', 'patched'] as const) {
      socket.on(`api/rows ${name}`, (row: PageRow) => apply(() => upsert(row)))
      // The hub's health is the `health` record of `api/system`; the event carries its id with the record.
      socket.on(`api/system ${name}`, (event: { id?: string; health?: PageHealth }) => {
        const next = event.id === 'health' ? event.health : undefined
        if (next === undefined) return
        health = next
        apply(() => ({ type: 'diff', diff: { upsert: [], remove: [], health: next } }))
      })
    }
    socket.on('api/rows removed', (removed: { key: string }) => apply(() => (health === null ? null : { type: 'diff', diff: { upsert: [], remove: [removed.key], health } })))
    socket.on('connect_error', (error: Error & { data?: { code?: unknown } }) => {
      const code = error.data?.code
      logEvent('live-error', { message: error.message, code: typeof code === 'number' ? code : null })
      report(code === 401 || code === 403 ? 'refused' : 'reconnecting', `connect_error: ${error.message}`)
    })
    socket.io.on('reconnect_attempt', (attempt: number) => logEvent('live-reconnect', { attempt }))
    socket.on('disconnect', (reason: string) => {
      pending = null
      logEvent('live-close', { reason, messages })
      if (!disposed) report('reconnecting', `disconnect: ${reason}`)
    })
    return () => {
      disposed = true
      clearTimeout(retry)
      socket.disconnect()
    }
  }

  return {
    loadRows,
    connectRows,
    repoSettings: async () => (await (await get('/api/repo-settings')).json()) as HubRepoSetting[],
    activity: async () => (await get('/api/system/activity')).json() as Promise<unknown>,
    fetchRowLog: async (key) => {
      const res = await getRaw(`/api/rows/${encodeURIComponent(key)}/log?format=text`)
      if (!res.ok) throw new Error(String(res.status))
      return res.text()
    },
    fetchRowFiles: async (key) => {
      const res = await getRaw(`/api/rows/${encodeURIComponent(key)}/files`)
      if (!res.ok) throw new Error(String(res.status))
      const body: unknown = await res.json()
      const files = typeof body === 'object' && body !== null && 'files' in body ? body.files : undefined
      if (!Array.isArray(files) || !files.every((file): file is string => typeof file === 'string')) throw new Error('The hub answered no file list')
      return files
    },
    fetchAttemptRoom: async (key) => {
      const res = await getRaw(`/api/rows/${encodeURIComponent(key)}/attempt-room`)
      if (!res.ok) throw new Error(String(res.status))
      const body: unknown = await res.json()
      const left = typeof body === 'object' && body !== null && 'launchesLeft' in body ? body.launchesLeft : undefined
      if (left !== null && typeof left !== 'number') throw new Error('The hub answered no launch count')
      return left
    },
  }
}
