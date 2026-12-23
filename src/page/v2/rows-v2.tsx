import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { Action, ActionOp, SubjectKey } from '../../core/model.js'
import { compareEntries } from '../../core/attempt-compare.js'
import type { PageRow, PageRowsPayload } from '../../core/page-rows-types.js'
import { actionOutcome } from '../action-outcome.js'
import { autostartApi, type AutostartApi, type AutostartState } from '../autostart-api.js'
import { buildToasts, connectionText, fixLabel, useToasts, type FixState, type ToastSpec } from '../toasts.js'
import type { StartEnvironments } from '../environment-pref.js'
import type { LiveReload } from '../live-reload.js'
import type { PageApi, RowAct } from '../page-state.js'
import { ACTION_UI } from '../action-ui.js'
import { snapshotView } from '../page-state.js'
import { ENVIRONMENT_OPS } from '../row-actions.js'
import { RUNTIME_MODE_LABELS, type RuntimeMode } from '../provider-pref.js'
import { knownRepoNames } from '../repo-filter.js'
import { displayId, epicChoices, rowMatchesFilter, sectionIdOf, type RowEntry } from '../rows-model.js'
import { epicChipTitle, threadMarkOf } from '../row-format.js'
import { rowMatchesUrlFilter, type RowUrlFilter } from '../row-url-filter.js'
import { isSnoozableDate, SNOOZE_KEYS, tomorrowDate } from '../snooze-until.js'
import { StartAttemptsBox, useAttemptRoom, type StartAttempts } from '../start-attempts.js'
import { HealV2 } from './heal-v2.js'
import { AttemptCompare } from '../components/attempt-compare.js'
import { ALL_REPOS } from '../repo-filter.js'
import type { ViewId } from '../view-ids.js'
import type { ListedView } from '../views-api.js'
import type { GroupBy } from '../view-pref.js'
import type { Storage, Storage as SelectionStorage } from '../project-select.js'
import type { AckStorage } from '../ack-store.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { useSavedViews } from '../use-saved-views.js'
import { usePickerPage, type UsePickerPage } from '../use-picker-page.js'
import type { ViewsApi } from '../views-api.js'
import { BusyError, BusyLabel, startThread, useBusy, type AskWhy, type Busy } from './busy.js'
import { FRAME, hiddenNeedsOf, MONO, Panel, st, StatusLine, useRead, useV2Theme, V2Frame, type EmergencyItem, type HiddenNeeds } from './frame.js'
import { markReadsStale } from './read-cache.js'
import {
  ageCell,
  BLOCKED_SHOWN,
  buttonLabel,
  isSettlingOp,
  mergeSettledEntries,
  noteCell,
  NEEDS_TEXT_OPS,
  repoCaption,
  rowButtons,
  rowsV2View,
  settledLabelFor,
  signalMarks,
  staleTip,
  stateCell,
  textOpLabel,
  updatedText,
  VIEW_CHIPS,
  viewRowSection,
  viewSections,
  type ListedEntry,
  type RowsV2SectionId,
  type SettledRow,
} from './rows-v2-model.js'
import { loadStoryLifecycle } from '../story-lifecycle-api.js'
import { useRememberedOpen } from './remembered-open.js'
import { RowPanel, StoryPathLoad, useRowExpand, type RowExpandState } from './rows-v2-expand.js'
import { FlowBoard, type LoadLifecycle } from './rows-v2-flow.js'
import { DepsBody, EpicBody, GroupControl } from './rows-v2-views.js'
import './rows-v2.css'

// docketship#5082 (reqts/v2-subpages.md, Rows): the redesigned Rows page at `/rows` (the former current page is retired). The markup and styles are the approved mockup's
// (`reqts/mockups/v2-subpages/rows.html`). It runs the current page's own hook (`usePickerPage`), so it reads the same rows stream and sends the same actions; the sections, state words,
// notes and buttons come from the same row functions the current page uses. The page shows no value the hub has no source for (the running chart and the self-heal count are left out).

const GRID = 'display: grid; grid-template-columns: 70px minmax(0, 1fr) 68px 56px 44px 254px; column-gap: 12px; align-items: center'
const SHOW_OTHER = 3
const VIEW_GROUP_SHOWN = 25
const RUNTIME_OPTIONS: ReadonlyArray<readonly [RuntimeMode, string, string]> = [
  ['approval-required', 'Approval required', 'Ask before commands and file changes'],
  ['auto-accept-edits', 'Auto-accept edits', 'Auto-approve edits, ask before other actions'],
  ['auto', 'Auto', 'Supported providers approve routine actions; others still ask'],
  ['full-access', 'Full access', 'Allow commands and edits without prompts'],
]
const DOTS = <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" /></svg>
const REFRESH = <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3" /></svg>

export interface RowsV2Props {
  /** The rows and health to paint first: the cached payload or the hub's `GET /api/rows`. The hub's events replace them. */
  initial: PageRowsPayload
  api: PageApi
  askWhy: AskWhy
  /** The page clock (ISO). Default: the browser's. A fixed clock stops the page's own ticking. */
  now?: () => string
  storage?: AckStorage
  selectionStorage?: SelectionStorage
  liveReload?: LiveReload
  viewsApi?: ViewsApi
  autostart?: AutostartApi
  firstLoadFailure?: 'refused' | 'reconnecting'
  /** docketship#5472: `initial` is the payload cache's copy; the status line says `cached · syncing…` until the live stream's first snapshot lands. */
  cached?: boolean
  /** The prefs storage for the theme choice. Default: the browser's. */
  themeStorage?: Storage
  undoMs?: number
  /** The `?need=` and `?repo=` of the page's URL (the current Rows page's deep links): the rows narrow to them. */
  urlFilter?: RowUrlFilter | null
  /** `GET /api/build` for the MORE menu foot. Default: the frame's own read. */
  loadBuild?: () => Promise<string | null>
  /** The keys of the rows whose expand panel starts open (the visual harness's `#expand`). */
  initialExpanded?: readonly string[]
  /** The expand panel's Path read; a test hands in a fake. Default: `loadStoryLifecycle`. */
  loadStoryPath?: typeof loadStoryLifecycle
  /** Reads the lifecycle summary the FLOW body shows; the hub read by default. */
  loadLifecycle?: LoadLifecycle
}

/** The wall clock, ticking every 5 s unless the page was given a fixed one. */
function usePageClock(fixed: (() => string) | undefined): () => string {
  const [, tick] = useState(0)
  useEffect(() => {
    if (fixed !== undefined) return undefined
    const timer = setInterval(() => tick((n) => n + 1), 5_000)
    return () => clearInterval(timer)
  }, [fixed])
  return fixed ?? (() => new Date(browserNow()).toISOString())
}

interface ActionProps {
  row: PageRow
  action: Action
  inFlight: boolean
  /** Where this row's last press stands (pending, done, failed); the button of that op shows it. */
  act: RowAct | undefined
  pill: boolean
  confirming: boolean
  onConfirming: (on: boolean) => void
  onAct: UsePickerPage['act']
}

/** One cell button: a pill for the decision the row waits on, a ghost for the rest. A disabled action shows its reason; an action that asks first swaps in Confirm and Cancel. */
function RowAction({ row, action, inFlight, act, pill, confirming, onConfirming, onAct }: ActionProps): JSX.Element {
  const { op } = action
  const text = buttonLabel(row, op)
  const pressed = act !== undefined && act.op === op
  const doneWord = pressed && act.phase === 'done'
  const className = pill ? 'v2-pill' : 'v2-ghost'
  const outcome = actionOutcome(action, { row, inFlight, confirming })
  switch (outcome.kind) {
    case 'disabled':
      return <button type="button" className={className} disabled title={outcome.reason} data-op={op}>{text}</button>
    case 'busy':
      if (pressed && act.phase === 'pending') return <button type="button" className={className} disabled aria-busy="true" title="Working…" data-op={op}><BusyLabel phase="busy" busyText={`${ACTION_UI[op].wait}…`}>{text}</BusyLabel></button>
      return <button type="button" className={className} disabled title="Working…" data-op={op}>{text}</button>
    case 'link':
      return <a className={className} href={outcome.href} target="_blank" rel="noreferrer" data-op={op} onClick={(e) => e.stopPropagation()}>{text}</a>
    case 'confirm':
      return <button type="button" className="v2-pill" data-op={op} title={outcome.prompt ?? `Confirm ${text.toLowerCase()}`} onClick={(e) => { e.stopPropagation(); onConfirming(false); void onAct(row, op) }}>{`Confirm ${text.toLowerCase()}`}</button>
    default:
      return <button type="button" className={className} data-op={op} title={ACTION_TIP(op)} onClick={(e) => { e.stopPropagation(); if (outcome.kind === 'ask') onConfirming(true); else if (outcome.kind === 'post') void onAct(row, op) }}><BusyLabel phase={doneWord ? 'done' : 'idle'} busyText="">{text}</BusyLabel></button>
  }
}

