// docketship#2233: the page's row actions and seen record go to the hub, not the bridge. Row actions are `POST <hub>/api/rows/<id>:<verb>` (reqts/hub-row-actions.md);
// the seen record is `GET`/`PATCH <hub>/api/rows/seen/<login>`. The hub URL and bearer token are the ones the rows reads use (`readHubConfig`).
import { isLaunchOp } from '../core/action-spec.js'
import { browserNow } from '../adapters/browser.js'
import { errorMessage } from '../util/errors.js'
import { bearerHeaders, type HubConfig } from './hub-reads.js'
import { logEvent } from './picker-log.js'
import type { ActArgs, ActResponse, StaleRow, ThreadResult } from './page-state.js'
import type { PageRow } from '../core/page-rows-types.js'
import { failedText, fetchThroughRestart, HttpFailure, isProxyTimeout } from './retry-after.js'
import type { SeenKind, SeenSnapshot } from './seen-model.js'
import type { ActionOp } from '../core/model.js'

/** The text of a failure body: a hub failure answers `{ message }` (a Feathers error); the bridge's older `{ error }` and `{ reason }` are still read. */
export function failureText(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null
  for (const field of ['message', 'error', 'reason'] as const) {
    const value = (body as Record<string, unknown>)[field]
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

/** The thread a returned row's work runs on, read from the row's state (the shape of `currentThreadIdOf`, without the shell import the page bundle must not reach). */
function threadIdOfRow(row: unknown): string | null {
  const state = typeof row === 'object' && row !== null && 'state' in row ? (row as { state?: { kind?: string; work?: Record<string, unknown> } }).state : undefined
  if (state?.kind !== 'busy' || state.work === undefined || state.work.kind === 'failed') return null
  const owner = (state.work.thread ?? state.work.launch) as { threadId?: unknown } | undefined
  return typeof owner?.threadId === 'string' ? owner.threadId : null
}

/** The hub's 409 text for a press whose op the row no longer lists. */
const STALE_MARKER = 'is not available on this row'

/** The hub labels a row waiting in the start queue `Queued (N running)` (`decorateQueuedRows`). */
const QUEUED_LABEL = /^Queued \((\d+) running\)$/

/**
 * What a launch verb's answer means for the page's notice. The hub answers the row as it stands after the press. A row on a thread is "started" (`threadId`, with the row's
 * `threadUrl` when it carries one: docketship#5184, a Discuss on a busy row launches nothing and the page opens that address) and a row
 * the hub labels `Queued (N running)` is queued. Any other answer stays the row, so no notice claims a thread or a queue the hub did not report. The hub never says that a
 * thread already existed (a press on a row with one is a 409), so `existing` is never set.
 */
function resultOf(op: ActionOp, body: unknown): unknown {
  if (!isLaunchOp(op)) return body
  const threadId = threadIdOfRow(body)
  if (threadId !== null) {
    const threadUrl = (body as { threadUrl?: unknown }).threadUrl
    return typeof threadUrl === 'string' && threadUrl !== '' ? { threadId, threadUrl } : { threadId }
  }
  const label = typeof body === 'object' && body !== null && 'presentation' in body ? (body as { presentation?: { label?: unknown } }).presentation?.label : undefined
  const queued = typeof label === 'string' ? QUEUED_LABEL.exec(label) : null
  return queued === null ? body : { queued: true, running: Number(queued[1]) }
}

export interface HubWrites {
  /** docketship#2362: `POST /api/system:fix-error`, a Fix thread for the error toast the page showed. Throws the hub's message when refused. */
  fixError(error: { key: string; text: string; detail?: string; investigate?: boolean }): Promise<ThreadResult>
  /** docketship#2362: `POST /api/system:refresh`, the Refresh button. */
  refresh(): Promise<void>
  act(key: string, op: ActionOp, args?: ActArgs): Promise<ActResponse>
  loadSeen(): Promise<SeenSnapshot>
  saveSeen(kind: SeenKind, entries: Record<string, string | null>): Promise<void>
}

export function createHubWrites(config: HubConfig): HubWrites {
  const base = config.url.replace(/\/+$/, '')
  const headers: Record<string, string> = { 'content-type': 'application/json', ...bearerHeaders(config) }
  const failed = async (res: Response, request: string): Promise<HttpFailure> => new HttpFailure(res.status, failureText(await res.json().catch(() => null)) ?? failedText(request, res))
  const readSeen = async (): Promise<SeenSnapshot & { login: string }> => {
    const url = `${base}/api/rows/seen`
    const res = await fetchThroughRestart(url, { headers: bearerHeaders(config) })
    if (!res.ok) throw await failed(res, `GET ${url}`)
    return (await res.json()) as SeenSnapshot & { login: string }
  }
  // The hub names the viewer whose record it keeps (`local` when it has none). The page asks once per load; each `loadSeen` still reads the record.
  let login: Promise<string> | undefined
  const viewerLogin = (): Promise<string> => {
    login ??= readSeen().then((seen) => seen.login)
    login.catch(() => { login = undefined })
    return login
  }
  /** One POST whose answer must be 2xx: the body parsed, or the hub's message thrown. */
  const send = async (method: 'POST', url: string, body: unknown): Promise<unknown> => {
    const res = await fetchThroughRestart(url, { method, headers, body: JSON.stringify(body) })
    if (!res.ok) throw await failed(res, `${method} ${url}`)
    return res.json().catch(() => null)
  }
  /** `GET /api/rows/<id>`: the row as the hub reads it now; null for a 404; undefined when the read itself failed (the press's own failure then stands). */
  const readStale = async (key: string): Promise<StaleRow | undefined> => {
    const res = await fetchThroughRestart(`${base}/api/rows/${encodeURIComponent(key)}`, { headers: bearerHeaders(config) }).catch(() => null)
    if (res === null) return undefined
    if (res.status === 404) return { row: null }
    if (!res.ok) return undefined
    const row = (await res.json().catch(() => null)) as PageRow | null
    return row === null ? undefined : { row }
  }
  return {
    fixError: async (error) => (await send('POST', `${base}/api/system:fix-error`, error)) as ThreadResult,
    refresh: async () => void (await send('POST', `${base}/api/system:refresh`, {})),
    act: async (key, op, args = {}): Promise<ActResponse> => {
      const url = `${base}/api/rows/${encodeURIComponent(key)}:${op}`
      // #896: one id per press. `init` is built once, so each 503 retry re-sends this body and the hub answers a repeated id with the first answer.
      // Every press also sends the id as `X-Request-Id`, so the page's debug log and the hub's `page press` lines correlate.
      const requestId = crypto.randomUUID()
      // `ackEarly`: the hub answers a launch once its record is written, and the agent's result reaches the row through the launch record and the live feed.
      const body = isLaunchOp(op) ? { ...args, requestId, ackEarly: true } : args
      const init = { method: 'POST', headers: { ...headers, 'x-request-id': requestId }, body: JSON.stringify(body) }
      const started = browserNow()
      logEvent('press', { op, key, requestId })
      const done = (result: ActResponse): ActResponse => {
        const fields = { op, key, requestId, ok: result.ok, status: result.status, ms: browserNow() - started }
        logEvent('press-result', fields)
        if (!result.ok) logEvent('press-failed', { ...fields, message: result.message, unanswered: result.unanswered === true })
        return result
      }
      // A rejected fetch or a proxy timeout is an unknown outcome (the hub may have accepted the press), so it carries `unanswered`.
      const res = await fetchThroughRestart(url, init).catch((e: unknown) => e)
      if (!(res instanceof Response)) return done({ ok: false, status: 0, message: errorMessage(res), unanswered: true })
      const answer: unknown = await res.json().catch(() => null)
      // docketship#5139: a Merge press on a PR behind a strict base updates the branch and merges later.
      if (res.ok) return done({ ok: true, status: 200, result: res.headers.get('x-merge-updating') === 'true' ? { updating: true } : resultOf(op, answer) })
      const message = failureText(answer)
      // A refusal on a row that moved on (or is gone): read the row once, so the page can show what it reads now instead of an error.
      if ((res.status === 409 && message !== null && message.includes(STALE_MARKER)) || res.status === 404) {
        const stale = await readStale(key)
        return done({ ok: false, status: res.status, message: message ?? failedText(`POST ${url}`, res), ...(stale === undefined ? {} : { stale }) })
      }
      if (message === null && isProxyTimeout(res)) return done({ ok: false, status: res.status, message: failedText(`POST ${url}`, res), unanswered: true })
      return done({ ok: false, status: res.status, message: message ?? failedText(`POST ${url}`, res) })
    },
    loadSeen: async () => {
      const { login: name, ...record } = await readSeen()
      login = Promise.resolve(name)
      return record
    },
    saveSeen: async (kind, entries) => {
      const url = `${base}/api/rows/seen/${encodeURIComponent(await viewerLogin())}`
      const res = await fetchThroughRestart(url, { method: 'PATCH', headers, body: JSON.stringify({ kind, entries }) })
      if (!res.ok) throw await failed(res, `PATCH ${url}`)
    },
  }
}
