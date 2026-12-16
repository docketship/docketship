import { fixNoteText } from '../../packages/contracts/src/fix-note-text.ts'
import type { Need, Presentation, Section } from '../core/model.js'
import type { PageRow } from '../core/page-rows-types.js'

/**
 * Per-row formatting helpers (PICKER-10, split out of `grid.ts`). No zod or node imports here (see
 * `../options/order.ts`'s note): `src/page/main.ts` bundles this module for the browser.
 *
 * Story #315: a row's word, tooltip and notes come from the server's `presentation` and the display fields on `PageRow`; nothing
 * here decides what a row offers or what state it is in. Type-only imports from the core and the shell, so this module loads no zod.
 */
export type GridStatus = 'running' | 'ready' | 'blocked' | 'needs-input' | 'deferred' | 'done' | 'snoozed' | 'stale' | 'proposed' | 'verify'



/** True for an http(s) link a plain anchor can open; a `t3code://` deep link is opened by the bridge instead. */
export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** PICKER-55: `until Mon Oct 12` in the browser's local zone, no comma; `until changed` when the snooze has no date. */
function snoozedNote(until: string | null): string {
  if (until === null) return 'until changed'
  const parts = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).formatToParts(new Date(until))
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `until ${part('weekday')} ${part('month')} ${part('day')}`
}

// --- PageRow display (story #315) ---
// A row's word, tooltip and notes come from the server's `presentation` and the display fields on `PageRow`; nothing below decides
// what a row offers or what state it is in.

/** The colour class a row's dot and state word take: a layout choice per section, not a state. */
export function rowTone(row: Pick<PageRow, 'presentation'>): GridStatus {
  const { section, need } = row.presentation
  switch (section) {
    case 'needs-you':
      return need === 'verify' ? 'verify' : need === 'fix' ? 'blocked' : 'needs-input'
    case 'running':
      return 'running'
    case 'ready':
    case 'epics':
      return 'ready'
    case 'draft':
      return 'needs-input'
    case 'waiting':
    case 'held':
    case 'tidy':
      return 'blocked'
    case 'proposed':
      return 'proposed'
    case 'snoozed':
      return 'snoozed'
    case 'done':
      return 'done'
  }
}


const NEED_WORD: Record<Need, string> = { answer: 'Input', stopped: 'Stopped', review: 'Review', approve: 'Approve', verify: 'Verify', accept: 'Accept', fix: 'Fix', merge: 'Merge', close: 'Close', promote: 'Promote' }
const SECTION_WORD: Partial<Record<Section, string>> = { ready: 'Ready', draft: 'Draft', held: 'Held', tidy: 'Tidy', proposed: 'Proposed', epics: 'Epic', snoozed: 'Snoozed' }
const MULTI_WORD_HEADS = ['In review', 'Says done', 'Start failed']

/**
 * The state cell's word: the row's need inside Needs you (Input, Review, Fix), the section's own name for Ready, Draft, Held,
 * Proposed, Epic and Snoozed, and the label's leading word for Running, Waiting and Done rows (Working, Blocked, In review).
 * The rest of the label goes to the notes cell (`stateDetail`) and the cell's tooltip.
 */
export function stateWord(p: Pick<Presentation, 'section' | 'need' | 'label'>): string {
  if (p.need !== undefined) return NEED_WORD[p.need]
  const fixed = SECTION_WORD[p.section]
  if (fixed !== undefined) return fixed
  const head = p.label.split(':')[0]?.trim() ?? p.label
  const multi = MULTI_WORD_HEADS.find((h) => head.startsWith(h))
  return multi ?? head.split(/\s+/)[0] ?? head
}

/** What the label says beyond the state word: `on #12` for `Blocked on #12`, the question for an Input row; empty when the label is the word. */
export function stateDetail(p: Pick<Presentation, 'section' | 'need' | 'label'>): string {
  const word = stateWord(p)
  const rest = p.label.startsWith(word) ? p.label.slice(word.length).replace(/^[:\s?]+/, '') : p.label
  return rest === word ? '' : rest
}