/** The environment choice beside a runnable Start (the current page's dropdown, #744), as a native select in the v2 button style. */
function StartEnvironmentPick({ row, environments, disabled }: { row: PageRow; environments: StartEnvironments; disabled: boolean }): JSX.Element {
  const value = environments.choiceFor(row.repo)
  const label = environments.options.find((o) => o.id === value)?.label ?? value
  return (
    <select
      aria-label="Start environment"
      title={`Start on: ${label}`}
      value={value}
      disabled={disabled}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => environments.choose(row.repo, e.target.value)}
      style={st('appearance: none; -webkit-appearance: none; box-sizing: border-box; width: 46px; height: 24px; min-height: 0; max-height: 24px; flex-shrink: 0; font: inherit; font-size: 10px; line-height: 1; letter-spacing: 0.04em; text-transform: uppercase; color: var(--v2-text); background: transparent; border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 999px; padding: 0 7px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer')}
    >
      {environments.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  )
}

const ACTION_TIP = (op: ActionOp): string | undefined => (op === 'thread-on-this' ? "Discuss: open this row's thread, or start a discussion thread with the row's context" : undefined)

/** The digit that picks a snooze choice while the menu is open, then the choice's words. One span holds both: the item spreads its children across its width. */
function SnoozeLabel({ digit, children }: { digit: number; children: string }): JSX.Element {
  return <span><span data-snooze-key aria-hidden="true" style={st(`font-family: ${MONO}; font-size: 10px; color: var(--v2-faint); margin-right: 8px`)}>{digit}</span>{children}</span>
}

/** The Snooze date input of the ... menu: a date no earlier than tomorrow, committed with Enter or the Snooze button. */
function SnoozeDate({ min, onDate }: { min: string; onDate: (yyyyMmDd: string) => void }): JSX.Element {
  const [value, setValue] = useState('')
  const ok = isSnoozableDate(value, min)
  return (
    <span style={st('display: flex; gap: 6px; align-items: center; padding: 4px 0')} onKeyDown={(e) => { if (e.key === 'Enter' && ok) onDate(value) }}>
      <input type="date" aria-label="Snooze until date" min={min} value={value} onChange={(e) => setValue(e.target.value)} className="v2-filter" style={st('width: auto; flex: 1; min-width: 0; padding: 3px 8px; font-size: 12px')} />
      <button type="button" className="v2-pill" disabled={!ok} onClick={() => onDate(value)}>Snooze</button>
    </span>
  )
}

/** The ... menu: every action of the row, in the server's order. An action that needs typed text opens the row's expand panel, where its box sits; Snooze offers the page's five choices and a date; Start N attempts follows Start when the story's budget has room. */
function RowMenu({ row, inFlight, now, startAttempts, onAct, onSnooze, onSnoozeDate, onStartAttempts, onOpenPanel }: { row: PageRow; inFlight: boolean; now: string; startAttempts: StartAttempts | null; onAct: UsePickerPage['act']; onSnooze: UsePickerPage['snoozeChoice']; onSnoozeDate: UsePickerPage['snoozeDate']; onStartAttempts: (left: number | null) => void; onOpenPanel: () => void }): JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [picking, setPicking] = useState(false)
  const [confirming, setConfirming] = useState<ActionOp | null>(null)
  // The room is read once the menu opens, so a closed row costs the hub no read.
  const attempts = useAttemptRoom(row, open ? startAttempts : null)
  const { menu } = rowButtons(row)
  const root = useRef<HTMLSpanElement>(null)
  const menuBox = useRef<HTMLDivElement>(null)
  // docketship#5471: the menu hangs 220px left of its `⋯`, which sits near the left edge of a phone row, so it is shifted back inside the window once it is drawn. The shift is 0 at each open, so the measure is the menu's own box.
  const [shift, setShift] = useState(0)
  useLayoutEffect(() => {
    if (!open) { setShift(0); return }
    const box = menuBox.current?.getBoundingClientRect()
    if (box === undefined) return
    const edge = 8
    if (box.left < edge) setShift(edge - box.left)
    else if (box.right > window.innerWidth - edge) setShift(window.innerWidth - edge - box.right)
  }, [open])
  // docketship#5466: a click outside this menu closes it, and so does Escape. Both run in the capture phase, because the wrapper below stops every click
  // from reaching `document`, so another row's `⋯` could never close this menu, and the Escape that closes a menu must not reach the row panels' own Escape
  // listener, which collapses every open row.
  useEffect(() => {
    if (!open) return undefined
    const close = (): void => {
      setOpen(false)
      setConfirming(null)
      setPicking(false)
    }
    const onClick = (event: MouseEvent): void => {
      if (root.current?.contains(event.target as Node) !== true) close()
    }
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      close()
    }
    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onEscape, true)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('keydown', onEscape, true)
    }
  }, [open])
  // The snooze keys act while this menu is open: 1, 2, 3 and 5 snooze, 4 opens the date input. A key typed in an input stays the input's.
  const snoozeOffered = menu.some((a) => a.op === 'snooze')
  useEffect(() => {
    if (!open || !snoozeOffered || inFlight) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.target instanceof Element && event.target.closest('input, textarea, select') !== null) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const choice = SNOOZE_KEYS[event.key]
      if (choice !== undefined) {
        event.preventDefault()
        setOpen(false)
        setPicking(false)
        void onSnooze(row, choice)
        return
      }
      if (event.key === '4') {
        event.preventDefault()
        setPicking(true)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, snoozeOffered, inFlight, onSnooze, row])
  if (menu.length === 0) return null
  const item = 'v2-menu-item'
  const itemStyle = st('cursor: pointer')
  return (
    <span ref={root} style={st('position: relative; line-height: 0')} onClick={(e) => e.stopPropagation()}>
      <button type="button" className="v2-hit" aria-label="More actions" aria-expanded={open} title="More: copy link, snooze, close" onClick={() => setOpen((o) => !o)} style={st('color: var(--v2-muted); line-height: 0; padding: 0 4px; border: 0; background: none')}>{DOTS}</button>
      {open ? (
        <div ref={menuBox} role="menu" style={{ ...st('position: absolute; z-index: 6; right: 0; top: 24px; width: 220px; max-width: calc(100vw - 16px); box-sizing: border-box; display: flex; flex-direction: column; padding: 8px 14px; background: var(--v2-ground); border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 12px; font-size: 12px; line-height: 18px; text-align: left'), ...(shift === 0 ? {} : { transform: `translateX(${shift}px)` }) }}>
          {menu.map((action) => {
            const { op } = action
            const text = buttonLabel(row, op)
            if (op === 'snooze') {
              return (
                <Fragment key={op}>
                  {([[1, 'Snooze until tomorrow'], [2, 'Snooze until next Monday'], [3, 'Snooze for 2 weeks']] as const).map(([n, label]) => (
                    <button key={n} type="button" role="menuitem" className={item} style={itemStyle} disabled={inFlight} aria-keyshortcuts={String(n)} onClick={() => { setOpen(false); void onSnooze(row, n) }}><SnoozeLabel digit={n}>{label}</SnoozeLabel></button>
                  ))}
                  <button type="button" role="menuitem" className={item} style={itemStyle} disabled={inFlight} aria-expanded={picking} aria-keyshortcuts="4" onClick={() => setPicking((p) => !p)}><SnoozeLabel digit={4}>Snooze until a date…</SnoozeLabel></button>
                  {picking ? <SnoozeDate min={tomorrowDate(new Date(now))} onDate={(yyyyMmDd) => { setOpen(false); setPicking(false); void onSnoozeDate(row, yyyyMmDd) }} /> : null}
                  <button type="button" role="menuitem" className={item} style={itemStyle} disabled={inFlight} aria-keyshortcuts="5" onClick={() => { setOpen(false); void onSnooze(row, 5) }}><SnoozeLabel digit={5}>Snooze until it changes</SnoozeLabel></button>
                </Fragment>
              )
            }
            if (NEEDS_TEXT_OPS.has(op)) return <button key={op} type="button" role="menuitem" data-op={op} className={item} style={itemStyle} onClick={() => { setOpen(false); onOpenPanel() }}>{textOpLabel(row, op)}</button>
            const outcome = actionOutcome(action, { row, inFlight, confirming: confirming === op })
            const attemptsItem = attempts.offered && (op === 'start' || (op === 'start-new' && !menu.some((a) => a.op === 'start'))) ? (
              <button type="button" role="menuitem" className={item} style={itemStyle} disabled={inFlight} title={ACTION_UI['start-attempts'].tip} onClick={() => { setOpen(false); onStartAttempts(attempts.left) }}>{ACTION_UI['start-attempts'].label}</button>
            ) : null
            if (outcome.kind === 'disabled') return <button key={op} type="button" role="menuitem" data-op={op} className={item} disabled title={outcome.reason} style={st('cursor: default; color: var(--v2-faint)')}>{text}</button>
            if (outcome.kind === 'busy') return <button key={op} type="button" role="menuitem" data-op={op} className={item} disabled style={st('cursor: default; color: var(--v2-faint)')}>{text}</button>
            if (outcome.kind === 'link') return <a key={op} role="menuitem" data-op={op} className={item} href={outcome.href} target="_blank" rel="noreferrer" style={itemStyle}>{text}</a>
            if (outcome.kind === 'confirm') {
              return (
                <Fragment key={op}>
                  <button type="button" role="menuitem" className={item} style={itemStyle} title={outcome.prompt} onClick={() => { setOpen(false); setConfirming(null); void onAct(row, op) }}>{`Yes, ${text.toLowerCase()}`}</button>
                  <button type="button" role="menuitem" className={item} style={itemStyle} onClick={() => setConfirming(null)}>Cancel</button>
                </Fragment>
              )
            }
            return (
              <Fragment key={op}>
                <button type="button" role="menuitem" data-op={op} className={item} style={itemStyle} onClick={() => { if (outcome.kind === 'ask') setConfirming(op); else { setOpen(false); void onAct(row, op) } }}>{text}</button>
                {attemptsItem}
              </Fragment>
            )
          })}
        </div>
      ) : null}
    </span>
  )
}

