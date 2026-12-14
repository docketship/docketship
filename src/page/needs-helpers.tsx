import type { JSX } from 'react'
import type { AttentionRow } from '../core/attention.js'
import { decisionFor } from '../core/decision.js'
import type { NeedsBucket } from '../core/needs-matrix.js'
import { capital, CI_WORDS, firstSentence, OP_LABEL, shortRef, shortSha, headlineOf, HEADLINE_MAX, offeredVerbs, rowButtons, sentencesOf, stripLinks } from '../core/card-headline.js'
import type { ActionOp, Decision, Presentation } from '../core/model.js'
import type { BugApi } from './bug-api.js'
import type { PriorityApi } from './priority-types.js'
import { openThreadLink } from './open-thread.js'

// docketship#5082: the pure formatting helpers and API types `/needs` (`v2/needs-v2.tsx`) uses. They lived in the retired v1 `needs-page.tsx`.

export interface NeedsPageApis {
  loadAttention?: () => Promise<AttentionRow[]>
  /** docketship#4067: the rows the hub cleared without the owner (`loadCleared`); absent or failing: no strip. */
  loadCleared?: () => Promise<AttentionRow[]>
  priority: PriorityApi
  /** The row action: `reply` with text, or the row's own op. */
  act: (key: string, op: ActionOp, args?: { text?: string; input?: string; note?: string; cardText?: string; bucket?: string }) => Promise<unknown>
  /** docketship#3266: one row by key, for the wait after Discuss in T3 starts a thread. A row that left needs-you while its thread starts is still readable here. */
  loadRow?: (key: string) => Promise<Pick<AttentionRow, 'threadUrl' | 'about' | 'epic' | 'url' | 'title'> | null>
  /** docketship#3266: opens a thread link. Default: a web link opens in a new tab; a `t3code://` link hands off to the T3 app. */
  open?: (url: string) => void
  /** docketship#3266: how often, and for how long, the page reads the row for its `threadUrl` after Discuss in T3 starts a thread. Default 1 s for 60 s. */
  pollMs?: number
  timeoutMs?: number
  /** The window a Close or Close PR press waits for an Undo. Default `UNDO_MS`; a test passes a short one. */
  undoMs?: number
  /** The owner, 2026-11-25: the bugs past budget, one section per repo under the queue. Absent: no bug sections. */
  bugs?: BugApi
  /** The owner, 2026-11-17: how often the page re-reads the needs rows, so a row whose thread started working again leaves the queue. Default 15 s. */
  refreshMs?: number
}

export { openThreadLink }
export { capital, CI_WORDS, firstSentence, OP_LABEL, shortRef, shortSha, headlineOf, HEADLINE_MAX, offeredVerbs, rowButtons, sentencesOf, stripLinks }
export const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const BUCKETS: Array<{ bucket: NeedsBucket; name: string }> = [
  { bucket: 'now', name: 'Do now' },
  { bucket: 'quick', name: 'Quick' },
  { bucket: 'deep', name: 'Deep' },
  { bucket: 'hands-on', name: 'Hands-on' },
  { bucket: 'others', name: 'Not yours' },
]
/** The row's decision: the hub's, else built here from the row's state with the same pure code, for a hub that does not send one yet. */
export function decisionOf(row: AttentionRow): Decision | null {
  if (row.presentation.decision !== undefined) return row.presentation.decision
  if (row.state === undefined) return null
  try {
    return decisionFor(row.state, row.presentation as unknown as Presentation)
  } catch {
    return null
  }
}

/** Text with `code` spans: backticked runs render as <code>. */
export function Rich({ text }: { text: string }): JSX.Element {
  const parts = text.split(/(`[^`]+`)/g)
  return <>{parts.map((p, i) => (p.startsWith('`') && p.endsWith('`') && p.length > 2 ? <code key={i}>{p.slice(1, -1)}</code> : p))}</>
}
/** `story:acme/prediction#2179` as `#2179`. */
export const alsoLabel = (key: string): string => /#\d+$/.exec(key)?.[0] ?? key

export const fileParts = (path: string): { dir: string; name: string } => {
  const at = path.lastIndexOf('/')
  return { dir: at < 0 ? '' : path.slice(0, at + 1), name: path.slice(at + 1) }
}


/** A press on a row the hub no longer lists: a 404, or a stale refusal whose fresh read found no row (`hub-writes.ts`). */
export const rowGone = (result: unknown): boolean => {
  if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== false) return false
  if ('status' in result && result.status === 404) return true
  return 'stale' in result && typeof result.stale === 'object' && result.stale !== null && 'row' in result.stale && result.stale.row === null
}
export const GONE_TEXT = 'This is no longer listed (merged, closed or resolved elsewhere), so the card is gone'
export const repoShort = (repo: string): string => repo.split('/').pop() ?? repo
export const cleanAsk = (row: AttentionRow): string => {
  if (/^Says done$/i.test(row.presentation.label ?? '')) return 'The thread says this is done. Check it and settle?'
  const t = (row.presentation.label ?? row.title ?? '').replace(/^James:\s*/i, '').replace(/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/(\d+)[^\s)]*/g, '#$1').replace(/`/g, '').trim()
  return t.charAt(0).toUpperCase() + t.slice(1)
}
