// docketship#5163: the hub row verbs a Stalled epic row's Discuss and Second look send, the row's live thread, and the sent marks a reload keeps.
// docketship#5155 owns how a press reports (`reqts/stalled-button-feedback.md`).
import { useCallback, useEffect, useState } from 'react'
import { whyLiveExtras, type WhyLine } from '../../core/why-live.js'
import type { WhyHubRow } from '../attention-api.js'
import type { StalledRow } from './model.js'

/** What a Stalled button does through the hub. `act` is the rows verb on a row (the owner check is the hub's role gate); `rerunRelease` is `POST /api/env:rerun-release`. Each answers `{ ok: false, message }` or throws when the hub refuses. */
export interface Kickstart {
  act(key: string, op: 'rerun-checks' | 'fix' | 'start' | 'discuss' | 'reply', args?: { text: string }): Promise<unknown>
  rerunRelease(repo: string, check: 'ci' | 'smoke'): Promise<unknown>
}

type RowVerbLabel = 'Discuss' | 'Second look'

/** A Discuss or Second look that goes through the hub: grey with `reason`, or `send`. `thread` is the live thread of the row it presses, as the page read it. */
export type RowVerb = { reason: string } | { reason: null; send: () => Promise<unknown>; thread: string | null }

export interface StalledVerbs {
  /** Null when the button starts a thread: no hub presses, no rows read, or a release row with no epic line. */
  verb(row: StalledRow, label: RowVerbLabel): RowVerb | null
  /** True while the hub took this button's press and the epic's line still reads as it did then. */
  sent(row: StalledRow, label: string): boolean
  /** Keeps the button marked sent across a reload. A release row has no line, so it keeps no mark: a rerun that fails again reads the same. */
  keep(row: StalledRow, label: string): void
}

const SENT_KEY = 'docketship:stalled-sent'
const SENT_CAP = 200

/** The presses the hub took, as `<line ref>|<button label>` to the sentence the line read then. The hub's row log records an op and its time but not that sentence. */
function readSent(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SENT_KEY) ?? '{}')
    if (typeof parsed !== 'object' || parsed === null) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return {}
  }
}

function writeSent(sent: Record<string, string>): void {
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

/** `hubRows` is the open rows the page read. `lines` is every line the page holds, moving ones too: a line whose sentence moved on drops its marks, so a check that fails again can be pressed. */
export function useStalledVerbs(kickstart: Kickstart | undefined, hubRows: readonly WhyHubRow[] | undefined, lines: readonly WhyLine[]): StalledVerbs {
  const [sent, setSent] = useState<Record<string, string>>(readSent)

  useEffect(() => {
    setSent((held) => {
      const kept = Object.entries(held).filter(([key, sentence]) => !lines.some((l) => l.ref === key.split('|')[0] && l.sentence !== sentence))
      if (kept.length === Object.keys(held).length) return held
      const next = Object.fromEntries(kept)
      writeSent(next)
      return next
    })
  }, [lines])

  const verb = (row: StalledRow, label: RowVerbLabel): RowVerb | null => {
    if (kickstart === undefined || hubRows === undefined || row.line === undefined) return null
    const found = whyLiveExtras(row.line, hubRows.map((r) => ({ key: r.key, actions: r.presentation.actions }))).find((e) => e.label === label)
    if (found === undefined) return null
    if ('reason' in found) return { reason: found.reason }
    const thread = hubRows.find((r) => r.key.toLowerCase() === found.key.toLowerCase())?.threadUrl ?? null
    return { reason: null, thread, send: () => kickstart.act(found.key, found.op as 'discuss' | 'reply', { text: found.text }) }
  }

  const keep = useCallback((row: StalledRow, label: string): void => {
    const line = row.line
    if (line === undefined) return
    const id = markKey(line.ref, label)
    setSent((held) => {
      const next = { ...Object.fromEntries(Object.entries(held).filter(([key]) => key !== id)), [id]: line.sentence }
      writeSent(next)
      return next
    })
  }, [])

  return { verb, keep, sent: (row, label) => row.line !== undefined && sent[markKey(row.line.ref, label)] === row.line.sentence }
}
