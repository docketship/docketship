import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { ActionOp } from '../../core/model.js'
import { ownerName } from '../../core/owner.js'
import { highestAllowed, moveEpic, moveStories, nudge, violations, type BlockerMap, type RepoOrder } from '../../core/story-order.js'
import type { PageRow } from '../../core/page-rows-types.js'
import type { AttentionRow } from '../../core/attention.js'
import { loadAttention as loadAttentionRows, loadLiveBuild } from '../attention-api.js'
import { ACTION_UI } from '../action-ui.js'
import { errorText } from '../error-text.js'
import type { ActArgs, ActResponse, PageApi } from '../page-state.js'
import type { Storage } from '../project-select.js'
import type { OrderView, PriorityApi } from '../priority-types.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { useV2Band } from './bands.js'
import { BusyLabel, startThread, useBusy, type AskWhy } from './busy.js'
import { DASH, FRAME, MONO, MoreLinks, Panel, st, StatusLine, useHiddenNeeds, useV2Theme, V2Frame } from './frame.js'
import { Skeleton } from './skeleton.js'
import { StoryActions } from './priority-row-actions.js'
import { drawnEpics, EPICS_SHOWN, listedStories, numberOf, priorityV2Model, statusParts, type EpicLine, type PriorityV2Model, type StoryLine } from './priority-v2-model.js'
import { FRESH_MS, markReadsStale } from './read-cache.js'
import { useDismiss } from './use-dismiss.js'
import { readStoredOrders, storeOrders } from './use-orders.js'
import './priority-v2.css'

// docketship#5082 (reqts/v2-subpages.md, Priority): the redesigned Priority page at `/priority` (the former current page is retired). The markup and styles are the approved mockups'
// (`reqts/mockups/v2-subpages/priority.html`, `priority-dark.html`, `priority-select.html`). It reads and writes the same order service as the current page (`PriorityApi`), with the same blocker
// rule, drag (pointer events, so one code path serves a mouse and a touch screen) and Select moves.

/** How long a finger rests on a handle before a drag starts. */
const LONG_PRESS_MS = 400
/** How far a finger may move during the long press before the gesture counts as a scroll. */
const SLOP_PX = 8
/** Epics expanded when the page opens: the mockup opens the first four. */
const OPEN_EPICS = 4
/** Epics expanded when the page opens at 390: the phone mockup opens the first two. */
const OPEN_EPICS_PHONE = 2
const NEEDS_SHOWN = 3
const RULE = 'A story never ranks above an open story that blocks it.'

type DragKind = 'story' | 'epic'
interface Drag {
  kind: DragKind
  id: string
  /** The slot (index among the other items of its list) the item would take; null until the pointer first moves. */
  slot: number | null
  /** Why the item may not take `slot` (it would rank a story above its blocker); null when it may. The drop line draws red and the drop says why. */
  blocked: string | null
  /** A pointer drag or a keyboard pick-up. */
  by: 'pointer' | 'keyboard'
}

const GRIP = <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true"><circle cx="2.5" cy="3" r="1.2" /><circle cx="7.5" cy="3" r="1.2" /><circle cx="2.5" cy="7" r="1.2" /><circle cx="7.5" cy="7" r="1.2" /><circle cx="2.5" cy="11" r="1.2" /><circle cx="7.5" cy="11" r="1.2" /></svg>
const issueUrl = (ref: string): string => `https://github.com/${ref.slice(0, ref.lastIndexOf('#'))}/issues/${ref.slice(ref.lastIndexOf('#') + 1)}`

const EPIC_GRID = 'display: grid; grid-template-columns: 18px 26px 58px minmax(0, 1fr) 200px 64px 16px; column-gap: 10px; align-items: center; height: 56px'
const storyGrid = (selecting: boolean): string => `display: grid; grid-template-columns: ${selecting ? '22px ' : ''}18px 12px 54px minmax(0, 1fr) 170px 74px 18px; column-gap: 10px; align-items: center; height: 42px; border-top: 1px solid var(--v2-hairline); margin-left: 36px`

/** The hub's story rows by their `owner/repo#N` ref (`story:owner/repo#N` without the kind prefix), so a ranked story finds its actions. */
/** The hub's story rows by lowercased ref: the order's refs are lowercase (`acme/app#7`) and the hub keeps the repo's own case (`story:Acme/App#7`). */
const storyRowsByRef = (rows: readonly PageRow[]): Readonly<Record<string, PageRow>> => Object.fromEntries(rows.filter((row) => row.key.startsWith('story:')).map((row) => [row.key.slice('story:'.length).toLowerCase(), row]))

/** What a state dot means, in words for a screen reader and the tooltip. */
const stateWords = (state: StoryLine['state'], owner: string): string => ({ 'needs-you': `Waiting on ${owner}`, running: 'Running', 'in-review': 'In review', blocked: 'Blocked', ready: 'Ready to start', done: 'Done' })[state]

function Dot({ state }: { state: StoryLine['state'] }): JSX.Element {
  const fill = state === 'needs-you' ? 'background: var(--v2-amber-fill)' : state === 'running' ? 'background: var(--v2-text)' : state === 'in-review' ? 'border: 1.5px solid var(--v2-text)' : 'border: 1.5px solid var(--v2-faint)'
  const words = stateWords(state, ownerName())
  return <span className="v2-ps-dot" role="img" aria-label={words} title={words} style={st(`width: 8px; height: 8px; border-radius: 4px; display: inline-block; box-sizing: border-box; ${fill}`)} />
}

