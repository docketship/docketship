import { useCallback, useRef, useState, type JSX } from 'react'
import { storyLabel, useHealEntries } from '../components/heal-indicator.js'
import { clock, st } from './frame.js'
import { useDismiss } from './use-dismiss.js'

// The current page's self-heal count (docketship#2610) in the /v2 Rows status line: the number of repairs the hub made in the last 24 h, opening a list of each repair with its cause and reversal.
// A failed first read says so and offers Retry; a later failure keeps the last count with its time. A page with no hub config shows nothing.

export function HealV2(): JSX.Element | null {
  const { entries, failed, asOf, reload } = useHealEntries()
  const [open, setOpen] = useState(false)
  // docketship#5467: the list closes on a click outside it and on Escape, as the frame's menus do.
  const root = useRef<HTMLSpanElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, root, close)
  if (entries === null) {
    if (!failed) return null
    return (
      <span data-testid="v2-heal" style={st('display: inline-flex; align-items: baseline; gap: 8px')}>
        <span className="v2-cap" style={st('color: var(--v2-red-text)')}>Self-heals: not read</span>
        <button type="button" className="v2-ghost" aria-label="Retry reading self-heals" onClick={reload}>Retry</button>
      </span>
    )
  }
  return (
    <span ref={root} style={st('position: relative; display: inline-flex')} data-testid="v2-heal">
      <button type="button" className="v2-cap" aria-expanded={open} aria-controls="v2-heal-list" title="Repairs the hub made on its own in the last 24 h" style={st(`letter-spacing: 0.04em; background: none; border: 0; padding: 0; font: inherit; font-size: 10px; text-transform: uppercase; color: ${entries.length > 0 ? 'var(--v2-amber-text)' : 'var(--v2-faint)'}`)} onClick={() => setOpen((o) => !o)}>
        {`Self-heals, last 24 h: ${entries.length}${failed && asOf !== null ? ` · as of ${clock(asOf)}` : ''}`}
      </button>
      {open ? (
        <ul id="v2-heal-list" className="v2-heal-list" aria-label="Self-heals, last 24 h">
          {entries.length === 0 ? <li className="v2-heal-empty">The hub repaired nothing in the last 24 h.</li> : null}
          {entries.map((entry) => (
            <li key={`${entry.invariant}|${entry.subject}|${entry.at}`} className="v2-heal-entry">
              <span className="v2-heal-head">
                <b>{entry.invariant}</b>
                <span>{entry.subject}</span>
                {entry.story === null ? null : <a href={entry.story} target="_blank" rel="noreferrer">{storyLabel(entry.story)}</a>}
              </span>
              <span>{entry.repair}</span>
              <span className="v2-heal-meta">{`key: ${entry.key ?? 'none'} · undo: ${entry.reversal === '' ? 'none recorded' : entry.reversal}`}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </span>
  )
}
