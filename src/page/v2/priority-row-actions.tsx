import { Fragment, useCallback, useRef, useState, type JSX } from 'react'
import type { ActionOp } from '../../core/model.js'
import type { PageRow } from '../../core/page-rows-types.js'
import { actionOutcome } from '../action-outcome.js'
import { ACTION_UI } from '../action-ui.js'
import { errorText } from '../error-text.js'
import type { ActArgs, ActResponse } from '../page-state.js'
import { snoozeUntil, type SnoozeChoice } from '../snooze-until.js'
import { st } from './frame.js'
import { useDismiss } from './use-dismiss.js'

// The ⋯ of a story row on /v2/priority (the owner, 2026-12-03). The approved mockup draws no menu, so the page marked a story NEEDS YOU
// with no way to answer it. The menu lists every action the hub presents for that row (`row.presentation.actions`, the same list the
// Rows page's ⋯ shows) and posts the pressed one through the same row verb the Rows page sends.

const DOTS = <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" /></svg>

/** The ops whose whole input is `text`: the menu collects it in a box here. */
const TEXT_ONLY: ReadonlySet<ActionOp> = new Set<ActionOp>(['reply', 'answer-with-text'])
/** The ops that need more than one field (a thread id, a review item, a file and a line): the Rows page's panel holds their boxes, so this menu leaves them out and the menu's foot links there. */
const PANEL_ONLY: ReadonlySet<ActionOp> = new Set<ActionOp>(['bind', 'accept-item', 'file-follow-up', 'comment-line'])
const SNOOZE_CHOICES: readonly (readonly [SnoozeChoice, string])[] = [[1, 'Tomorrow'], [2, 'Next Monday'], [3, 'In 2 weeks'], [5, 'Until it changes']]

const ITEM = 'v2-pri-menu-item'
const MENU = 'position: absolute; z-index: 6; right: 0; top: 22px; width: 240px; display: flex; flex-direction: column; padding: 8px 14px; background: var(--v2-ground); border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 12px; font-size: 12px; line-height: 18px; font-weight: 400; letter-spacing: 0; text-align: left; white-space: normal; color: var(--v2-text)'

export interface StoryActionsProps {
  row: PageRow
  /** A press is open for this row, so every item waits. */
  inFlight: boolean
  /** The page clock (ISO), for the Snooze choices. */
  now: string
  onAct: (row: PageRow, op: ActionOp, args?: ActArgs) => Promise<ActResponse>
}

/**
 * A story row's ⋯: the row's actions in the hub's order, each as the Rows page's menu shows it. A press that asks first swaps its item
 * for Yes and Cancel; a refused press keeps the menu open with the hub's message; a landed one closes it, and the page re-reads the rows.
 */