/** The AFTER chip of a blocked story: the blockers' numbers, and the blocking rule as a tooltip. Without blockers, the hub's note for a held story. */
function AfterCell({ story }: { story: StoryLine }): JSX.Element {
  const small = 'font-size: 10px; color: var(--v2-faint)'
  if (story.inCycle) return <span className="v2-ell v2-pri-after" title="This story and others block each other, so none has a limit from the others." style={st(`font-family: ${MONO}; ${small}`)}>CYCLE</span>
  const first = story.blockers[0]
  if (first === undefined) return story.note === null ? <span className="v2-pri-after" /> : <span className="v2-ell v2-pri-after" title={story.note} style={st(`font-family: ${MONO}; ${small}`)}>{story.note}</span>
  const list = story.blockers.map((b) => `#${b.number}`).join(', ')
  return (
    <span className="v2-after v2-pri-after" style={st('position: relative; min-width: 0')}>
      <a className="v2-ell v2-dotted" href={issueUrl(first.ref)} target="_blank" rel="noreferrer" style={st(`font-family: ${MONO}; ${small}`)}>{`AFTER ${list}`}</a>
      <span className="v2-tip" role="tooltip" style={st('right: -84px; top: calc(100% + 8px); width: 270px')}>
        <i style={st('right: 214px; top: -5px')} />
        <b style={st('font-weight: 600')}>{`#${story.number} waits on ${list}`}</b><br />
        {`${RULE} ${story.blockers.length === 1 ? `#${first.number} is still open` : 'Its blockers are still open'}, so this story cannot be moved above ${story.blockers.length === 1 ? 'it' : 'them'}.`}<br />
        <span className="v2-tip-sub">{`Click to open #${first.number}.`}</span>
      </span>
    </span>
  )
}

interface RankedProps {
  view: OrderView
  order: RepoOrder
  model: PriorityV2Model
  /** Sets this panel's unsaved order; null drops it, so the page's view shows. */
  setOrder: (next: RepoOrder | null) => void
  onSave: (order: RepoOrder) => Promise<string | null>
  discuss: (brief: string) => void
  longPressMs: number
  /** The hub's rows by ref, so each story shows the actions the hub presents for it; empty when the page has no row reads. */
  rows: Readonly<Record<string, PageRow>>
  /** The keys of the rows whose press is open. */
  inFlight: ReadonlySet<string>
  /** The page clock (ISO), for the Snooze choices. */
  now: string
  onAct: (row: PageRow, op: ActionOp, args?: ActArgs) => Promise<ActResponse>
}

/** The ranked-epics panel: the epics with their next stories, drag to reorder, and Select with the move actions. */
function RankedPanel({ view, order, model, setOrder, onSave, discuss, longPressMs, rows, inFlight, now, onAct }: RankedProps): JSX.Element {
  const [open, setOpen] = useState<Readonly<Record<string, boolean>>>({})
  const [allStories, setAllStories] = useState<ReadonlySet<string>>(new Set())
  const [allEpics, setAllEpics] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<readonly string[]>([])
  const [menu, setMenu] = useState(false)
  const menuRoot = useRef<HTMLSpanElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const band = useV2Band()
  const narrow = band === 'tablet' || band === 'phone'
  const openEpics = band === 'phone' ? OPEN_EPICS_PHONE : OPEN_EPICS
  const orderRef = useRef(order)
  orderRef.current = order
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  // Move above… closes on Escape and on a click outside it.
  useDismiss(menu, menuRoot, (reason) => {
    setMenu(false)
    if (reason === 'escape') menuButton.current?.focus()
  })

  const blockedBy: BlockerMap = useMemo(() => new Map(Object.entries(view.stories).filter(([, s]) => s.blockedBy.length > 0).map(([ref, s]) => [ref, s.blockedBy])), [view])

  /** A move is allowed when it creates no story ranked above its blocker; a violation the order already held does not stop it. */
  const refusal = (next: RepoOrder): string | null => {
    const held = new Set(violations(orderRef.current, blockedBy).map((v) => `${v.story}>${v.blocker}`))
    const fresh = violations(next, blockedBy).find((v) => !held.has(`${v.story}>${v.blocker}`))
    return fresh === undefined ? null : `${numberOf(fresh.story)} cannot rank above ${numberOf(fresh.blocker)}, which blocks it: its highest slot is ${highestAllowed(next, fresh.story, blockedBy)}.`
  }

  const move = useBusy()
  const [via, setVia] = useState<'top' | 'other' | 'drag'>('drag')
  const [announcement, setAnnouncement] = useState('')
  /** The saves this panel has sent and not yet seen answered, oldest first. One `move.run` drains them, so a second move while the first saves is queued, not dropped. */
  const saving = useRef<Promise<string | null>[]>([])
  const draining = useRef(false)

  const commit = async (next: RepoOrder, source: 'top' | 'other' | 'drag'): Promise<void> => {
    if (JSON.stringify(next.epics) === JSON.stringify(orderRef.current.epics)) return
    const refused = refusal(next)
    if (refused !== null) {
      setMessage(refused)
      return
    }
    setMessage(null)
    setOrder(next)
    setVia(source)
    saving.current.push(onSave(next))
    if (draining.current) return
    draining.current = true
    const saved: { problem: string | null } = { problem: null }
    await move.run(async () => {
      while (saving.current.length > 0) {
        const answer = await saving.current.shift()!
        saved.problem ??= answer
      }
      return saved.problem === null ? { ok: true } : { ok: false, message: saved.problem }
    })
    draining.current = false
    if (saved.problem !== null) {
      // The page holds the hub's order, or reloads it: drop this panel's unsaved order so the page's view shows.
      setOrder(null)
      setMessage(saved.problem)
    }
  }

  /** The order after dropping the dragged item at `slot` (the index among the other items of its list). */
  const dropped = (kind: DragKind, id: string, slot: number): RepoOrder => {
    const current = orderRef.current
    if (kind === 'epic') {
      // `slot` counts the drawn epics other than the dragged one; the stored order also holds epics with no open story.
      const before = drawnEpics(current).filter((e) => e.epic !== id)[slot]?.epic
      const others = current.epics.filter((e) => e.epic !== id)
      return moveEpic(current, id, before === undefined ? others.length : others.findIndex((e) => e.epic === before))
    }
    const epic = current.epics.find((e) => e.stories.includes(id))
    if (epic === undefined) return current
    const moving = selectedRef.current.includes(id) ? selectedRef.current.filter((s) => epic.stories.includes(s)) : [id]
    return moveStories(current, moving, { epic: epic.epic, index: slot })
  }

  const session = useRef<{ kind: DragKind; id: string; startY: number; timer: ReturnType<typeof setTimeout> | null; active: boolean; slot: number | null } | null>(null)

  /** The slot under `clientY` among the rendered items of the dragged item's list, without the moving ones. The slot may be one the blocker rule refuses: the drop then says so. */
  const slotAt = (kind: DragKind, id: string, clientY: number): number => {
    let others: HTMLElement[]
    if (kind === 'epic') {
      others = [...document.querySelectorAll<HTMLElement>('[data-epic]')].filter((el) => el.dataset.epic !== id)
    } else {
      const epic = orderRef.current.epics.find((e) => e.stories.includes(id))?.epic
      const moving = selectedRef.current.includes(id) ? selectedRef.current : [id]
      others = [...document.querySelectorAll<HTMLElement>('[data-story]')].filter((el) => el.dataset.inEpic === epic && !moving.includes(el.dataset.story ?? ''))
    }
    return others.filter((el) => {
      const rect = el.getBoundingClientRect()
      return (rect.top + rect.bottom) / 2 < clientY
    }).length
  }

  /** Window listeners that stay the same function across renders, so `stop` removes exactly the ones `begin` added; they call the latest render's handlers. */
  const latest = useRef({ onMove: (_event: PointerEvent): void => undefined, onUp: (): void => undefined, onKey: (_event: KeyboardEvent): void => undefined })
  const listeners = useRef({ move: (event: PointerEvent): void => latest.current.onMove(event), up: (): void => latest.current.onUp(), key: (event: KeyboardEvent): void => latest.current.onKey(event) })
  const stop = (): void => {
    const s = session.current
    if (s?.timer != null) clearTimeout(s.timer)
    session.current = null
    window.removeEventListener('pointermove', listeners.current.move)
    window.removeEventListener('pointerup', listeners.current.up)
    window.removeEventListener('pointercancel', listeners.current.up)
    window.removeEventListener('keydown', listeners.current.key)
  }
  latest.current.onMove = (event) => {
    const s = session.current
    if (s === null) return
    if (!s.active) {
      // A finger that moves before the long press ends is a scroll.
      if (Math.abs(event.clientY - s.startY) > SLOP_PX) stop()
      return
    }
    s.slot = slotAt(s.kind, s.id, event.clientY)
    setDrag({ kind: s.kind, id: s.id, slot: s.slot, blocked: refusal(dropped(s.kind, s.id, s.slot)), by: 'pointer' })
  }
  latest.current.onUp = () => {
    const s = session.current
    stop()
    setDrag(null)
    // A drop the blocker rule refuses reaches `commit`, which shows the refusal and stores nothing.
    if (s?.active === true && s.slot !== null) void commit(dropped(s.kind, s.id, s.slot), 'drag')
  }
  // Escape cancels a pointer drag: the item stays where it was and nothing is stored.
  latest.current.onKey = (event) => {
    if (event.key !== 'Escape' || session.current === null) return
    stop()
    setDrag(null)
    setAnnouncement('Move cancelled.')
  }
  useEffect(() => stop, [])

  const begin = (kind: DragKind, id: string, event: ReactPointerEvent): void => {
    if (event.button > 0) return
    stop()
    session.current = { kind, id, startY: event.clientY, timer: null, active: false, slot: null }
    window.addEventListener('pointermove', listeners.current.move)
    window.addEventListener('pointerup', listeners.current.up)
    window.addEventListener('pointercancel', listeners.current.up)
    window.addEventListener('keydown', listeners.current.key)
    const start = (): void => {
      if (session.current === null) return
      session.current.active = true
      session.current.timer = null
      setDrag({ kind, id, slot: null, blocked: null, by: 'pointer' })
    }
    if (event.pointerType === 'touch') session.current.timer = setTimeout(start, longPressMs)
    else start()
  }

  /** The ids of the list `id` sits in, and the ones that move with it. */
  const listOf = (kind: DragKind, id: string): { others: string[]; startSlot: number } => {
    const current = orderRef.current
    const list = kind === 'epic' ? drawnEpics(current).map((e) => e.epic) : (current.epics.find((e) => e.stories.includes(id))?.stories ?? [])
    const moving = kind === 'story' && selectedRef.current.includes(id) ? selectedRef.current : [id]
    const first = list.findIndex((x) => moving.includes(x))
    return { others: list.filter((x) => !moving.includes(x)), startSlot: list.slice(0, Math.max(first, 0)).filter((x) => !moving.includes(x)).length }
  }

  /**
   * The grip's keyboard: Space or Enter picks the item up, Up and Down move it one place, Space or Enter drops it, Escape cancels. Each step is
   * announced in the live region. The hidden stories and epics of the list open on pick-up, so every place the keys reach is on screen.
   */
  const keyboard = (kind: DragKind, id: string, label: string, event: ReactKeyboardEvent): void => {
    const key = event.key
    const held = drag?.by === 'keyboard' && drag.kind === kind && drag.id === id ? drag : null
    const { others, startSlot } = listOf(kind, id)
    const places = others.length + 1
    if (held === null) {
      if (key !== ' ' && key !== 'Enter') return
      event.preventDefault()
      stop()
      if (kind === 'epic') setAllEpics(true)
      else {
        const epic = orderRef.current.epics.find((e) => e.stories.includes(id))?.epic
        if (epic !== undefined) setAllStories((all) => new Set(all).add(epic))
      }
      setDrag({ kind, id, slot: startSlot, blocked: null, by: 'keyboard' })
      setAnnouncement(`Picked up ${label}, position ${startSlot + 1} of ${places}. Press Up or Down to move, Space to drop, Escape to cancel.`)
      return
    }
    const slot = held.slot ?? startSlot
    if (key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setDrag(null)
      setAnnouncement(`Move cancelled. ${label} stays at position ${startSlot + 1} of ${places}.`)
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      event.preventDefault()
      const to = Math.min(Math.max(slot + (key === 'ArrowUp' ? -1 : 1), 0), others.length)
      const blocked = refusal(dropped(kind, id, to))
      setDrag({ kind, id, slot: to, blocked, by: 'keyboard' })
      setAnnouncement(blocked ?? (to === slot ? `${label} is already ${to === 0 ? 'first' : 'last'}, position ${to + 1} of ${places}.` : `${label} moved to position ${to + 1} of ${places}.`))
    } else if (key === ' ' || key === 'Enter') {
      event.preventDefault()
      setDrag(null)
      setAnnouncement(held.blocked ?? (slot === startSlot ? `${label} stays at position ${slot + 1} of ${places}.` : `${label} dropped at position ${slot + 1} of ${places}.`))
      void commit(dropped(kind, id, slot), 'drag')
    }
  }
  /** Focus leaving a grip ends its keyboard move, so a half-made move never lingers behind another control. */
  const leaveGrip = (id: string): void => {
    if (drag?.by !== 'keyboard' || drag.id !== id) return
    setDrag(null)
    setAnnouncement('Move cancelled.')
  }

  const toggle = (ref: string): void => setSelected((held) => (held.includes(ref) ? held.filter((s) => s !== ref) : [...held, ref]))
  const leaveSelect = (): void => {
    setSelecting(false)
    setSelected([])
    setMenu(false)
  }
  const moveSelection = (to: 'top' | 'up' | 'down'): void => {
    const current = orderRef.current
    setMenu(false)
    void commit(to === 'top' ? current.epics.reduce((acc, e) => moveStories(acc, selected.filter((s) => e.stories.includes(s)), { epic: e.epic, index: 0 }), current) : nudge(current, selected, to === 'up' ? -1 : 1), to === 'top' ? 'top' : 'other')
  }
  /** Places the selection above `story`, in that story's epic. */
  const moveAbove = (story: StoryLine, epic: EpicLine): void => {
    setMenu(false)
    const rest = epic.stories.filter((s) => !selected.includes(s.ref))
    void commit(moveStories(orderRef.current, selected, { epic: epic.ref, index: rest.findIndex((s) => s.ref === story.ref) }), 'other')
  }

  const shownEpics = allEpics ? model.epics : model.epics.slice(0, EPICS_SHOWN)
  const selectedEpics = model.epics.filter((e) => e.stories.some((s) => selected.includes(s.ref)))

  return (
    <Panel id="ranked" label="Ranked epics" title="Priority" style={`${FRAME} padding: 22px 26px 12px; position: relative`} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
            <span style={st('flex-grow: 1')}>EPICS, BY RANK{bubble}</span>
            <span style={st(`font-family: ${MONO}; font-size: 18px; font-weight: 400; letter-spacing: 0`)}>{model.epics.length}<small style={st('font-size: 11px; color: var(--v2-faint)')}> EPICS</small></span>
          </div>
          <div data-testid="v2-priority-live" aria-live="assertive" className="v2-sr-only">{announcement}</div>
          <div className="v2-pri-controls" data-selecting={selecting ? '' : undefined} style={st('display: flex; align-items: center; gap: 10px; margin: 12px 0 10px; min-height: 30px')}>
            {selecting ? (
              <>
                <span style={st('font: inherit; font-size: 12px; border: 1px solid var(--v2-text); border-radius: 999px; padding: 5px 12px; white-space: nowrap; background: var(--v2-text); color: var(--v2-on-fill); font-weight: 600; display: inline-block')}>{`${selected.length} SELECTED`}</span>
                <button type="button" className="v2-pill" aria-label="Move to top" disabled={selected.length === 0 || move.phase === 'busy'} aria-busy={move.phase === 'busy' && via === 'top' ? 'true' : undefined} title="Put the selected stories first in their epic" onClick={() => moveSelection('top')}><BusyLabel phase={via === 'top' ? move.phase : 'idle'} busyText="MOVING…" doneText="MOVED">MOVE TO TOP</BusyLabel></button>
                <span ref={menuRoot} style={st('position: relative; display: inline-block')}>
                  <button ref={menuButton} type="button" className="v2-ghost" aria-label="Move above…" aria-haspopup="menu" aria-expanded={menu} disabled={selected.length === 0 || move.phase === 'busy'} aria-busy={move.phase === 'busy' && via === 'other' ? 'true' : undefined} title="Move the selected stories up or down, or above a story of their epic" onClick={() => setMenu((m) => !m)}><BusyLabel phase={via === 'other' ? move.phase : 'idle'} busyText="MOVING…" doneText="MOVED">MOVE ABOVE…</BusyLabel></button>
                  {menu ? (
                    <div role="menu" aria-label="Move above" className="v2-menu">
                      <button type="button" role="menuitem" onClick={() => moveSelection('up')}>Up one place</button>
                      <button type="button" role="menuitem" onClick={() => moveSelection('down')}>Down one place</button>
                      {selectedEpics.map((epic) => epic.stories.filter((s) => !selected.includes(s.ref)).map((s) => <button key={s.ref} type="button" role="menuitem" title={s.title} onClick={() => moveAbove(s, epic)}>{`Above #${s.number} ${s.title}`}</button>))}
                    </div>
                  ) : null}
                </span>
                <button type="button" className="v2-ghost" aria-label="Cancel" style={st('border-color: var(--v2-hairline); color: var(--v2-muted)')} onClick={leaveSelect}>CANCEL</button>
                <span className="v2-cap" style={st('margin-left: 6px')}>Blocked stories stay below their blocker. A story stays in its epic; change its parent on GitHub to move it.</span>
              </>
            ) : (
              <>
                <button type="button" className="v2-ghost v2-pri-select" aria-label="Select" title="Pick several stories, then move them together" onClick={() => setSelecting(true)}>SELECT</button>
                <span className="v2-cap v2-pri-hint" style={st('letter-spacing: 0.04em')}>DRAG ⠿ TO REORDER · SELECT TO MOVE SEVERAL · <span className="v2-dotted" title={`${RULE} A blocked story shows AFTER and the blocker's id.`}>A STORY NEVER RANKS ABOVE AN OPEN STORY THAT BLOCKS IT</span></span>
              </>
            )}
            <span className="v2-cap v2-pri-saving" aria-live="polite" style={st('margin-left: auto')}>{move.phase === 'busy' ? 'Saving order…' : move.phase === 'done' ? 'Order saved ✓' : ''}</span>
          </div>
          {message === null ? null : <p role="alert" style={st('margin: 0 0 8px; font-size: 12px; color: var(--v2-red-text)')}>{message}</p>}
          {shownEpics.map((epic, index) => {
            const expanded = open[epic.ref] ?? epic.rank <= openEpics
            const every = allStories.has(epic.ref)
            const shown = every ? epic.stories : epic.stories.slice(0, listedStories(epic.stories.length))
            const hidden = epic.stories.length - shown.length
            const moving = drag?.kind === 'story' ? (selected.includes(drag.id) ? selected : [drag.id]) : []
            const others = shown.filter((s) => !moving.includes(s.ref))
            const lineBefore = drag?.kind === 'story' && drag.slot !== null && epic.stories.some((s) => s.ref === drag.id) ? (others[drag.slot]?.ref ?? null) : undefined
            const epicLine = drag?.kind === 'epic' && drag.slot !== null && model.epics.filter((o) => o.ref !== drag.id)[drag.slot]?.ref === epic.ref
            const blockedDrop = drag?.blocked != null
            const line = <div data-drop-line data-blocked={blockedDrop ? '' : undefined} aria-hidden style={st(`height: 2px; background: ${blockedDrop ? 'var(--v2-red-text)' : 'var(--v2-text)'}`)} />
            return (
              <div key={epic.ref} data-epic={epic.ref} style={drag?.kind === 'epic' && drag.id === epic.ref ? st('opacity: 0.4') : undefined}>
                {epicLine ? line : null}
                <div className="v2-pri-epic" style={st(`${EPIC_GRID}; border-top: ${index === 0 ? '0' : '1px solid var(--v2-hairline)'}; cursor: pointer`)} onClick={(e) => { if ((e.target as Element).closest('button, a') === null) setOpen((held) => ({ ...held, [epic.ref]: !expanded })) }}>
                  <button type="button" className="v2-grip v2-pe-grip" aria-label={`Drag epic ${epic.name}`} aria-pressed={drag?.by === 'keyboard' && drag.id === epic.ref} title="Drag to reorder this epic, or press Space and use the arrow keys" onPointerDown={(ev) => begin('epic', epic.ref, ev)} onKeyDown={(ev) => keyboard('epic', epic.ref, epic.name, ev)} onBlur={() => leaveGrip(epic.ref)}>{GRIP}</button>
                  <span className="v2-pe-rank" style={st(`font-family: ${MONO}; font-size: 11px; color: var(--v2-faint)`)}>{epic.rank}</span>
                  <span className="v2-pe-pct" style={st(`font-family: ${MONO}; font-size: 20px; line-height: 24px${epic.nearlyDone ? '; font-weight: 700' : ''}`)}>{epic.percent}<small style={st('font-size: 11px; color: var(--v2-faint)')}>%</small></span>
                  <a className="v2-ell v2-pe-name" data-rank={epic.rank} href={epic.url} target="_blank" rel="noreferrer" title={epic.name} style={st('font-weight: 600; font-size: 14px')}>{epic.name}</a>
                  <span className="v2-pe-bar" title={epic.barTitle}>
                    <span style={st('display: block; position: relative; height: 6px; border-radius: 3px; background: var(--v2-track)')}>
                      <span style={st(`position: absolute; left: 0; top: 0; bottom: 0; width: ${epic.inkPct}%; border-radius: 3px 0 0 3px; background: var(--v2-text)`)} />
                      {epic.amberPct === 0 ? null : <span style={st(`position: absolute; left: ${epic.inkPct}%; top: 0; bottom: 0; width: ${epic.amberPct}%; background: var(--v2-amber-fill)`)} />}
                    </span>
                  </span>
                  <span className="v2-pe-count" style={st(`font-family: ${MONO}; font-size: 11px; color: var(--v2-muted); text-align: right`)}>{`${epic.open} LEFT`}</span>
                  <button type="button" className="v2-pe-chev" aria-expanded={expanded} aria-label={`${expanded ? 'Collapse' : 'Expand'} ${epic.name}`} onClick={() => setOpen((held) => ({ ...held, [epic.ref]: !expanded }))} style={st('font: inherit; font-size: 10px; color: var(--v2-muted); background: none; border: 0; padding: 0')}>{narrow ? (expanded ? '⌄' : '›') : (expanded ? '▾' : '▸')}</button>
                </div>
                {expanded ? (
                  <>
                    {shown.map((story) => {
                      const on = selected.includes(story.ref)
                      const hubRow = rows[story.ref.toLowerCase()]
                      return (
                        <Fragment key={story.ref}>
                          {lineBefore === story.ref ? line : null}
                          <div className="v2-pri-story" data-selecting={selecting ? '' : undefined} data-story={story.ref} data-in-epic={epic.ref} style={st(`${storyGrid(selecting)}${on ? '; background: var(--v2-hover); border-radius: 6px' : ''}${moving.includes(story.ref) ? '; opacity: 0.4' : ''}`)}>
                            {selecting ? (
                              <span className="v2-ps-check" style={st(`width: 14px; height: 14px; border: 1.5px solid var(--v2-text); border-radius: 3px; display: inline-block; position: relative; box-sizing: border-box${on ? '; background: var(--v2-text)' : ''}`)}>
                                <input type="checkbox" aria-label={`Select #${story.number}`} checked={on} onChange={() => toggle(story.ref)} style={st('position: absolute; inset: -2px; width: 16px; height: 16px; margin: 0; opacity: 0; cursor: pointer')} />
                                {on ? <svg width="10" height="10" viewBox="0 0 10 10" style={st('position: absolute; left: 0.5px; top: 0.5px')} fill="none" stroke="var(--v2-on-fill)" strokeWidth="1.8" aria-hidden="true"><path d="M1.5 5.2l2.4 2.3L8.5 2.5" /></svg> : null}
                              </span>
                            ) : null}
                            <button type="button" className="v2-grip v2-ps-grip" aria-label={`Drag #${story.number}`} aria-pressed={drag?.by === 'keyboard' && drag.id === story.ref} title="Drag to reorder this story, or press Space and use the arrow keys" onPointerDown={(ev) => begin('story', story.ref, ev)} onKeyDown={(ev) => keyboard('story', story.ref, `#${story.number}`, ev)} onBlur={() => leaveGrip(story.ref)}>{GRIP}</button>
                            <Dot state={story.state} />
                            <span className="v2-ps-num" style={st(`font-family: ${MONO}; font-size: 12px; color: var(--v2-muted)`)}>{`#${story.number}`}</span>
                            <a className="v2-ell v2-ps-title" href={story.url} target="_blank" rel="noreferrer" title={story.title} style={st('font-size: 13px')}>{story.title}</a>
                            <AfterCell story={story} />
                            <span className="v2-ps-tag" title={story.state === 'needs-you' ? `Waiting on ${ownerName()}` : undefined} style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; text-align: right; color: ${story.state === 'needs-you' ? 'var(--v2-amber-text)' : 'var(--v2-faint)'}`)}>{story.state === 'needs-you' ? 'NEEDS YOU' : story.kind}</span>
                            <span className="v2-ps-more">{hubRow === undefined ? null : <StoryActions row={hubRow} inFlight={inFlight.has(hubRow.key)} now={now} onAct={onAct} />}</span>
                          </div>
                        </Fragment>
                      )
                    })}
                    {lineBefore === null ? line : null}
                    {hidden > 0 ? (
                      <div style={st('margin-left: 36px; height: 34px; border-top: 1px solid var(--v2-hairline); display: flex; align-items: center')}>
                        <button type="button" className="v2-cap" onClick={() => setAllStories((held) => new Set(held).add(epic.ref))} style={st('letter-spacing: 0.04em; background: none; border: 0; padding: 0; font: inherit; font-size: 10px; cursor: pointer; color: var(--v2-faint)')}>{`${hidden} MORE ${hidden === 1 ? 'STORY' : 'STORIES'} ›`}</button>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            )
          })}
          {drag?.kind === 'epic' && drag.slot !== null && drag.slot === shownEpics.filter((o) => o.ref !== drag.id).length ? <div data-drop-line data-blocked={drag.blocked === null ? undefined : ''} aria-hidden style={st(`height: 2px; background: ${drag.blocked === null ? 'var(--v2-text)' : 'var(--v2-red-text)'}`)} /> : null}
          {model.epics.length > EPICS_SHOWN ? (
            <div style={st('display: flex; justify-content: space-between; border-top: 1px solid var(--v2-hairline); padding: 12px 0 8px')}>
              <button type="button" className="v2-cap" onClick={() => setAllEpics((a) => !a)} style={st('letter-spacing: 0.04em; background: none; border: 0; padding: 0; font: inherit; font-size: 10px; cursor: pointer; color: var(--v2-faint)')}>{allEpics ? '‹ SHOW FEWER' : `${band === 'phone' ? 'SHOW ' : ''}${model.epics.length - EPICS_SHOWN} MORE EPICS ›`}</button>
              <span className="v2-cap">{allEpics ? `RANKS 1 TO ${model.epics.length}` : `RANKS ${EPICS_SHOWN + 1} TO ${model.epics.length}`}</span>
            </div>
          ) : null}
        </>
      )}
    </Panel>
  )
}

export interface PriorityV2Props {
  api: PriorityApi
  askWhy: AskWhy
  /** `?repo=owner/repo`; null opens the first repo in view. */
  initialRepo: string | null
  /** The prefs storage for the theme choice. Default: the browser's. */
  storage?: Storage
  /** How long a finger rests on a handle before a drag starts. */
  longPressMs?: number
  /** The hub's row reads and presses: they fill each story's ⋯ with the actions the hub presents for that row. Absent (a page with no hub): no ⋯. */
  rows?: Pick<PageApi, 'loadRows' | 'act'>
  /** The page clock (ISO), for the Snooze choices. Default: the browser's. */
  now?: () => string
  /** `GET /api/build` for the MORE menu foot. Default: the hub's. */
  loadBuild?: () => Promise<string | null>
  /** The rows that wait on the owner, for the repo filter's hidden-needs count. Default: the hub's. */
  loadAttention?: () => Promise<AttentionRow[]>
}

/** The orders are read again this often in the background. */
const POLL_MS = 60_000
/** A save reads the order again first when the page's read is older than this. */
const SAVE_FRESH_MS = 30_000
/** How long "done" stays on screen after a press on a story landed. */
const CUE_MS = 3_000
/** The DOM id of a repo's tab, which the tab panel names as its label. */
const tabId = (repo: string): string => `v2-pri-tab-${repo.replace(/[^a-z0-9]/gi, '-')}`

export function PriorityV2({ api, askWhy, initialRepo, storage, longPressMs = LONG_PRESS_MS, rows: hub, now, loadBuild = loadLiveBuild, loadAttention = loadAttentionRows }: PriorityV2Props): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const hiddenNeeds = useHiddenNeeds(loadAttention, repoFilter.includes)
  // reqts/page-read-cache.md: the orders of the last read draw at once (the home reads the same ones); a press or a save clears them.
  const [cachedAtOpen] = useState(() => readStoredOrders())
  const [repos, setRepos] = useState<string[]>(() => [...(cachedAtOpen?.repos ?? [])])
  /** The repo list has been read (or came from the cache), so an empty list means no repos rather than "not yet". */
  const [reposLoaded, setReposLoaded] = useState(cachedAtOpen !== undefined)
  const [repo, setRepo] = useState<string | null>(initialRepo)
  const [views, setViews] = useState<Readonly<Record<string, OrderView>>>(() => cachedAtOpen?.views ?? {})
  /** The views as of this instant: the state lags a render behind, and a queued save needs the version the save before it returned. */
  const viewsRef = useRef(views)
  /** The order this page holds ahead of the hub while a move is saving; null shows the view's own order. */
  const [draft, setDraft] = useState<RepoOrder | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Each repo's failed read, so one repo's error stays on its own tab. */
  const [repoErrors, setRepoErrors] = useState<Readonly<Record<string, string>>>({})
  const [note, setNote] = useState<ReactNode>(null)
  const [hubRows, setHubRows] = useState<Readonly<Record<string, PageRow>>>({})
  const [rowsError, setRowsError] = useState<string | null>(null)
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(new Set())
  /** What the last press on a story did: "Working on #11…", then "Unblock done for #11 ✓" for a few seconds. */
  const [cue, setCue] = useState('')
  const cueTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clock = now ?? ((): string => new Date(browserNow()).toISOString())
  useEffect(() => () => {
    if (cueTimer.current !== null) clearTimeout(cueTimer.current)
  }, [])

  const discuss = useCallback((brief: string) => startThread(askWhy, brief, setNote), [askWhy])

  const putView = useCallback((r: string, next: OrderView): void => {
    viewsRef.current = { ...viewsRef.current, [r]: next }
    setViews(viewsRef.current)
    setRepoErrors((held) => {
      if (held[r] === undefined) return held
      const { [r]: _gone, ...rest } = held
      return rest
    })
  }, [])

  // Each repo's reads are numbered. A read counts only while it is the newest one for its repo and no save has been confirmed since it began, so a read that
  // started before a confirmed save can never put the older order back. A read asked for while another is out for the same repo shares it.
  const gens = useRef<Record<string, number>>({})
  const reading = useRef(new Map<string, { gen: number; promise: Promise<OrderView> }>())
  const loadRepo = useCallback((r: string, how: { fresh?: boolean; poll?: boolean } = {}): Promise<OrderView> => {
    const out = reading.current.get(r)
    if (how.fresh !== true && out !== undefined && out.gen === (gens.current[r] ?? 0)) return out.promise
    const gen = (gens.current[r] = (gens.current[r] ?? 0) + 1)
    const promise = api.load(r).then(
      (next) => {
        const held = viewsRef.current[r]
        if (gens.current[r] !== gen) return held ?? next
        // A poll that finds the version already on screen keeps the view, so it does not redraw an order mid-drag.
        if (how.poll === true && held?.order.version === next.order.version) return held
        putView(r, next)
        return next
      },
      (e: unknown) => {
        if (gens.current[r] === gen) setRepoErrors((held) => ({ ...held, [r]: errorText(e) }))
        throw e
      },
    )
    reading.current.set(r, { gen, promise })
    const done = (): void => {
      if (reading.current.get(r)?.promise === promise) reading.current.delete(r)
    }
    promise.then(done, done)
    return promise
  }, [api, putView])

  // The story rows, for their ⋯ menus. They are read again after every press lands, since a press moves the row on: the hub's stream is
  // the Rows page's; this page takes one read and one after each press. A failed read says so, with a Retry, instead of hiding every ⋯.
  const readRows = useCallback(async (): Promise<void> => {
    if (hub === undefined) return
    try {
      const answered = await hub.loadRows()
      setHubRows(storyRowsByRef(answered.rows))
      setRowsError(null)
    } catch (e) {
      setRowsError(errorText(e))
    }
  }, [hub])
  useEffect(() => {
    void readRows()
  }, [readRows])

  /** Presses one of a row's actions and, once the row and the order it may have changed are read back, answers: the menu waits for that read before it closes. */
  const actOnRow = async (row: PageRow, op: ActionOp, args?: ActArgs): Promise<ActResponse> => {
    if (hub === undefined) return { ok: false, status: 0, message: 'this page has no hub to press' }
    if (cueTimer.current !== null) clearTimeout(cueTimer.current)
    setInFlight((held) => new Set(held).add(row.key))
    setCue(`Working on #${row.number}…`)
    try {
      const answer = await hub.act(row.key, op, args)
      if (!answer.ok) {
        setCue('')
        return answer
      }
      markReadsStale()
      await Promise.all([readRows(), repo === null ? undefined : loadRepo(repo, { fresh: true }).catch(() => undefined)])
      setCue(`${ACTION_UI[op].label} done for #${row.number} ✓`)
      cueTimer.current = setTimeout(() => setCue(''), CUE_MS)
      return answer
    } catch (e) {
      setCue('')
      throw e
    } finally {
      setInFlight((held) => {
        const next = new Set(held)
        next.delete(row.key)
        return next
      })
    }
  }

  // The repos, then every repo's order (the tabs show each repo's open stories); the repo on screen is `?repo=`, else the first repo in view.
  // A young cached answer draws without a read on open; every 60 s the orders are read again in the background (like the home's poll).
  const readAt = useRef(0)
  useEffect(() => {
    let live = true
    const readAll = async (): Promise<void> => {
      const list = await api.repos()
      if (!live) return
      setRepos(list)
      setReposLoaded(true)
      setRepo((held) => held ?? list.find(repoFilter.includes) ?? list[0] ?? null)
      const answered = await Promise.all(list.map((r) => loadRepo(r, { poll: true }).then(() => true, () => false)))
      if (!live) return
      const at = browserNow()
      // A repo whose read failed is not fresh, so a save to it still reads first: the read time moves only when every repo answered.
      if (answered.every(Boolean)) readAt.current = at
      storeOrders(list, Object.fromEntries(list.flatMap((r) => (viewsRef.current[r] === undefined ? [] : [[r, viewsRef.current[r]] as const]))), at)
    }
    const cached = readStoredOrders()
    if (cached !== undefined && browserNow() - cached.asOf < FRESH_MS) {
      readAt.current = cached.asOf
      setRepo((held) => held ?? cached.repos.find(repoFilter.includes) ?? cached.repos[0] ?? null)
    } else {
      void readAll().catch((e: unknown) => live && setError(errorText(e)))
    }
    const timer = setInterval(() => void readAll().catch(() => undefined), POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [api, loadRepo])

  // A repo with no view yet is read when its tab opens; a repo whose read failed waits for its Retry.
  const view = repo === null ? null : (views[repo] ?? null)
  const repoError = repo === null ? undefined : repoErrors[repo]
  useEffect(() => {
    // `views` state lags a render behind `viewsRef.current`: if `readAll`'s `loadRepo(repo)` settled before this passive effect ran, `viewsRef.current[repo]` is already set.
    if (repo === null || views[repo] !== undefined || viewsRef.current[repo] !== undefined || repos.length === 0 || repoErrors[repo] !== undefined) return
    void loadRepo(repo).catch(() => undefined)
  }, [loadRepo, repo, repos, views, repoErrors])

  // The saves of this page run one after another. `writes` counts the ones sent and not yet answered: the view's order replaces the page's unsaved order only
  // when none is open, so an order moved while a save runs does not snap back to the order that save returned.
  const writes = useRef(0)
  const tail = useRef<Promise<unknown>>(Promise.resolve())
  /** The failure of the save that broke the queue: the saves behind it were built on its order, so they are not sent. */
  const broken = useRef<string | null>(null)
  useEffect(() => {
    if (writes.current === 0) setDraft(null)
  }, [view, repo])

  const write = async (r: string, next: RepoOrder, behindAnother: boolean): Promise<string | null> => {
    if (broken.current !== null) return broken.current
    const failed = (message: string): string => {
      broken.current = message
      return message
    }
    try {
      // A move made while an earlier save ran is built on the order that save stored, so it goes out on the version that save returned.
      const order = behindAnother ? { ...next, version: viewsRef.current[r]?.order.version ?? next.version } : next
      // Orders read more than 30 s ago may have moved on: the save builds on the hub's current order, or reloads it when its version differs.
      if (browserNow() - readAt.current > SAVE_FRESH_MS) {
        const fresh = await loadRepo(r, { fresh: true })
        readAt.current = browserNow()
        if (fresh.order.version !== order.version) return failed('the order changed since this page read it; it is reloaded, try again')
      }
      const saved = await api.save(r, order)
      markReadsStale()
      // Reads that began before this save are older than the order it stored.
      gens.current[r] = (gens.current[r] ?? 0) + 1
      putView(r, saved)
      return null
    } catch (e) {
      void loadRepo(r, { fresh: true }).catch(() => undefined)
      return failed(errorText(e))
    }
  }

  /** Stores the order; the answer is null once it is stored, else the reason. A stale version or a refused move reloads the hub's order and answers its message. */
  const save = (next: RepoOrder): Promise<string | null> => {
    if (repo === null) return Promise.resolve('no repo is chosen')
    const behindAnother = writes.current > 0
    writes.current += 1
    const run = tail.current.then(() => write(repo, next, behindAnother))
    tail.current = run
    return run.finally(() => {
      writes.current -= 1
      if (writes.current === 0) broken.current = null
    })
  }

  const order = view === null ? null : draft !== null && draft.repo === view.order.repo ? draft : view.order

  const owner = ownerName()
  const model = useMemo(() => (view === null || order === null ? null : priorityV2Model(view, order, owner)), [view, order, owner])
  // docketship#5472: the three panels draw skeleton blocks until the order answers, a read fails, or the hub lists no repo to rank.
  const loadingOrder = model === null && error === null && repoError === undefined && !(repos.length === 0 && reposLoaded)
  // The owner's repo choice (2026-11-13): the tabs offer only the repos in view; the repo on screen stays until the owner picks another.
  const tabs = repos.filter((r) => repoFilter.includes(r) || r === repo)
  const count = (r: string): string => (views[r] === undefined ? DASH : String(Object.keys(views[r].stories).length))
  const parts = model === null ? null : statusParts(model)
  /** Left and Right (and Home and End) move between the repo tabs and select the one they reach. */
  const arrowTab = (event: ReactKeyboardEvent, from: string): void => {
    const at = tabs.indexOf(from)
    const to = event.key === 'ArrowRight' ? at + 1 : event.key === 'ArrowLeft' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null
    if (to === null || tabs.length === 0) return
    event.preventDefault()
    const next = tabs[(to + tabs.length) % tabs.length]!
    setRepo(next)
    document.getElementById(tabId(next))?.focus()
  }

  return (
    <V2Frame
      active="priority"
      variant="sub"
      choice={choice}
      onPick={pick}
      knownRepos={repos}
      repoFilter={repoFilter}
      loadBuild={loadBuild}
      hiddenNeeds={hiddenNeeds}
      moreMenu={<MoreLinks active="priority" />}
    >
      <StatusLine state="RANKED" red={false} lead="RANKED">
        {parts === null ? DASH : (
          <>
            {`${parts.epics} · ${parts.stories} · `}
            <span className="v2-dotted" title="Autostart starts the highest-ranked ready story when a slot opens.">{parts.next === null ? 'autostart has no ready story' : <>{'autostart takes '}<b style={st('color: var(--v2-text); font-weight: 600')}>{`#${parts.next}`}</b>{' next'}</>}</span>
            {parts.waiting === null ? null : <>{' · '}<span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`${parts.waiting} you`}</span></>}
          </>
        )}
      </StatusLine>
      {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}
      {error === null ? null : <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{error}</p>}
      <p aria-live="polite" data-testid="v2-priority-cue" style={st(`margin: ${cue === '' ? '0' : '-12px 0 0'}; font-size: 11px; color: var(--v2-faint)`)}>{cue}</p>
      {rowsError === null ? null : (
        <div style={st('display: flex; align-items: baseline; gap: 12px')}>
          <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{`Story actions did not load: ${rowsError}. The ⋯ menus are hidden until they do.`}</p>
          <button type="button" className="v2-ghost" onClick={() => void readRows()}>Retry loading story actions</button>
        </div>
      )}

      <div role="tablist" aria-label="Repos" className="v2-pri-tabs" style={st('display: flex; gap: 22px; align-items: baseline; font-size: 12px; color: var(--v2-muted); border-bottom: 1px solid var(--v2-hairline); padding-bottom: 10px; margin-top: -6px')}>
        <span className="v2-cap" style={st('letter-spacing: 0.05em; margin-right: 4px')}>REPO</span>
        {tabs.map((r) => (
          <button key={r} id={tabId(r)} type="button" role="tab" className="v2-tab" title={r} aria-selected={r === repo} aria-controls="v2-pri-panel" tabIndex={r === repo ? 0 : -1} onClick={() => setRepo(r)} onKeyDown={(ev) => arrowTab(ev, r)}>
            {`${r.slice(r.lastIndexOf('/') + 1)} `}<span style={st(`font-family: ${MONO}${r === repo ? '; font-weight: 700' : ''}`)}>{count(r)}</span>
          </button>
        ))}
        <span style={st('flex-grow: 1')} />
        <span className="v2-cap v2-pri-allrepos" title="The hub ranks each repo on its own, so there is no one ranking across repos.">One ranking per repo</span>
      </div>

      {repo === null || repoError === undefined ? null : (
        <div style={st('display: flex; align-items: baseline; gap: 12px')}>
          <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{`The order of ${repo} was not read: ${repoError}`}</p>
          <button type="button" className="v2-ghost" onClick={() => void loadRepo(repo, { fresh: true }).catch(() => undefined)}>Retry</button>
        </div>
      )}

      <div id="v2-pri-panel" role="tabpanel" aria-labelledby={repo === null ? undefined : tabId(repo)} className="v2-pri-main" style={st('display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 24px 28px; align-items: start')}>
        {model === null || view === null || order === null ? (
          <Panel id="ranked" label="Ranked epics" title="Priority" style={`${FRAME} padding: 22px 26px 12px; position: relative`} loading={loadingOrder} onDiscuss={discuss}>
            {(bubble) => (
              <>
                <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}><span style={st('flex-grow: 1')}>EPICS, BY RANK{bubble}</span></div>
                {repos.length === 0 && reposLoaded && error === null ? (
                  <p style={st('font-size: 12px; color: var(--v2-muted)')}>No repos to rank yet. Add a repo in <a href="/settings">Settings</a>, then reload this page.</p>
                ) : (
                  loadingOrder ? <Skeleton label="ranked epics" rows={4} rowHeight={56} gap={12} style={st('margin-top: 14px')} /> : <p style={st('font-size: 12px; color: var(--v2-faint)')}>{DASH}</p>
                )}
              </>
            )}
          </Panel>
        ) : model.epics.length === 0 ? (
          <Panel id="ranked" label="Ranked epics" title="Priority" style={`${FRAME} padding: 22px 26px 12px; position: relative`} onDiscuss={discuss}>
            {(bubble) => (
              <>
                <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}><span style={st('flex-grow: 1')}>EPICS, BY RANK{bubble}</span></div>
                <p style={st('font-size: 12px; color: var(--v2-faint)')}>No open epics with open stories.</p>
              </>
            )}
          </Panel>
        ) : (
          <RankedPanel key={repo} view={view} order={order} model={model} setOrder={setDraft} onSave={save} discuss={discuss} longPressMs={longPressMs} rows={hubRows} inFlight={inFlight} now={clock()} onAct={actOnRow} />
        )}
        <div className="v2-pri-rail" style={st('display: flex; flex-direction: column; gap: 24px')}>
          <Panel id="starts-next" label="Autostart queue" title="Starts next" style={`${FRAME} padding: 22px 24px; position: relative`} loading={loadingOrder} onDiscuss={discuss}>
            {(bubble) => (
              <>
                <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
                  <span style={st('flex-grow: 1')}>STARTS NEXT{bubble}</span>
                  <span style={st('font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); font-weight: 400')}>READY, BY RANK</span>
                </div>
                <div style={st('margin-top: 8px')}>
                  {model === null ? (loadingOrder ? <Skeleton label="starts next" rows={3} rowHeight={34} gap={16} /> : <div style={st('font-size: 12px; color: var(--v2-faint); padding: 8px 0')}>{DASH}</div>) : model.startsNext.length === 0 ? <div style={st('font-size: 12px; color: var(--v2-faint); padding: 8px 0')}>No story is ready to start.</div> : model.startsNext.map((s, i) => (
                    <div key={s.ref} style={st(`padding: 8px 0; border-top: ${i === 0 ? '0' : '1px solid var(--v2-hairline)'}`)}>
                      <div style={st('display: flex; gap: 8px; min-width: 0')}>
                        <span style={st(`font-family: ${MONO}; font-size: 12px; color: var(--v2-muted)`)}>{`#${s.number}`}</span>
                        <a className="v2-ell" href={s.url} target="_blank" rel="noreferrer" title={s.title} style={st(`font-weight: ${i === 0 ? 600 : 400}`)}>{s.title}</a>
                      </div>
                      <div className="v2-cap v2-ell" style={st('margin-top: 2px')}>{`${s.epicName.toUpperCase()} · RANK ${s.rank}`}</div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </Panel>
          <Panel id="needs-you" label="Needs you" title="Needs you" style={`${FRAME} padding: 22px 24px; position: relative`} loading={loadingOrder} onDiscuss={discuss}>
            {(bubble) => (
              <>
                <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
                  <span style={st('flex-grow: 1')}>NEEDS YOU{bubble}</span>
                  <span style={st(`font-family: ${MONO}; font-size: 18px; font-weight: 400; letter-spacing: 0${model !== null && model.needs.length > 0 ? '; color: var(--v2-amber-text)' : ''}`)}>{model === null ? DASH : model.needs.length}</span>
                </div>
                <div style={st('margin-top: 8px')}>
                  {model === null ? (loadingOrder ? <Skeleton label="needs you" rows={3} rowHeight={18} gap={16} /> : null) : model.needs.length === 0 ? <div style={st('font-size: 12px; color: var(--v2-faint); padding: 8px 0')}>{`Nothing waits on ${owner}.`}</div> : model.needs.slice(0, NEEDS_SHOWN).map((n, i) => (
                    <div key={n.ref} title={n.closes === null ? n.title : `Answering it closes ${n.closes}.`} style={st(`display: flex; justify-content: space-between; gap: 8px; padding: 8px 0; border-top: ${i === 0 ? '0' : '1px solid var(--v2-hairline)'}`)}>
                      <span className="v2-ell"><span style={st(`font-family: ${MONO}; font-size: 12px; color: var(--v2-muted); margin-right: 8px`)}>{`#${n.number}`}</span>{n.closes === null ? n.title : `Closes ${n.closes}`}</span>
                      <span style={st(`font-family: ${MONO}; font-size: 12px`)}>{`${n.percent}%`}</span>
                    </div>
                  ))}
                </div>
                {model === null || model.needs.length === 0 ? null : (
                  <>
                    <a href={repo === null ? '/needs' : `/needs?repo=${repo}`} className="v2-pill v2-pri-review" style={st('margin-top: 12px; float: right')}>{`REVIEW THE ${model.needs.length} →`}</a>
                    <div style={st('clear: both')} />
                  </>
                )}
              </>
            )}
          </Panel>
        </div>
      </div>
    </V2Frame>
  )
}