interface LineProps {
  entry: RowEntry
  section: RowsV2SectionId
  rowIndex?: number
  settledLabel?: string | null
  onSettled?: (settled: SettledRow) => void
  page: UsePickerPage
  now: string
  rowLog: boolean
  expand: RowExpandState
}

/** One row of the table: id and repo, title and latest note, signal, state, age, and the buttons. */
function RowLine({ entry, section, rowIndex = 0, settledLabel = null, onSettled, page, now, rowLog, expand }: LineProps): JSX.Element {
  const { row } = entry
  const [confirmingOp, setConfirmingOp] = useState<ActionOp | null>(null)
  const [chooser, setChooser] = useState<{ left: number | null } | null>(null)
  const { first, discuss, menu } = rowButtons(row)
  const recordSettled = useCallback((op: ActionOp): void => {
    if (onSettled !== undefined && isSettlingOp(op)) onSettled({ entry, section, index: rowIndex, label: settledLabelFor(op) })
  }, [entry, onSettled, rowIndex, section])
  const actRow = useCallback<UsePickerPage['act']>(async (target, op, args) => {
    const ok = await page.act(target, op, args)
    if (ok) recordSettled(op)
    return ok
  }, [page, recordSettled])
  const snoozeChoiceRow = useCallback<UsePickerPage['snoozeChoice']>(async (target, choice) => {
    const ok = await page.snoozeChoice(target, choice)
    if (ok) recordSettled('snooze')
    return ok
  }, [page, recordSettled])
  const snoozeDateRow = useCallback<UsePickerPage['snoozeDate']>(async (target, yyyyMmDd) => {
    const ok = await page.snoozeDate(target, yyyyMmDd)
    if (ok) recordSettled('snooze')
    return ok
  }, [page, recordSettled])
  // `docketship drive` reads the row's whole action list here, the ⋯ menu's actions included, because the menu renders only once it is open.
  const menuActions = JSON.stringify(menu.map((a) => ({ op: a.op, text: buttonLabel(row, a.op), disabled: a.disabled !== undefined })))
  const marks = signalMarks(row, page.view.acks, page.view.health, now)
  const mark = marks[0]
  const age = ageCell(row, section, now)
  const inFlight = page.inFlight.has(row.key as SubjectKey)
  const pill = sectionIdOf(row).startsWith('you:') && section === 'blocked'
  const note = noteCell(row)
  const act = page.acts[row.key]
  const actNote = act?.phase === 'failed' ? `Failed: ${act.text}` : act?.phase === 'done' ? 'Done' : null
  const tip = staleTip(row, now)
  const threadMark = threadMarkOf(row)
  const attemptEntries = row.attempts === undefined ? [] : compareEntries(row.attempts)
  const onRowClick = (target: EventTarget): void => {
    page.select(row)
    const own = target instanceof Element && target.closest('a, button, [role="menu"]') !== null
    if (own || (window.getSelection()?.toString() ?? '') !== '') return
    expand.toggle(row.key)
  }
  const expanded = expand.isOpen(row.key)
  const panelId = `v2-ex-${row.key.replace(/[^A-Za-z0-9_-]/g, '-')}`
  // docketship#5474: the disclosure button is the row's keyboard handle; Enter and Space reach it as a click.
  const onToggle = (e: { stopPropagation: () => void }): void => {
    e.stopPropagation()
    page.select(row)
    expand.toggle(row.key)
  }
  // A text op chosen in the row's menu opens the panel and moves focus into its input, also when the panel was already open.
  const [focusTick, setFocusTick] = useState(0)
  const confirmingFirst = first !== null && confirmingOp === first.op
  return (
    <>
      <div className={settledLabel === null ? 'v2-row' : 'v2-row v2-row-settled'} data-testid="v2-row" data-key={row.key} data-section={sectionIdOf(row)} {...(settledLabel === null ? {} : { 'data-settled': 'true' })} data-menu-actions={menuActions} title={tip === null ? undefined : `${tip}. Click the row to expand it.`} onClick={(e) => onRowClick(e.target)} style={st(`${GRID}; min-height: 58px; border-top: 1px solid var(--v2-hairline)`)}>
        <span style={st('min-width: 0')}>
          <span className="v2-ell" data-cell="id" title={row.key} style={st(`font-family: ${MONO}; font-size: 12px`)}>{displayId(row)}</span>
          <span className="v2-cap v2-ell" title={row.repo}>{row.epicCode == null ? null : <><span data-testid="v2-epic-code" title={epicChipTitle(row)}>{row.epicCode}</span>{' · '}</>}{repoCaption(row)}</span>
        </span>
        <span style={st('min-width: 0')}>
          <button type="button" className="v2-row-toggle" data-cell="title" data-testid="v2-row-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={onToggle}><span className="v2-ell" data-testid="v2-row-title" title={row.title}>{row.title}</span></button>
          <span style={st('display: flex; gap: 6px; min-width: 0')}>
            <span className="v2-ell" data-testid="v2-row-note" title={actNote ?? note} style={st(`font-size: 12px; color: ${act?.phase === 'failed' ? 'var(--v2-red-text)' : 'var(--v2-muted)'}`)}>{actNote ?? note}</span>
            {threadMark === null || actNote !== null ? null : threadMark.href === undefined ? <span style={st('flex-shrink: 0; font-size: 12px')}>{threadMark.text}</span> : <a href={threadMark.href} target="_blank" rel="noreferrer" style={st('flex-shrink: 0; font-size: 12px')} onClick={(e) => e.stopPropagation()}>{threadMark.text}</a>}
          </span>
        </span>
        {mark === undefined ? <span /> : <span title={marks.map((m) => m.title).join(' · ')} style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: ${mark.tone === 'amber' ? 'var(--v2-amber-text)' : 'var(--v2-faint)'}`)}>{mark.label}</span>}
        <span data-cell="state" title={row.presentation.label} style={st('font-size: 12px')}>{stateCell(row)}</span>
        <span style={st(`font-family: ${MONO}; font-size: 12px; text-align: right${age.hot ? '; color: var(--v2-amber-text)' : ''}`)}>{age.text}</span>
        <span data-cell="actions" style={st('display: flex; gap: 6px; justify-content: flex-end; align-items: center')}>
          {settledLabel !== null ? (
            <span className="v2-cap" data-testid="v2-settled-label" style={st('font-weight: 600; color: var(--v2-muted); white-space: nowrap')}>{settledLabel}</span>
          ) : (
            <>
              {first === null ? null : (
                <>
                  {page.startEnvironments !== null && ENVIRONMENT_OPS.has(first.op) && first.disabled === undefined ? <StartEnvironmentPick row={row} environments={page.startEnvironments} disabled={inFlight} /> : null}
                  <RowAction row={row} action={first} inFlight={inFlight} act={act} pill={pill} confirming={confirmingFirst} onConfirming={(on) => setConfirmingOp(on ? first.op : null)} onAct={actRow} />
                  {confirmingFirst ? <button type="button" className="v2-ghost" onClick={(e) => { e.stopPropagation(); setConfirmingOp(null) }}>Cancel</button> : null}
                </>
              )}
              {discuss === null || confirmingFirst ? null : <RowAction row={row} action={discuss} inFlight={inFlight} act={act} pill={false} confirming={false} onConfirming={() => undefined} onAct={actRow} />}
              <RowMenu row={row} inFlight={inFlight} now={now} startAttempts={page.startAttempts} onAct={actRow} onSnooze={snoozeChoiceRow} onSnoozeDate={snoozeDateRow} onStartAttempts={(left) => setChooser({ left })} onOpenPanel={() => { expand.open(row.key); setFocusTick((n) => n + 1) }} />
            </>
          )}
        </span>
      </div>
      {attemptEntries.length === 0 ? null : (
        <ul aria-label="Attempts" data-testid="v2-attempts" className="v2-row-indent" style={st(`list-style: none; margin: 0 0 8px; padding-top: 0; padding-bottom: 0; padding-right: 0; font-family: ${MONO}; font-size: 11px; color: var(--v2-muted)`)}>
          {attemptEntries.map((e) => <li key={e.index} className="v2-ell" style={e.failure === null ? undefined : st('color: var(--v2-red-text)')}><b>{`a${e.index}`}</b>{` ${e.model} · ${e.failure ?? `${e.pr ?? ''} · checks ${e.checks ?? 'none'}`}`}</li>)}
        </ul>
      )}
      {row.attempts !== undefined && attemptEntries.some((e) => e.keepable) ? <div className="v2-att" style={st('margin: 0 0 8px')} onClick={(e) => e.stopPropagation()}><AttemptCompare attempts={row.attempts} keepClass="v2-pill" disabled={inFlight} onKeep={(index) => page.act(row, 'keep-attempt', { index })} /></div> : null}
      {chooser === null || page.startAttempts === null ? null : (
        <div className="v2-att v2-row-indent" style={st('margin: 0 0 8px')} data-testid="v2-attempts-chooser">
          <StartAttemptsBox skin={{ select: 'v2-att-select', primary: 'v2-pill', ghost: 'v2-ghost' }} startAttempts={page.startAttempts} left={chooser.left} disabled={inFlight} onSend={(models, requestId) => page.act(row, 'start-attempts', { models, requestId })} onClose={() => setChooser(null)} />
        </div>
      )}
      {expanded ? <RowPanel row={row} page={page} panelId={panelId} focusTick={focusTick} inFlight={inFlight} rowLog={rowLog} now={now} renderAction={(action, pill, confirming, onConfirming) => <RowAction row={row} action={action} inFlight={inFlight} act={act} pill={pill} confirming={confirming} onConfirming={onConfirming} onAct={page.act} />} /> : null}
    </>
  )
}

function ColumnHeads(): JSX.Element {
  return (
    <div className="v2-rows-head" style={st(`${GRID}; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); height: 30px; align-items: end; padding-bottom: 6px`)}>
      <span>ID</span>
      <span>TITLE · LATEST NOTE</span>
      <span>SIGNAL</span>
      <span>STATE</span>
      <span style={st('text-align: right')}>AGE</span>
      <span />
    </div>
  )
}

/** What a page with no row to show says: the rows have not loaded, or no repo is in view. Null when neither holds, so the section's own words apply. */
type Absent = 'unloaded' | 'no-repo' | null
/** docketship#5473: Everything and PRs stay on the toolbar; Fires, Stale and One epic sit behind More views. */
const PRIMARY_VIEWS = VIEW_CHIPS.filter((v) => v.id === 'everything' || v.id === 'prs')
const MORE_VIEWS = VIEW_CHIPS.filter((v) => !PRIMARY_VIEWS.includes(v))

const ABSENT_TEXT: Record<NonNullable<Absent>, string> = { unloaded: 'Rows have not loaded yet. Press Refresh to read them.', 'no-repo': 'No repo is in view. Pick one in the repo filter above.' }

/** What an empty section says, with the next step: each id's own words. */
function EmptyHint({ id, absent, onShowAllRepos }: { id: RowsV2SectionId; absent: Absent; onShowAllRepos: (() => void) | null }): JSX.Element {
  if (absent === 'no-repo' && onShowAllRepos !== null) return <>{ABSENT_TEXT[absent]} <button type="button" className="v2-ghost" onClick={onShowAllRepos}>Show all repos</button></>
  if (absent !== null) return <>{ABSENT_TEXT[absent]}</>
  if (id === 'blocked') return <>Nothing waits on you.</>
  if (id === 'running') return <>No thread is running. Start one from Ready to start.</>
  if (id === 'ready') return <>No story is ready. Approve a story on <a href="/needs" style={st('color: inherit; text-decoration: underline')}>Needs</a>.</>
  return <>Nothing waits on others.</>
}

const linkStyle = 'letter-spacing: 0.04em; background: none; border: 0; padding: 0; font: inherit; font-size: 10px; cursor: pointer; color: var(--v2-faint)'

/** The MORE menu: pages, row tools (row log, autostart, runtime mode for new threads) and the system links. */
function MoreMenu({ page, autostart, onAutostart, autostartBusy }: { page: UsePickerPage; autostart: AutostartState | null; onAutostart: () => void; autostartBusy: Busy }): JSX.Element {
  const [modes, setModes] = useState(false)
  const mode = page.runtimeMode
  const group = (label: string): JSX.Element => <div className="v2-cap" style={st('margin: 8px 0 2px')}>{label}</div>
  const link = (href: string, label: string): JSX.Element => <a className="v2-menu-item" href={href}><span>{label}</span></a>
  return (
    <div role="group" aria-label="More" data-testid="v2-more" style={st('width: 300px; max-width: calc(100vw - 80px); box-sizing: border-box; white-space: normal; letter-spacing: 0; font-size: 13px; color: var(--v2-text); font-weight: 400')}>
      <div className="v2-cap" style={st('margin: 0 0 2px')}>PAGES</div>
      {link('/merge-lane', 'Merge lane')}
      {link('/stats', 'Stats')}
      {link('/scorecard', 'Scorecard')}
      {link('/lessons', 'Lessons')}
      {link('/nightly', 'Nightly review')}
      {group('ROW TOOLS')}
      <button type="button" className="v2-menu-item" onClick={onAutostart} disabled={autostart === null || autostartBusy.phase === 'busy'} aria-busy={autostartBusy.phase === 'busy' ? 'true' : undefined} data-testid="v2-autostart"><span><BusyLabel phase={autostartBusy.phase} busyText="Saving…" doneText="Saved">Autostart mode</BusyLabel></span><span style={st('color: var(--v2-muted)')}>{autostart === null ? <>{'– '}<span>not read yet</span></> : autostart.paused ? 'paused ▾' : 'auto ▾'}</span></button>
      <BusyError phase={autostartBusy.phase} error={autostartBusy.error} />
      <button type="button" role="switch" aria-checked={page.view.rowLog} className="v2-menu-item" onClick={() => page.setRowLog(!page.view.rowLog)}><span>Row log</span><span style={st('color: var(--v2-muted)')}>{page.view.rowLog ? 'on' : 'off'}</span></button>
      <button type="button" aria-expanded={modes} className="v2-menu-item" onClick={() => setModes((m) => !m)}><span>New threads run in</span><span style={st('color: var(--v2-muted)')}>{mode === null ? <>{'– '}<span>not read yet</span></> : `${RUNTIME_MODE_LABELS[mode]} ▾`}</span></button>
      {modes ? (
        <div role="radiogroup" aria-label="New threads run in" style={st('margin: 2px 0 6px; border: 1px solid var(--v2-hairline); border-radius: 10px; padding: 2px 10px')}>
          {RUNTIME_OPTIONS.filter(([id]) => page.runtimeModes.length === 0 || page.runtimeModes.includes(id)).map(([id, label, text], i) => (
            <button key={id} type="button" role="radio" aria-checked={mode === id} onClick={() => page.setRuntimeMode(id)} style={st(`display: block; width: 100%; text-align: left; font: inherit; background: none; border: 0; border-top: ${i === 0 ? '0' : '1px solid var(--v2-hairline)'}; padding: 6px 0 6px 14px; position: relative; color: inherit; cursor: pointer`)}>
              {mode === id ? <span aria-hidden="true" style={st('position: absolute; left: 0; top: 11px; width: 6px; height: 6px; border-radius: 3px; background: var(--v2-text)')} /> : null}
              <b style={st('display: block; font-weight: 600; font-size: 12px')}>{label}</b>
              <span style={st('display: block; font-size: 11px; line-height: 14px; color: var(--v2-muted)')}>{text}</span>
            </button>
          ))}
        </div>
      ) : null}
      {group('SYSTEM')}
      {link('/settings', 'Settings')}
      {link('/docs', 'Docs')}
      {link('/api/docs', 'API')}
    </div>
  )
}

/** The running-threads panel: this hour's count is read from the rows. */
function RunningPanel({ running, machines, onDiscuss }: { running: number | null; machines: Array<[string, number]>; onDiscuss: (brief: string) => unknown }): JSX.Element {
  // The two busiest machines are named; the rest are counted, so a third machine's threads are not left off the panel unsaid.
  const named = machines.slice(0, 2)
  const rest = machines.length - named.length
  return (
    <Panel id="running" label="Running threads" title="Running" style={`${FRAME} padding: 22px 24px 18px; position: relative`} onDiscuss={onDiscuss}>
      {(discuss) => (
        <>
          <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
            <span style={st('flex-grow: 1')}>RUNNING{discuss}</span>
            <span style={st(`font-family: ${MONO}; font-size: 18px; font-weight: 400; letter-spacing: 0`)} data-testid="v2-running-now">{running ?? '–'}<small style={st('font-size: 11px; color: var(--v2-faint)')}> NOW</small></span>
          </div>
          <div style={st('display: flex; gap: 14px; font-size: 11px; margin-top: 8px')}>
            {named.map(([name, n], i) => <span key={name} style={i === 0 ? undefined : st('color: var(--v2-faint)')}>{i === 0 ? <b style={st('font-weight: 700')}>━</b> : '━'}{` ${name.toUpperCase()} `}<span style={st(`font-family: ${MONO}`)}>{n}</span></span>)}
            {rest > 0 ? <span style={st('color: var(--v2-faint)')} title={machines.slice(2).map(([name, n]) => `${name} ${n}`).join(', ')}>{`+${rest} other`}</span> : null}
          </div>
        </>
      )}
    </Panel>
  )
}

const TOAST_CARD = 'display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 14px; background: var(--v2-panel); border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 12px; font-size: 12px; line-height: 18px; color: var(--v2-text)'

/** The Fix button of an error toast or an emergency row: starts a thread that fixes the error. */
function FixButton({ toast, fix, onFix }: { toast: ToastSpec; fix: FixState | undefined; onFix: (t: ToastSpec) => void }): JSX.Element {
  return (
    <button type="button" className="v2-pill" data-fix="" disabled={fix?.state === 'starting' || fix?.state === 'started'} title={fix?.state === 'failed' ? fix.message : 'Start a thread that fixes this error'} aria-busy={fix?.state === 'starting' ? 'true' : undefined} onClick={() => onFix(toast)}><BusyLabel phase={fix?.state === 'starting' ? 'busy' : 'idle'} busyText={fixLabel(fix)}>{fixLabel(fix)}</BusyLabel></button>
  )
}

/** The notice stack (the current page's toasts): fixed bottom-left, at most MAX_TOASTS cards plus the undo window's line. Each card clears with Dismiss; an error card carries Fix, and an unreadable repo carries Turn off. */
function NoticeStack({ controls, undo }: { controls: ReturnType<typeof useToasts>; undo: UsePickerPage['undo'] }): JSX.Element | null {
  const { shown, fixes, confirmingOff, setConfirmingOff } = controls
  if (shown.length === 0 && undo.pending === null && !undo.cancelled) return null
  return (
    <div data-testid="v2-toasts" style={st('position: fixed; z-index: 20; left: 16px; bottom: 16px; display: flex; flex-direction: column; gap: 8px; max-width: min(520px, calc(100vw - 32px))')}>
      {undo.pending !== null || undo.cancelled ? (
        <div role="status" data-testid="v2-undo" style={st(TOAST_CARD)}>
          {undo.pending !== null ? (
            <>
              <span>{`${undo.pending.label}… in ${undo.seconds}s`}</span>
              <button type="button" className="v2-ghost v2-hit" onClick={undo.undo}>Undo</button>
            </>
          ) : <span>{undo.cancelledNote ?? 'Cancelled'}</span>}
        </div>
      ) : null}
      {shown.map((t) => {
        const fix = fixes[t.key]
        return (
          <div key={t.key} role={t.kind === 'error' ? 'alert' : 'status'} data-testid="v2-toast" {...(t.degraded === undefined ? {} : { 'data-degraded-banner': t.degraded })} {...(t.title === undefined ? {} : { title: t.title })} style={st(`${TOAST_CARD}; color: ${t.kind === 'error' ? 'var(--v2-red-text)' : t.degraded === undefined ? 'var(--v2-green-text)' : 'var(--v2-amber-text)'}`)}>
            <span style={st('flex: 1; min-width: 160px')}>{t.text}</span>
            {t.repoOff === undefined ? null : confirmingOff === t.repoOff ? (
              <>
                <span data-repo-off-ask="" style={st('color: var(--v2-muted)')}>{`Turn off ${t.repoOff}? It stops reading and autostarting there on every bridge and the hub.`}</span>
                <button type="button" className="v2-pill" data-repo-off-confirm="" onClick={() => controls.turnOff(t.repoOff!)}>Yes, turn off</button>
                <button type="button" className="v2-ghost" data-repo-off-cancel="" onClick={() => setConfirmingOff(null)}>Cancel</button>
              </>
            ) : (
              <button type="button" className="v2-ghost" data-repo-off="" title={`Stop reading ${t.repoOff} on every bridge and the hub; Settings turns it back on`} onClick={() => setConfirmingOff(t.repoOff!)}>{`Turn off ${t.repoOff}`}</button>
            )}
            {t.kind === 'error' ? <FixButton toast={t} fix={fix} onFix={controls.fix} /> : null}
            {t.kind === 'error' && fix?.state === 'failed' ? <span className="v2-err">{fix.message}</span> : null}
            <button type="button" className="v2-ghost" aria-label="Dismiss" title="Dismiss" onClick={() => controls.dismiss(t)}>×</button>
          </div>
        )
      })}
    </div>
  )
}

/** The New list's state caption: `IN BLOCKED`, but a word that already starts with "In" (In review, Input) stands alone. */
const newStateText = (word: string): string => (/^in/i.test(word) ? word.toUpperCase() : `IN ${word.toUpperCase()}`)

export function RowsV2({ initial, api, askWhy, now: fixedNow, storage, selectionStorage, liveReload, viewsApi, autostart = autostartApi, firstLoadFailure, cached, themeStorage, undoMs, urlFilter = null, loadStoryPath, loadBuild, initialExpanded, loadLifecycle }: RowsV2Props): JSX.Element {
  const { store, choice, pick } = useV2Theme(themeStorage)
  // docketship#5473: the secondary and saved views sit behind one press each; the viewer's browser remembers which are open.
  const [moreViewsOpen, setMoreViewsOpen] = useRememberedOpen('rows.more-views', store)
  const [savedViewsOpen, setSavedViewsOpen] = useRememberedOpen('rows.saved-views', store)
  const nowFn = usePageClock(fixedNow)
  const nowIso = nowFn()
  const expand = useRowExpand(initialExpanded)
  const page = usePickerPage(initial, api, { now: nowFn, keyboard: false, urlFilter, ...(storage === undefined ? {} : { storage }), ...(selectionStorage === undefined ? {} : { selectionStorage }), ...(liveReload === undefined ? {} : { liveReload }), ...(firstLoadFailure === undefined ? {} : { firstLoadFailure }), ...(cached === undefined ? {} : { cached }), ...(undoMs === undefined ? {} : { undoMs }) })
  const { view } = page
  // docketship#5467: the router hands a new `urlFilter` when a later address names another `?need=` or `?repo=`; the page narrows to it without a new mount.
  const { setUrlFilter } = page
  const urlFilterKey = JSON.stringify(urlFilter)
  const appliedUrlFilter = useRef(urlFilterKey)
  useEffect(() => {
    if (appliedUrlFilter.current === urlFilterKey) return
    appliedUrlFilter.current = urlFilterKey
    setUrlFilter(urlFilter)
  }, [urlFilter, urlFilterKey, setUrlFilter])
  const repoFilter = useRepoFilter()
  const saved = useSavedViews(viewsApi)
  const autoLoader = useMemo(() => () => autostart.load(), [autostart])
  const autoRead = useRead<AutostartState>(autoLoader, 30_000, 'autostart')
  const autostartState = autoRead.data
  const [needsMe, setNeedsMe] = useState(true)
  const [oldestFirst, setOldestFirst] = useState(true)
  const [allBlocked, setAllBlocked] = useState(false)
  const [solo, setSolo] = useState<RowsV2SectionId | null>(null)
  const [naming, setNaming] = useState<string | null>(null)
  const [note, setNote] = useState<ReactNode>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [moreGroups, setMoreGroups] = useState<ReadonlySet<string>>(new Set())
  // reqts/picker-stable-layout.md: acted rows stay dimmed at their original index until Refresh or filter/view change.
  const [settled, setSettled] = useState<ReadonlyMap<string, SettledRow>>(() => new Map())
  const recordSettled = useCallback((item: SettledRow): void => {
    setSettled((prev) => {
      const next = new Map(prev)
      next.set(item.entry.row.key, item)
      return next
    })
  }, [])
  const clearSettled = useCallback((): void => setSettled((prev) => (prev.size === 0 ? prev : new Map())), [])
  useEffect(() => {
    clearSettled()
  }, [repoFilter.key, view.filter, view.view, view.groupBy, oldestFirst, clearSettled])
  const discuss = (brief: string) => startThread(askWhy, brief, setNote)

  // docketship#5458: the page's URL filter lives in the view, so its chip can drop it.
  const activeUrlFilter = view.urlFilter ?? null
  const listed: ListedEntry[] = useMemo(() => view.allBlocks.flatMap((b) => b.sections.flatMap((s) => s.rows.map((entry) => ({ list: s.id, entry })))).filter((l) => activeUrlFilter === null || rowMatchesUrlFilter(l.entry.row, activeUrlFilter)), [view.allBlocks, activeUrlFilter])
  const knownRepos = useMemo(() => knownRepoNames(listed.map((l) => l.entry.row.repo)), [listed])
  const model = useMemo(() => rowsV2View(listed, { needsMe, filter: view.filter, oldestFirst, includeRepo: (repo) => repoFilter.includes(repo) }), [listed, needsMe, view.filter, oldestFirst, repoFilter])
  const stripped = model.counts
  // The status line, the Running panel and the Sections panel count the rows before the text filter, so they never contradict one another while a filter narrows the table.
  const running = stripped.running
  const machineCounts = useMemo(() => {
    const byMachine = new Map<string, number>()
    for (const label of Object.values(view.health.environmentLabels)) byMachine.set(label, 0)
    for (const e of listed.filter((l) => l.list === 'nothing:working' && repoFilter.includes(l.entry.row.repo))) {
      const machine = e.entry.row.threadMachine ?? 'this machine'
      byMachine.set(machine, (byMachine.get(machine) ?? 0) + 1)
    }
    return [...byMachine.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [listed, repoFilter, view.health.environmentLabels])
  const toastControls = useToasts(api, buildToasts({ health: view.health, connectionNotice: connectionText(page.connection, nowFn), updaterProblem: page.updaterProblem, error: view.error, notice: page.notice, dismissError: page.dismissError, dismissNotice: page.dismissNotice, now: nowFn, canTurnOff: api.setRepoEnabled !== undefined }))
  // docketship#5468: the listed outages leave the toast stack for the frame's band, each keeping its Fix press.
  const emergencies: EmergencyItem[] = toastControls.emergencies.flatMap((t) => {
    if (t.emergency === undefined) return []
    const fix = toastControls.fixes[t.key]
    const actions = t.kind === 'error' ? <><FixButton toast={t} fix={fix} onFix={toastControls.fix} />{fix?.state === 'failed' ? <span>{fix.message}</span> : null}</> : undefined
    return [{ key: t.key, kind: t.emergency, text: t.text, ...(t.title === undefined ? {} : { title: t.title }), ...(actions === undefined ? {} : { actions }) }]
  })
  const { undo } = page
  // The note says "need you", so it counts as Home and Needs do: no automatic fixes, one row per question. The page's own Blocked section still lists both.
  const hiddenNeeds = useMemo((): HiddenNeeds => hiddenNeedsOf(rowsV2View(listed, { needsMe: true, filter: '', oldestFirst, includeRepo: (repo) => !repoFilter.includes(repo) }).ownerRows), [listed, oldestFirst, repoFilter])

  // The New list leaves out the rows of repos the header filter hides.
  const newEntries = useMemo(() => view.newEntries.filter((e) => repoFilter.includes(e.row.repo)), [view.newEntries, repoFilter])
  const keepRow = useCallback((row: PageRow): boolean => repoFilter.includes(row.repo) && (activeUrlFilter === null || rowMatchesUrlFilter(row, activeUrlFilter)) && (view.filter.trim() === '' || rowMatchesFilter(row, view.filter)), [repoFilter, view.filter, activeUrlFilter])
  const includeRepo = useCallback((repo: string): boolean => repoFilter.includes(repo), [repoFilter])
  // The page holds no row to list until the first read lands, and a repo filter can select none of the repos the rows name: neither is an empty queue.
  const noRepoInView = page.rowsLoaded && knownRepos.length > 0 && repoFilter.selected(knownRepos).length === 0
  const absent: Absent = !page.rowsLoaded ? 'unloaded' : noRepoInView ? 'no-repo' : null
  const selectedRepos = repoFilter.selected(knownRepos)
  // The hub reads the lifecycle of one repo or of all of them: the page URL's repo, else the one repo in view.
  const flowRepo = activeUrlFilter?.repo ?? (selectedRepos.length === 1 ? (selectedRepos[0] ?? null) : null)
  const flowNarrowed = flowRepo === null && selectedRepos.length > 1 && selectedRepos.length < knownRepos.length
  const flowScope = flowNarrowed ? 'The lifecycle covers every project: the hub reads one project or all of them, not the repos in view.' : activeUrlFilter?.need === undefined ? null : "The lifecycle ignores the page URL's need filter."
  const narrowed = view.filter.trim() !== '' || activeUrlFilter !== null
  const blocked = stripped.blocked
  const chosenView = view.view
  // STATE grouping keeps the sections (NEW, attempt rows, expand panel); FLOW and the EPIC and DEPS groupings swap in their own bodies.
  const stateMode = view.view !== 'flow' && view.groupBy === 'state'
  // A built-in view (Everything, PRs, Fires, Stale, One epic) lists the groups the current page's `applyView` builds; Default and Needs me list the three sections.
  const viewGroups = chosenView === null || chosenView === 'flow' || chosenView === 'needs-me' ? null : viewSections(view.viewGroups ?? [], (repo) => repoFilter.includes(repo))
  // The One epic select offers the epics of the repos in view only.
  const epics = useMemo(() => epicChoices(view.blocks.map((b) => ({ ...b, rows: b.rows.filter((r) => repoFilter.includes(r.repo)) }))), [view.blocks, repoFilter])
  // docketship#5458: the toolbar is one state machine. A chip lands on a section list (the STATE grouping) with no soloed section left over; STATE, EPIC, DEPS and FLOW each leave the view they replace.
  const chooseView = (id: ViewId | null): void => {
    setSolo(null)
    if (view.groupBy !== 'state') page.setGroupBy('state')
    page.setViewChoice(id)
    if (id === null) setNeedsMe(true)
  }
  const chooseGroup = (value: GroupBy): void => {
    setSolo(null)
    // FLOW is a view of its own, and a built-in view's filter would not reach the EPIC and DEPS bodies: both give way to the grouping.
    if (view.view === 'flow' || (value !== 'state' && view.view !== null)) page.setViewChoice(null)
    page.setGroupBy(value)
  }
  const chooseFlow = (on: boolean): void => {
    setSolo(null)
    page.setViewChoice(on ? 'flow' : null)
  }
  const dismissUrlFilter = (): void => {
    page.clearUrlFilter()
    try {
      const params = new URLSearchParams(location.search)
      params.delete('need')
      params.delete('repo')
      const search = params.toString().replace(/%2F/gi, '/').replace(/%2C/gi, ',')
      history.replaceState(history.state, '', `${location.pathname}${search === '' ? '' : `?${search}`}${location.hash}`)
    } catch {
      // no history: the chip is gone for this page view
    }
  }
  // docketship#5474: a New entry expands its row and takes keyboard focus to the row's disclosure button; the row scrolls into view once it is drawn.
  const [revealKey, setRevealKey] = useState<string | null>(null)
  const revealNew = (row: PageRow): void => {
    page.select(row)
    expand.open(row.key)
    setRevealKey(row.key)
  }
  useEffect(() => {
    if (revealKey === null) return
    const toggle = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="v2-row"]')).find((r) => r.dataset.key === revealKey)?.querySelector<HTMLElement>('[data-testid="v2-row-toggle"]')
    setRevealKey(null)
    if (toggle === undefined || toggle === null) return
    toggle.scrollIntoView?.({ block: 'center' })
    toggle.focus()
  }, [revealKey, expand])
  const autostartBusy = useBusy()
  const refreshBusy = useBusy()
  const pauseOrResume = (): void => {
    if (autostartState === null) return
    // The page's own read answers after the press, so the poll that follows replaces what the press showed.
    void autostartBusy.run(() => autostart.setPaused(!autostartState.paused).then(() => { markReadsStale(); autoRead.reload() }))
  }
  const viewChip = (v: { id: ViewId; label: string }): JSX.Element => <button key={v.id} type="button" className="v2-chip" aria-pressed={chosenView === v.id} title={`Show the ${v.label.toLowerCase()} view`} onClick={() => chooseView(v.id)}>{v.label}</button>
  // A closed group still shows the chip that is pressed, so the toolbar never hides the view the rows are in.
  const moreViewsShown = moreViewsOpen || MORE_VIEWS.some((v) => v.id === chosenView)
  const savedViewsShown = savedViewsOpen || deleting !== null
  const applyViewOf = (v: ListedView): void => {
    setSolo(null)
    page.applySaved(v)
    if (v.needsMe !== undefined) setNeedsMe(v.needsMe)
    if (v.oldestFirst !== undefined) setOldestFirst(v.oldestFirst)
  }
  const saveView = (): void => {
    if (naming === null || naming.trim() === '' || saved === null) return
    // A failed save keeps the typed name open, with the failure beside the chips.
    void saved.save(naming.trim(), { ...snapshotView(view), needsMe, oldestFirst }).then((saved) => { if (saved) setNaming(null) })
  }

  return (
    <StoryPathLoad.Provider value={loadStoryPath ?? loadStoryLifecycle}>
    <V2Frame active="rows" variant="sub" choice={choice} onPick={pick} knownRepos={knownRepos} repoFilter={repoFilter} loadBuild={loadBuild} hiddenNeeds={hiddenNeeds} emergencies={emergencies} moreMenu={<MoreMenu page={page} autostart={autostartState} onAutostart={pauseOrResume} autostartBusy={autostartBusy} />}>
      {!page.rowsLoaded ? (
        <StatusLine state="NOT READ" red={false} lead="ROWS NOT READ">no row has loaded yet</StatusLine>
      ) : noRepoInView ? (
        <StatusLine state="NO REPOS" red={false} lead="NO REPOS IN VIEW">pick a repo in the repo filter to list its rows</StatusLine>
      ) : (
        <StatusLine state={blocked > 0 ? 'BLOCKED' : 'CLEAR'} red={false} lead={`${blocked} BLOCKED ON YOU`} cached={!page.synced}>
          {model.blockedFixes === 0 ? null : <><span className="v2-dotted" title="Red PRs and red environments the hub already runs a Fix on. Home's Needs panel and the Needs page do not count them.">{`${model.blockedFixes} ${model.blockedFixes === 1 ? 'is a fix' : 'are fixes'} the hub runs`}</span>{' · '}</>}
          {model.blockedRepeats === 0 ? null : <><span className="v2-dotted" title="Home's Needs panel and the Needs page show one card for rows that ask the same question, or whose question is already answered. Rows lists each of them.">{`${model.blockedRepeats} ${model.blockedRepeats === 1 ? 'repeats' : 'repeat'} a question another row asks`}</span>{' · '}</>}
          <span className="v2-dotted" title="Rows whose last move belongs to the owner.">{`${model.staleBlocked} stale`}</span>
          {` · ${stripped.ready} ready to start · ${running} ${running === 1 ? 'thread' : 'threads'} running across ${model.runningProjects} ${model.runningProjects === 1 ? 'project' : 'projects'} · autostart `}
          <b style={st('color: var(--v2-text); font-weight: 600')}>{autostartState === null ? '–' : autostartState.paused ? 'paused' : 'auto'}</b>
        </StatusLine>
      )}
      <NoticeStack controls={toastControls} undo={undo} />
      {note === null ? null : <p role="status" data-testid="v2-discuss-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}

      <div className="v2-rows-bar" style={st('display: flex; align-items: center; gap: 10px')}>
        <span className="v2-filter-wrap">
          <input className="v2-filter" placeholder="Filter by title, id, repo or state" aria-label="Filter by title or id" value={view.filter} onChange={(e) => page.setFilter(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape' && view.filter !== '') page.setFilter('') }} />
          {view.filter === '' ? null : <button type="button" className="v2-hit" aria-label="Clear the filter" title="Clear the filter (Escape)" onClick={() => page.setFilter('')}>×</button>}
        </span>
        {activeUrlFilter === null ? null : (
          <span className="v2-chip" data-testid="v2-url-filter" title="The page's address names this filter; the rows narrow to it" style={st('display: inline-flex; align-items: center; gap: 6px')}>
            {`URL FILTER: ${[activeUrlFilter.need === undefined ? '' : activeUrlFilter.need.toUpperCase(), activeUrlFilter.repo ?? ''].filter((t) => t !== '').join(' · ')}`}
            <button type="button" aria-label="Clear the URL filter" title="Clear the URL filter" onClick={dismissUrlFilter} style={st('border: 0; background: none; padding: 0 2px; font: inherit; line-height: 1; cursor: pointer; color: inherit')}>×</button>
          </span>
        )}
        <button type="button" className="v2-chip" title="Back to the three sections" onClick={() => chooseView(null)}>DEFAULT</button>
        <button type="button" className="v2-chip" aria-pressed={needsMe && chosenView === null && stateMode} title="Show only rows that wait on the owner" onClick={() => { if (chosenView !== null || !stateMode) { chooseView(null); setNeedsMe(true) } else setNeedsMe((n) => !n) }}>NEEDS ME</button>
        {PRIMARY_VIEWS.map(viewChip)}
        <span className="v2-toolbar-pop">
          <button type="button" className="v2-chip" aria-expanded={moreViewsShown} aria-label="More views" title="Fires, Stale and One epic" onClick={() => setMoreViewsOpen(!moreViewsShown)}>{moreViewsShown ? 'MORE ▾' : 'MORE ▸'}</button>
          {moreViewsShown ? <div className="v2-toolbar-panel">{MORE_VIEWS.map(viewChip)}</div> : null}
        </span>
        {chosenView === 'one-epic' ? (
          <select className="v2-filter" aria-label="Epic" style={st('width: auto; max-width: 220px; padding: 5px 12px; font-size: 12px')} value={view.viewEpic ?? ''} onChange={(e) => page.setViewEpic(e.target.value === '' ? null : e.target.value)}>
            {view.viewEpic === null ? <option value="">Pick an epic</option> : null}
            {epics.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
        ) : null}
        {naming === null ? (
          <button type="button" className="v2-chip" disabled={saved === null} title="Save this filter as a named view" onClick={() => setNaming('')}>SAVE VIEW</button>
        ) : (
          <span style={st('display: inline-flex; gap: 6px; align-items: center')}>
            <input className="v2-filter" style={st('width: 160px; padding: 5px 12px')} autoFocus aria-label="View name" placeholder="View name" value={naming} onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') saveView(); if (e.key === 'Escape') setNaming(null) }} />
            <button type="button" className="v2-chip" onClick={saveView}>SAVE</button>
            <button type="button" className="v2-chip" onClick={() => setNaming(null)}>CANCEL</button>
          </span>
        )}
        {(saved?.views.length ?? 0) === 0 ? null : (
          <span className="v2-toolbar-pop">
            <button type="button" className="v2-chip" aria-expanded={savedViewsShown} aria-label={`Saved views (${saved?.views.length ?? 0})`} onClick={() => setSavedViewsOpen(!savedViewsShown)}>{savedViewsShown ? 'SAVED ▾' : 'SAVED ▸'}</button>
            {savedViewsShown ? (
              <div className="v2-toolbar-panel">
                {(saved?.views ?? []).map((v) => {
                  const id = `${v.source}:${v.name}`
                  if (deleting === id) {
                    return (
                      <span key={id} style={st('display: inline-flex; gap: 6px; align-items: center; font-size: 12px')}>
                        <span>{`Delete ${v.name.toUpperCase()}?`}</span>
                        <button type="button" className="v2-pill" onClick={() => { setDeleting(null); void saved?.remove(v.name, v.source) }}>Yes, delete</button>
                        <button type="button" className="v2-ghost" onClick={() => setDeleting(null)}>No</button>
                      </span>
                    )
                  }
                  return (
                    <span key={id} style={st('display: inline-flex; align-items: center; gap: 2px')}>
                      <button type="button" className="v2-chip" title="Apply this saved view" onClick={() => applyViewOf(v)}>{v.name.toUpperCase()}</button>
                      {v.source === 'shared' && !saved?.canPublish ? null : <button type="button" className="v2-hit" aria-label={`Delete view ${v.name}`} title={v.source === 'shared' ? 'Remove this view from the workspace default config' : 'Delete this saved view'} onClick={() => setDeleting(id)} style={st('border: 0; background: none; padding: 0 4px; font: inherit; font-size: 13px; line-height: 18px; cursor: pointer; color: var(--v2-faint)')}>×</button>}
                    </span>
                  )
                })}
              </div>
            ) : null}
          </span>
        )}
        <GroupControl groupBy={view.groupBy} flow={view.view === 'flow'} onGroup={chooseGroup} onFlow={chooseFlow} />
        {saved?.error == null ? null : <span role="alert" style={st('font-size: 11px; color: var(--v2-red-text)')}>{saved.error}</span>}
        <span style={st('flex-grow: 1')} />
        <HealV2 />
        <span className="v2-cap" data-testid="v2-updated">{updatedText(view.health.asOf, nowIso)}</span>
        <button type="button" className="v2-ghost" style={st('display: inline-flex; gap: 6px; align-items: center')} title="Reload rows from the hub now" data-testid="v2-refresh" disabled={refreshBusy.phase === 'busy'} aria-busy={refreshBusy.phase === 'busy' ? 'true' : undefined} onClick={() => void refreshBusy.run(() => page.refresh().then(clearSettled))}><BusyLabel phase={refreshBusy.phase} busyText="Refreshing…" doneText="Refreshed"><>{REFRESH}Refresh</></BusyLabel></button>
        <BusyError phase={refreshBusy.phase} error={refreshBusy.error} />
      </div>

      <div className="v2-rows-grid" style={st('display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 24px 28px; align-items: start')}>
        <Panel id="rows" label="Rows" title="Rows" style={`${FRAME} padding: 22px 26px 18px; position: relative`} onDiscuss={discuss}>
          {(discussButton) => (
            <>
              {!stateMode || viewGroups !== null || newEntries.length === 0 ? null : (
                <div data-testid="v2-new" style={st('margin: 0 0 18px')}>
                  <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
                    <span style={st('flex-grow: 1')}>NEW<span style={st(`font-family: ${MONO}; font-weight: 400; margin-left: 10px`)}>{newEntries.length}</span></span>
                    <button type="button" className="v2-cap" title="Clear the New list; the rows stay in their sections" style={st(linkStyle)} onClick={() => page.clearNew()}>Clear</button>
                  </div>
                  {newEntries.map((entry) => (
                    <button key={entry.row.key} type="button" className="v2-new-item" data-new-marker={entry.row.key} title="Expand this row and go to it" onClick={() => revealNew(entry.row)} style={st('display: flex; gap: 12px; align-items: baseline; font-size: 12px')}>
                      <span style={st(`font-family: ${MONO}; width: 58px; flex-shrink: 0`)}>{displayId(entry.row)}</span>
                      <span className="v2-ell" style={st('flex: 1')}>{entry.row.title}</span>
                      <span className="v2-cap" style={st('flex-shrink: 0')}>{newStateText(stateCell(entry.row))}</span>
                    </button>
                  ))}
                </div>
              )}
              {!stateMode || viewGroups === null ? null : viewGroups.length === 0 ? (
                <div style={st('font-size: 12px; color: var(--v2-faint); padding: 14px 0')}>{absent !== null ? ABSENT_TEXT[absent] : chosenView === 'one-epic' && view.viewEpic === null ? 'Pick an epic.' : 'Nothing here.'}{absent === 'no-repo' ? <> <button type="button" className="v2-ghost" onClick={() => repoFilter.setFilter(ALL_REPOS)}>Show all repos</button></> : absent === null && !(chosenView === 'one-epic' && view.viewEpic === null) ? <> <button type="button" className="v2-ghost" onClick={() => chooseView(null)}>Back to the default view</button></> : null}</div>
              ) : viewGroups.map((group, index) => {
                const shown = moreGroups.has(group.key) ? group.entries : group.entries.slice(0, VIEW_GROUP_SHOWN)
                return (
                  <Fragment key={group.key}>
                    <div style={st(`display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em${index === 0 ? '' : '; margin-top: 20px'}`)}>
                      <span style={st('flex-grow: 1')}>{group.title.toUpperCase()}{index === 0 ? discussButton : null}<span style={st(`font-family: ${MONO}; font-weight: 400; margin-left: 10px`)}>{group.entries.length}</span></span>
                    </div>
                    {index === 0 ? <ColumnHeads /> : null}
                    {shown.map((entry) => <RowLine key={entry.row.key} entry={entry} section={viewRowSection(entry.row)} page={page} now={nowIso} rowLog={view.rowLog} expand={expand} />)}
                    {group.entries.length > VIEW_GROUP_SHOWN ? <button type="button" className="v2-cap" style={st(`${linkStyle}; margin-top: 8px`)} onClick={() => setMoreGroups((m) => { const next = new Set(m); if (!next.delete(group.key)) next.add(group.key); return next })}>{moreGroups.has(group.key) ? '‹ SHOW FEWER' : `SHOW ${group.entries.length - VIEW_GROUP_SHOWN} MORE ›`}</button> : null}
                  </Fragment>
                )
              })}
              {!stateMode ? (
                <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
                  <span style={st('flex-grow: 1')}><span role="heading" aria-level={2}>{view.view === 'flow' ? 'FLOW' : view.groupBy === 'epic' ? 'EPIC' : 'DEPS'}</span>{discussButton}</span>
                </div>
              ) : null}
              {view.view === 'flow' ? <FlowBoard repo={flowRepo} scope={flowScope} {...(loadLifecycle === undefined ? {} : { load: loadLifecycle })} /> : view.groupBy === 'epic' ? <EpicBody blocks={view.allBlocks} sort={view.sort} keep={keepRow} includeRepo={includeRepo} narrowed={narrowed} /> : view.groupBy === 'deps' ? <DepsBody rows={view.allBlocks.flatMap((b) => b.rows).filter(keepRow)} /> : null}
              {!stateMode || viewGroups !== null ? null : model.sections.filter((s) => solo === null || s.id === solo).map((section, index) => {
                const first = index === 0
                const merged = mergeSettledEntries(section.entries, settled, section.id)
                const cap = section.id === 'blocked' ? (allBlocked || solo === 'blocked' ? Infinity : BLOCKED_SHOWN) : solo === section.id ? Infinity : SHOW_OTHER
                const shown = merged.slice(0, cap)
                const total = stripped[section.id]
                return (
                  <Fragment key={section.id}>
                    {first ? (
                      <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
                        <span style={st('flex-grow: 1')}>{section.title.toUpperCase()}{discussButton}</span>
                        <span style={st(`font-family: ${MONO}; font-size: 18px; font-weight: 400; letter-spacing: 0`)} data-testid="v2-blocked-count">{page.rowsLoaded ? total : '–'}</span>
                        <button type="button" aria-label="Sort by age" title="Sort by age" onClick={() => setOldestFirst((o) => !o)} className="v2-cap" style={st('margin-left: 14px; border: 0; background: none; padding: 0; font: inherit; font-size: 10px; font-weight: 400; letter-spacing: 0.05em; cursor: pointer; color: var(--v2-faint)')}>{oldestFirst ? 'OLDEST FIRST ▾' : 'NEWEST FIRST ▾'}</button>
                      </div>
                    ) : (
                      <div style={st('display: flex; align-items: baseline; margin: 20px 0 4px')}>
                        <span style={st('font-weight: 600; letter-spacing: 0.04em; flex-grow: 1')}>{section.title.toUpperCase()}<span style={st(`font-family: ${MONO}; font-weight: 400; margin-left: 10px`)}>{total}</span></span>
                        <button type="button" className="v2-cap" style={st(linkStyle)} onClick={() => setSolo(solo === section.id ? null : section.id)}>{solo === section.id ? '‹ ALL SECTIONS' : 'SHOW ›'}</button>
                      </div>
                    )}
                    {first ? <ColumnHeads /> : null}
                    {shown.length === 0 ? <div style={st('font-size: 12px; color: var(--v2-faint); border-top: 1px solid var(--v2-hairline); padding: 14px 0')}>{section.entries.length === 0 && total > 0 ? <>No row matches the filter.{first ? <> <button type="button" className="v2-ghost" onClick={() => page.setFilter('')}>Clear filter</button></> : null}</> : <EmptyHint id={section.id} absent={absent} onShowAllRepos={first ? () => repoFilter.setFilter(ALL_REPOS) : null} />}</div> : shown.map((item, rowIndex) => <RowLine key={item.entry.row.key} entry={item.entry} section={section.id} rowIndex={rowIndex} settledLabel={item.settledLabel} onSettled={recordSettled} page={page} now={nowIso} rowLog={view.rowLog} expand={expand} />)}
                    {section.id === 'blocked' && solo === null ? (
                      <div style={st('display: flex; justify-content: space-between; border-top: 1px solid var(--v2-hairline); padding-top: 12px')}>
                        {section.entries.length > BLOCKED_SHOWN ? <button type="button" className="v2-cap" style={st(linkStyle)} onClick={() => setAllBlocked((a) => !a)}>{allBlocked ? '‹ SHOW FEWER' : `SHOW ${section.entries.length - BLOCKED_SHOWN} MORE ›`}</button> : <span />}
                        <span className="v2-cap">{`${shown.length} OF ${total}`}</span>
                      </div>
                    ) : section.entries.length > shown.length ? <div className="v2-cap" style={st('padding-top: 8px; border-top: 1px solid var(--v2-hairline)')}>{`${shown.length} OF ${section.entries.length}`}</div> : null}
                  </Fragment>
                )
              })}
              {stateMode && viewGroups === null && solo !== null ? <button type="button" className="v2-cap" style={st(`${linkStyle}; margin-top: 12px`)} onClick={() => setSolo(null)}>‹ BACK TO BLOCKED ON YOU</button> : null}
            </>
          )}
        </Panel>
        <div style={st('display: flex; flex-direction: column; gap: 24px')}>
          <RunningPanel running={page.rowsLoaded ? running : null} machines={machineCounts} onDiscuss={discuss} />
          <Panel id="sections" label="Sections" title="Sections" style={`${FRAME} padding: 22px 24px; position: relative`} onDiscuss={discuss}>
            {(discussButton) => (
              <>
                <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}><span style={st('flex-grow: 1')}>SECTIONS{discussButton}</span></div>
                <div style={st('display: grid; grid-template-columns: minmax(0, 1fr) auto; row-gap: 0; margin-top: 6px; font-size: 13px')}>
                  {(['blocked', 'running', 'ready'] as const).map((id, i) => {
                    const edge = i === 0 ? '' : '; border-top: 1px solid var(--v2-hairline)'
                    return (
                      <Fragment key={id}>
                        <span style={st(`padding: 7px 0${i === 0 ? '; font-weight: 600' : ''}${edge}`)}>{id === 'blocked' ? 'Blocked on you' : id === 'running' ? 'Running' : 'Ready to start'}</span>
                        <span style={st(`font-family: ${MONO}; padding: 7px 0${i === 0 ? '; font-weight: 700' : ''}${edge}`)}>{page.rowsLoaded ? stripped[id] : '–'}</span>
                      </Fragment>
                    )
                  })}
                </div>
              </>
            )}
          </Panel>
        </div>
      </div>
    </V2Frame>
    </StoryPathLoad.Provider>
  )
}