/** `owner/repo#12` as the page shows it: `#12` within the row's own repo, the whole ref for another repo. */
export function refLabel(ref: string, repo: string): string {
  const at = ref.lastIndexOf('#')
  return at !== -1 && ref.slice(0, at).toLowerCase() === repo.toLowerCase() ? ref.slice(at) : ref
}

/** `owner/repo#N` to its GitHub issue url (the route behind Open blocker builds the same one). */
export function issueUrlOf(ref: string): string {
  const at = ref.lastIndexOf('#')
  return `https://github.com/${ref.slice(0, at)}/issues/${ref.slice(at + 1)}`
}



/** The epic chip's tooltip: the epic's full title (the row's own title on an epic row), else the code. */
export function epicChipTitle(row: Pick<PageRow, 'kind' | 'title' | 'epic' | 'epicCode'>): string {
  return (row.kind === 'epic' ? row.title : row.epic?.title) ?? row.epicCode ?? ''
}


/**
 * The pull request a row can open: its first in-review PR, the first closing PR of a held-external story, the PR a waiting-on-checks ending names (its
 * url built from the row repo when the ending names only #N, docketship#2469), or the row itself when it is a PR.
 */
export function prLinkOf(row: Pick<PageRow, 'kind' | 'url' | 'number' | 'state' | 'repo'>): { number: number; url: string } | null {
  const { facts } = row.state
  if (facts.kind === 'in-review') {
    const pr = facts.prs[0]
    return pr === undefined ? null : { number: pr.number, url: pr.url }
  }
  if (facts.kind === 'held' && facts.why.code === 'external') {
    const pr = facts.why.prs?.[0]
    return pr === undefined ? null : { number: pr.number, url: pr.url }
  }
  const { state } = row
  if (state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' && state.work.ending.wait.kind === 'checks' && state.work.ending.pr !== null) {
    const { number, url, repo } = state.work.ending.pr
    return { number, url: isWebUrl(url) ? url : `https://github.com/${repo || row.repo}/pull/${number}` }
  }
  return row.kind === 'pr' && row.url !== '' ? { number: row.number, url: row.url } : null
}

/** The one-line note after the state word: the snooze date, the thread's activity, or the label's detail, why a red PR got no Fix (docketship#1608) and the open `blocked_by` links. */
export function noteOf(row: Pick<PageRow, 'repo' | 'presentation' | 'annotations' | 'threadNote' | 'blockedBy'> & Partial<Pick<PageRow, 'closes' | 'waitingOn' | 'fixNote' | 'staleNote'>>): string {
  const { snoozed } = row.annotations
  if (snoozed !== null && row.presentation.section === 'snoozed') return snoozedNote(snoozed.until)
  if (row.threadNote !== null) return row.threadNote
  const detail = row.waitingOn == null ? stateDetail(row.presentation) : `waiting on ${row.waitingOn}`
  const open = row.blockedBy.filter((a) => a.state !== 'closed').map((a) => refLabel(a.ref, row.repo))
  const blocked = open.length === 0 || open.every((ref) => detail.includes(ref)) ? '' : `blocked by ${open.join(', ')}`
  const closes = row.closes == null || row.closes.length === 0 ? '' : `closes ${row.closes.map((ref) => refLabel(ref, row.repo)).join(', ')}`
  return [detail, fixNoteText(row.fixNote ?? ''), row.staleNote ?? '', blocked, closes].filter((part) => part !== '').join(' · ')
}

/** A running row's link to the session it runs in, when the note does not already say what the thread is doing: `cloud ↗` for a web session, `thread ↗` (no link) for a T3 thread. */
export function threadMarkOf(row: Pick<PageRow, 'presentation' | 'threadUrl' | 'threadNote'>): { text: string; href?: string } | null {
  if (row.presentation.section !== 'running' || row.threadNote !== null || row.threadUrl === null) return null
  // The text-only mark stands in for a button; once the action cell has Open, the mark is a duplicate (reqts/row-actions-ux.md §3.1).
  if (!isWebUrl(row.threadUrl) && row.presentation.actions.some((a) => a.op === 'open')) return null
  return isWebUrl(row.threadUrl) ? { text: 'cloud ↗', href: row.threadUrl } : { text: 'thread ↗' }
}
