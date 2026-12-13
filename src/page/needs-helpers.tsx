import type { JSX } from 'react'
import type { AttentionRow } from '../core/attention.js'
import { decisionFor } from '../core/decision.js'
import type { BriefQuestion } from '../core/brief-options.js'
import type { NeedsBucket } from '../core/needs-matrix.js'
import { bindOption, type OfferedVerb } from '../core/option-binding.js'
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
export const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const BUCKETS: Array<{ bucket: NeedsBucket; name: string }> = [
  { bucket: 'now', name: 'Do now' },
  { bucket: 'quick', name: 'Quick' },
  { bucket: 'deep', name: 'Deep' },
  { bucket: 'hands-on', name: 'Hands-on' },
  { bucket: 'others', name: 'Not yours' },
]
/** Ops the page shows as their own buttons; open, reply and the issue links have their own controls. */
export const OP_LABEL: Record<string, string> = { settle: 'Settle', close: 'Close', 'close-pr': 'Close PR', approve: 'Approve', verify: 'Verify', answer: 'Answer in T3', review: 'Start review', 'mark-reviewed': 'Mark reviewed', resume: 'Resume', 'start-new': 'Start new', promote: 'Promote', 'retire-lesson': 'Retire' }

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

export const CI_WORDS: Record<string, string> = { success: 'green', failure: 'red', pending: 'pending', none: 'not reported' }
export const shortSha = (sha: string | null): string => (sha === null ? 'the head' : sha.slice(0, 7))
export const shortRef = (ref: string): string => ref.slice(ref.lastIndexOf('#'))
/** Text with `code` spans: backticked runs render as <code>. */
export function Rich({ text }: { text: string }): JSX.Element {
  const parts = text.split(/(`[^`]+`)/g)
  return <>{parts.map((p, i) => (p.startsWith('`') && p.endsWith('`') && p.length > 2 ? <code key={i}>{p.slice(1, -1)}</code> : p))}</>
}
export const capital = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1)
/** Sentences of a brief part, so a long paragraph reads as a list. Splits after `. ` or `; ` before a capital, a backtick or a digit; keeps `e.g.` and decimals whole. */
export const sentencesOf = (text: string): string[] => text.split(/(?<=[^.]{3}[.;])\s+(?=[A-Z`(\d])/).map((t) => capital(t.trim().replace(/;$/, ''))).filter(Boolean)
export const HEADLINE_MAX = 140
export const firstSentence = (text: string): string => text.split(/(?<=[.?!])\s+(?=[A-Z`"(#])/)[0]?.trim() ?? ''
/** docketship#3792: the first sentence that ends in `?` when one follows a statement, else the first sentence. */
const askSentence = (text: string): string => {
  const sentences = text.split(/(?<=[.?!])\s+(?=[A-Z`"(#])/).map((t) => t.trim())
  return sentences.find((t) => t.endsWith('?')) ?? sentences[0] ?? ''
}
/** A closed-note lead such as `(Answered 2026-10-19, then superseded.)` is not part of the ask. */
const stripAnswered = (text: string): string => text.replace(/^\s*\(Answered[^)]*\)\s*/i, '')
export const stripLinks = (text: string): string => text.replace(/\s*\(https?:\/\/[^)]*\)/g, '').replace(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/(\d+)\S*/g, '#$1').replace(/https?:\/\/\S+/g, '').replace(/`/g, '')
/** `story:acme/prediction#2179` as `#2179`. */
export const alsoLabel = (key: string): string => /#\d+$/.exec(key)?.[0] ?? key

/**
 * The owner, 2026-11-12: the card's headline is one short sentence: the brief's first What sentence when it fits in 140 characters (it is written for the card and is newer),
 * else the parked question's first sentence when that fits, else the first of them cut at a word. Links and code ticks drop.
 */
export const headlineOf = (question: string, briefWhat?: string): string => {
  const candidates = [briefWhat === undefined ? undefined : capital(firstSentence(stripLinks(briefWhat))), capital(askSentence(stripLinks(stripAnswered(question))))].filter((t): t is string => t !== undefined && t.trim() !== '')
  const fits = candidates.find((c) => c.length <= HEADLINE_MAX)
  if (fits !== undefined) return fits
  const one = candidates[0] ?? ''
  const cut = one.slice(0, HEADLINE_MAX)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 60)).replace(/[,;:]$/, '')}…`
}
/** The verbs the card's choices press (docketship#3694): a choice bound to Mark reviewed is that decision's one control, so the row's own Mark reviewed button drops out. */
const pressedByChoices = (questions: readonly BriefQuestion[], options: Decision['options']): Set<string> => {
  const offered = offeredVerbs([], options)
  const ops = new Set<string>()
  for (const q of questions) for (const c of q.choices) { const bound = bindOption(c, offered); if (bound.kind === 'verb') ops.add(bound.op) }
  return ops
}
/** The row's own buttons. When the card's choices act (the row takes text), the hub's generic Answer and Reply would repeat them and drop out, and so does a verb a choice already presses. */
export function rowButtons(d: Decision, questions: BriefQuestion[], textOp: ActionOp | null): { hasChoices: boolean; rest: Decision['options'] } {
  const hasChoices = questions.length > 0 && textOp !== null
  const pressed = hasChoices ? pressedByChoices(questions, d.options) : new Set<string>()
  return { hasChoices, rest: d.options.filter((o) => (o.op !== 'reply' || o.text !== undefined) && !(hasChoices && (o.op === 'answer' || o.op === 'answer-with-text')) && !pressed.has(o.op)) }
}
export const fileParts = (path: string): { dir: string; name: string } => {
  const at = path.lastIndexOf('/')
  return { dir: at < 0 ? '' : path.slice(0, at + 1), name: path.slice(at + 1) }
}


/** The verbs a row offers now: its actions plus its decision's options, each with the reason its own check disables it. */
export const offeredVerbs = (rowOps: readonly string[], options: Decision['options']): OfferedVerb[] => {
  const withReason = (op: string): OfferedVerb => {
    const disabled = options.find((o) => o.op === op)?.disabled
    return disabled === undefined ? { op } : { op, disabled }
  }
  return [...new Set([...rowOps, ...options.map((o) => o.op)])].map(withReason)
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
