// docketship#4102 (reqts/parallel-attempts.md): the story row's compare view. One table row per attempt: model, diff size, check rollup and turns.
// Below 640px each attempt is a stacked card (`expand.css`). The view ranks nothing and recommends nothing.
// docketship#4698: a comparing group's attempts with an open PR carry `keepable`; each gets a Keep this one button that sends `keep-attempt { index }` once.
import { useRef, useState, type JSX } from 'react'
import { compareEntries, type CompareEntry } from '../../core/attempt-compare.js'
import type { AttemptRow, Checks } from '../../core/model.js'
import { Button } from './ui/button.js'

const CHECKS_TEXT: Record<Checks, string> = { success: 'green', failure: 'red', pending: 'pending', none: 'none' }

/** `+142 -38 · 6 files`; `no diff read` when the PR's file stats were not read. */
function diffText(diff: CompareEntry['diff']): string {
  if (diff === null) return 'no diff read'
  return `+${diff.additions} -${diff.deletions} · ${diff.files} ${diff.files === 1 ? 'file' : 'files'}`
}

const WORDS = ['no', 'one', 'two', 'three', 'four'] as const

/** The callout under the table: how many other attempt PRs Keep this one closes. Empty when the kept PR is the only one. */
function callout(others: number): string | null {
  if (others === 0) return null
  const count = others === 1 ? 'the other PR' : `the other ${WORDS[others] ?? String(others)} PRs`
  return `Keep this one closes ${count} and settles their threads. Branches stay.`
}

/** What the Keep this one buttons share: the press, and whether one is pending (every button waits while it is). */
interface Keep {
  press: (index: number) => void;
  pending: boolean;
  /** Extra class of the Keep this one button; the /v2 page passes its pill. */
  buttonClass?: string;
}

function Entry({ entry, keep }: { entry: CompareEntry; keep: Keep | null }): JSX.Element {
  const common = (
    <>
      <td data-label="Attempt" className="attempt-compare-index">a{entry.index}</td>
      <td data-label="Model">{entry.model}</td>
    </>
  )
  if (entry.failure !== null) {
    return (
      <tr className="attempt-compare-row attempt-compare-failed" data-attempt={entry.index}>
        {common}
        <td data-label="Failed" colSpan={3} className="attempt-compare-failure">{entry.failure}</td>
      </tr>
    )
  }
  return (
    <tr className="attempt-compare-row" data-attempt={entry.index}>
      {common}
      <td data-label="Diff">{diffText(entry.diff)}</td>
      <td data-label="Checks" className={`attempt-compare-checks attempt-compare-checks-${entry.checks ?? 'none'}`}>{CHECKS_TEXT[entry.checks ?? 'none']}</td>
      <td data-label="Turns">{entry.turns}</td>
      {keep === null ? null : (
        <td data-label="Keep" className="attempt-compare-keep">
          {entry.keepable ? (
            <Button variant="default" size="compact" className={keep.buttonClass} data-op="keep-attempt" disabled={keep.pending} onClick={(e) => { e.stopPropagation(); keep.press(entry.index) }}>
              Keep this one
            </Button>
          ) : null}
        </td>
      )}
    </tr>
  )
}

/** `onKeep` sends `keep-attempt` for an attempt index and resolves when the press has finished; a table with no `onKeep` shows no button. `disabled` holds every button while another press on the row is in flight. */
interface AttemptCompareProps {
  attempts: readonly AttemptRow[];
  onKeep?: (index: number) => Promise<unknown>;
  disabled?: boolean;
  keepClass?: string;
}

/** The compare table for a story row's attempts, a failed attempt last. */
export function AttemptCompare({ attempts, onKeep, disabled = false, keepClass }: AttemptCompareProps): JSX.Element {
  const [pending, setPending] = useState(false)
  const pressing = useRef(false)
  const entries = compareEntries(attempts)
  const keepable = onKeep === undefined ? 0 : entries.filter((e) => e.keepable).length
  const keep: Keep | null = onKeep === undefined || keepable === 0 ? null : {
    pending: pending || disabled,
    ...(keepClass === undefined ? {} : { buttonClass: keepClass }),
    // A second press while the first is pending sends nothing; the ref closes the gap before React re-renders the buttons disabled.
    press: (index) => {
      if (pressing.current) return
      pressing.current = true
      setPending(true)
      const release = (): void => {
        pressing.current = false
        setPending(false)
      }
      // `onAct` reports its own failures on the page; a rejection here only releases the buttons.
      void Promise.resolve(onKeep(index)).then(release, release)
    },
  }
  const note = keep === null ? null : callout(keepable - 1)
  return (
    <section className="attempt-compare" aria-label={`Compare ${attempts.length} attempts`}>
      <table className="attempt-compare-table">
        <thead>
          <tr>
            <th scope="col">Attempt</th>
            <th scope="col">Model</th>
            <th scope="col">Diff</th>
            <th scope="col">Checks</th>
            <th scope="col">Turns</th>
            {keep === null ? null : <th scope="col"><span className="sr-only">Keep</span></th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <Entry key={entry.index} entry={entry} keep={keep} />
          ))}
        </tbody>
      </table>
      {note === null ? null : <p className="attempt-compare-callout">{note}</p>}
    </section>
  )
}