export function StoryActions({ row, inFlight, now, onAct }: StoryActionsProps): JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState<ActionOp | null>(null)
  const [confirming, setConfirming] = useState<ActionOp | null>(null)
  const [snoozing, setSnoozing] = useState(false)
  const [text, setText] = useState<{ op: ActionOp; value: string } | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const root = useRef<HTMLSpanElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  /** Closes the menu and drops everything it held, so a reopening never starts on a stale box or a stale refusal. */
  const close = useCallback((): void => {
    setOpen(false)
    setConfirming(null)
    setSnoozing(false)
    setText(null)
    setFailure(null)
  }, [])

  // A click anywhere else closes the menu, which includes the ⋯ of another story: only one menu is open at a time. A click inside it does not:
  // the answer box needs a click to take focus, and the press it sends must not shut the menu out from under it. Escape closes it from anywhere,
  // and hands focus back to the ⋯.
  useDismiss(open, root, (reason) => {
    close()
    if (reason === 'escape') trigger.current?.focus()
  })

  const items = row.presentation.actions.filter((action) => !PANEL_ONLY.has(action.op))
  if (items.length === 0) return null
  const busy = inFlight || pending !== null

  const send = async (op: ActionOp, args?: ActArgs): Promise<void> => {
    setFailure(null)
    setPending(op)
    try {
      const answer = await onAct(row, op, args)
      if (!answer.ok) {
        setFailure(answer.message)
        return
      }
      close()
    } catch (error) {
      setFailure(errorText(error))
    } finally {
      setPending(null)
    }
  }

  return (
    <span ref={root} style={st('position: relative; line-height: 0')}>
      <button ref={trigger} type="button" className="v2-pri-more" aria-label={`Actions for #${row.number}`} aria-haspopup="menu" aria-expanded={open} title="More actions" onClick={() => (open ? close() : setOpen(true))} style={st('color: var(--v2-muted); line-height: 0; padding: 0 2px; border: 0; background: none; cursor: pointer')}>
        {DOTS}
      </button>
      {open ? (
        <div role="menu" aria-label={`Actions for #${row.number}`} style={st(MENU)}>
          {failure === null ? null : <p role="alert" style={st('margin: 0 0 6px; color: var(--v2-red-text)')}>{failure}</p>}
          {items.map((action) => {
            const { op } = action
            const label = ACTION_UI[op].label
            const outcome = actionOutcome(action, { row, inFlight: busy, confirming: confirming === op })
            if (outcome.kind === 'disabled') {
              return <button key={op} type="button" role="menuitem" className={ITEM} disabled title={outcome.reason}>{label}</button>
            }
            if (TEXT_ONLY.has(op) && text?.op !== op) {
              return <button key={op} type="button" role="menuitem" className={ITEM} disabled={busy} title={ACTION_UI[op].tip} onClick={() => setText({ op, value: '' })}>{label}</button>
            }
            if (TEXT_ONLY.has(op)) {
              const answer = text ?? { op, value: '' }
              return (
                <span key={op} style={st('display: flex; flex-direction: column; gap: 6px; padding: 5px 0; border-top: 1px solid var(--v2-hairline)')}>
                  <textarea aria-label={label} rows={3} value={answer.value} disabled={busy} onChange={(e) => setText({ op, value: e.target.value })} style={st('box-sizing: border-box; width: 100%; font: inherit; font-size: 12px; line-height: 16px; color: var(--v2-text); background: transparent; border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 6px; padding: 4px 6px; resize: vertical')} />
                  <span style={st('display: flex; gap: 6px; justify-content: flex-end')}>
                    <button type="button" className={ITEM} style={st('width: auto; border: 0; padding: 0')} onClick={() => setText(null)}>Cancel</button>
                    <button type="button" className="v2-pill" disabled={busy || answer.value.trim() === ''} onClick={() => void send(op, { text: answer.value.trim() })}>{pending === op ? 'Sending…' : 'Send'}</button>
                  </span>
                </span>
              )
            }
            if (op === 'snooze' && snoozing) {
              return (
                <Fragment key={op}>
                  {SNOOZE_CHOICES.map(([choice, word]) => <button key={choice} type="button" role="menuitem" className={ITEM} disabled={busy} onClick={() => void send(op, { until: snoozeUntil(choice, new Date(now)) })}>{word}</button>)}
                </Fragment>
              )
            }
            switch (outcome.kind) {
              case 'busy':
                return <button key={op} type="button" role="menuitem" className={ITEM} disabled title="Working…">{pending === op ? `${ACTION_UI[op].wait}…` : label}</button>
              case 'link':
                return <a key={op} role="menuitem" className={ITEM} href={outcome.href} target="_blank" rel="noreferrer" title={ACTION_UI[op].tip}>{label}</a>
              case 'confirm':
                return (
                  <Fragment key={op}>
                    {outcome.prompt === undefined ? null : <p className="v2-pri-confirm" style={st('margin: 0; padding: 5px 0; border-top: 1px solid var(--v2-hairline); white-space: normal')}>{outcome.prompt}</p>}
                    <button type="button" role="menuitem" className={ITEM} title={outcome.prompt ?? ACTION_UI[op].tip} onClick={() => void send(op)}>{`Yes, ${label.toLowerCase()}`}</button>
                    <button type="button" role="menuitem" className={ITEM} onClick={() => setConfirming(null)}>Cancel</button>
                  </Fragment>
                )
              case 'ask':
                return <button key={op} type="button" role="menuitem" className={ITEM} title={outcome.prompt} onClick={() => setConfirming(op)}>{label}</button>
              case 'snooze':
                return <button key={op} type="button" role="menuitem" className={ITEM} title={ACTION_UI[op].tip} aria-expanded={false} onClick={() => setSnoozing(true)}>{label}</button>
              default:
                return <button key={op} type="button" role="menuitem" className={ITEM} title={ACTION_UI[op].tip} onClick={() => void send(op)}>{pending === op ? `${ACTION_UI[op].wait}…` : label}</button>
            }
          })}
          <a className={ITEM} href={`/rows?repo=${encodeURIComponent(row.repo)}`} style={st('color: var(--v2-muted)')}>All actions on Rows →</a>
        </div>
      ) : null}
    </span>
  )
}
