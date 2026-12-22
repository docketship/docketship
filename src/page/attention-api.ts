import { browserFetch } from '../adapters/browser.js'
import type { AttentionRow } from '../core/attention.js'
import type { WhyRow } from '../core/why-live-items.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'

/** `GET /api/rows?section=needs-you&$limit=500` from the hub the page shell names, or from the page's own origin. Throws when the hub does not answer ok. */
export async function loadAttention(): Promise<AttentionRow[]> {
  const path = '/api/rows?section=needs-you&$limit=500'
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch(path) : await browserFetch(`${hub.url}${path}`, { headers: bearerHeaders(hub) })
  if (!res.ok) throw new Error(`GET /api/rows answered ${res.status}`)
  const body = (await res.json()) as { data: AttentionRow[] }
  return body.data
}

/** docketship#4067: the rows the hub moved out of needs-you because their cause cleared (`presentation.cleared`), for the page's "Cleared since your last visit" strip. */
export async function loadCleared(): Promise<AttentionRow[]> {
  const path = '/api/rows?section=done&$limit=500'
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch(path) : await browserFetch(`${hub.url}${path}`, { headers: bearerHeaders(hub) })
  if (!res.ok) throw new Error(`GET /api/rows answered ${res.status}`)
  const body = (await res.json()) as { data: AttentionRow[] }
  return body.data.filter((r) => r.presentation.cleared !== undefined)
}

/** `GET /api/rows/{key}`: one row, wherever its section is now. `null` when the hub has no such row. Throws when the hub answers anything else but ok. */
export async function loadRow(key: string): Promise<Pick<AttentionRow, 'threadUrl' | 'about' | 'epic' | 'url' | 'title'> | null> {
  const path = `/api/rows/${encodeURIComponent(key)}`
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch(path) : await browserFetch(`${hub.url}${path}`, { headers: bearerHeaders(hub) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`)
  return (await res.json()) as Pick<AttentionRow, 'threadUrl' | 'about' | 'epic' | 'url' | 'title'>
}

/** One row as the "Why isn't it live?" card reads it: its key, state and the actions its buttons offer. */
export interface WhyHubRow extends WhyRow {
  /** docketship#5038: the URL of the row's live thread; null (or absent) for a row with none. */
  threadUrl?: string | null
  /** The PR head the row was read at; a merge press is bound to it. */
  headSha?: string | null
  /** `decision`: what the row asks of the owner (the owner, 2026-11-24: the Why-isn't-it-live reply box shows it). */
  presentation: { actions: Array<{ op: string; disabled?: string; confirm?: string }>; decision?: { question: string; why: string; recommendation?: string } }
}

/** `GET /api/rows` for every open row (not `done`), up to the hub's limit. Throws when the hub does not answer ok. */
export async function loadOpenRows(): Promise<WhyHubRow[]> {
  const path = '/api/rows?section[$ne]=done&$limit=5000'
  const hub = readHubConfig(document)
  const res = hub === null ? await browserFetch(path) : await browserFetch(`${hub.url}${path}`, { headers: bearerHeaders(hub) })
  if (!res.ok) throw new Error(`GET /api/rows answered ${res.status}`)
  const body = (await res.json()) as { data: WhyHubRow[] }
  return body.data
}

/** `GET /api/build`: the build id the live page shell carries, or null when the read fails. */
export async function loadLiveBuild(): Promise<string | null> {
  try {
    const res = await browserFetch('/api/build')
    if (!res.ok) return null
    const body: unknown = await res.json()
    return typeof body === 'object' && body !== null && 'build' in body && typeof body.build === 'string' ? body.build : null
  } catch {
    return null
  }
}
