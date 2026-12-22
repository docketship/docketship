// docketship#5163: the hub verb a Stalled epic row's Discuss sends, the row's live thread, and the sent marks a reload keeps.
// docketship#5155 owns how a press reports (`reqts/stalled-button-feedback.md`).
import { useCallback, useEffect, useState } from 'react'
import { whyLiveExtras, type WhyLine } from '../../core/why-live.js'
import type { KickstartOp } from '../../core/kickstart.js'
import { browserNow } from '../../adapters/browser.js'
import type { WhyHubRow } from '../attention-api.js'
import type { StalledRow } from './model.js'

/** What a Stalled button does through the hub. `act` is the rows verb on a row (the owner check is the hub's role gate); `rerunRelease` is `POST /api/env:rerun-release`. Each answers `{ ok: false, message }` or throws when the hub refuses. */
export interface Kickstart {
  act(key: string, op: KickstartOp | 'discuss', args?: { text?: string; headSha?: string }): Promise<unknown>
  rerunRelease(repo: string, check: 'ci' | 'smoke'): Promise<unknown>
}

/** A Discuss that goes through the hub. `thread` is the live thread of the row it presses, as the page read it. */
export interface RowVerb { send: () => Promise<unknown>; thread: string | null }

export interface StalledVerbs {
  /** The hub's Discuss for the row. Null when no hub row takes one: no hub presses, no rows read, a release row with no epic line, or a row that lists no `discuss`. */
  discuss(row: StalledRow): RowVerb | null
  /** True while the hub took this button's press, the epic's line still reads as it did then, and the mark is younger than `SENT_MARK_MS`. */
  sent(row: StalledRow, label: string): boolean
  /** Keeps the button marked sent across a reload. A release row has no line, so its mark holds while its blocker reads the same; the caller keeps none for a rerun, which can fail again word for word. */
  keep(row: StalledRow, label: string): void
}

const SENT_KEY = 'docketship:stalled-sent'
const SENT_CAP = 200
/** How long a mark holds. The same check can fail again word for word, so a mark with no end would lock the button for good. */
const SENT_MARK_MS = 15 * 60_000

interface SentMark { sentence: string; at: number }
const isMark = (value: unknown): value is SentMark => typeof value === 'object' && value !== null && 'sentence' in value && typeof value.sentence === 'string' && 'at' in value && typeof value.at === 'number'
const fresh = (mark: SentMark): boolean => browserNow() - mark.at < SENT_MARK_MS

/** The presses the hub took, as `<line ref>|<button label>` to the sentence the line read then and the time of the press. The hub's row log records an op and its time but not that sentence. */
function readSent(): Record<string, SentMark> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SENT_KEY) ?? '{}')
    if (typeof parsed !== 'object' || parsed === null) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, SentMark] => isMark(entry[1]) && fresh(entry[1])))
  } catch {
    return {}
  }
}

function writeSent(sent: Record<string, SentMark>): void {
  try {
    localStorage.setItem(SENT_KEY, JSON.stringify(Object.fromEntries(Object.entries(sent).slice(-SENT_CAP))))
  } catch {
    // Storage blocked: the mark lasts until the page reloads.
  }
}

/** The live thread of a stalled line: the first of its target rows that carries one. */
export function threadOf(line: WhyLine | undefined, rows: readonly WhyHubRow[]): string | null {
  for (const target of line?.targets ?? []) {
    const url = rows.find((r) => r.key.toLowerCase() === target.toLowerCase())?.threadUrl
    if (url !== undefined && url !== null && url !== '') return url
  }
  return null
}

const markKey = (ref: string, label: string): string => `${ref}|${label}`

/** What a row's mark is filed under and the words it holds for: an epic row's line, or a release row's key and blocker. */
const markOf = (row: StalledRow): { ref: string; sentence: string } => row.line ?? { ref: row.key, sentence: row.detail }

/** `hubRows` is the open rows the page read. `lines` is every line the page holds, moving ones too: a line whose sentence moved on drops its marks, so a check that fails again can be pressed. */
export function useStalledVerbs(kickstart: Kickstart | undefined, hubRows: readonly WhyHubRow[] | undefined, lines: readonly WhyLine[]): StalledVerbs {
  const [sent, setSent] = useState<Record<string, SentMark>>(readSent)

  useEffect(() => {
    setSent((held) => {
      const kept = Object.entries(held).filter(([key, mark]) => fresh(mark) && !lines.some((l) => l.ref === key.split('|')[0] && l.sentence !== mark.sentence))
      if (kept.length === Object.keys(held).length) return held
      const next = Object.fromEntries(kept)
      writeSent(next)
      return next
    })
  }, [lines])

  const discuss = (row: StalledRow): RowVerb | null => {
    if (kickstart === undefined || hubRows === undefined || row.line === undefined) return null
    const found = whyLiveExtras(row.line, hubRows.map((r) => ({ key: r.key, actions: r.presentation.actions }))).find((e) => e.label === 'Discuss')
    if (found === undefined || 'reason' in found) return null
    const thread = hubRows.find((r) => r.key.toLowerCase() === found.key.toLowerCase())?.threadUrl ?? null
    return { thread, send: () => kickstart.act(found.key, 'discuss', { text: found.text }) }
  }

  const keep = useCallback((row: StalledRow, label: string): void => {
    const { ref, sentence } = markOf(row)
    const id = markKey(ref, label)
    setSent((held) => {
      const next = { ...Object.fromEntries(Object.entries(held).filter(([key]) => key !== id)), [id]: { sentence, at: browserNow() } }
      writeSent(next)
      return next
    })
  }, [])

  const marked = (row: StalledRow, label: string): boolean => {
    const { ref, sentence } = markOf(row)
    const mark = sent[markKey(ref, label)]
    return mark !== undefined && mark.sentence === sentence && fresh(mark)
  }
  return { discuss, keep, sent: marked }
}
