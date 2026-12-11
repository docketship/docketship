import { Component, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ErrorInfo, type JSX, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import { ALL_REPOS, includesRepo, repoFilterLabel, selectNoRepos, toggleRepo } from '../repo-filter.js'
import { ownerQueue, type AttentionRow } from '../../core/attention.js'
import { loadLiveBuild } from '../attention-api.js'
import { defaultStorage } from '../page-state.js'
import type { Storage } from '../project-select.js'
import type { useRepoFilter } from '../use-repo-filter.js'
import { applyV2Ground, loadV2Theme, saveV2Theme, V2_CHOICES, v2ThemeCss, type V2Choice } from './theme.js'
import { BusyError, useBusy, type Busy } from './busy.js'
import { LogoMark } from './logo-mark.js'
import { useCachedRead, useReadMarker } from './read-cache.js'
import './home-v2.css'
import './v2-motion.css'

// docketship#5082: the frame every /v2 page shares: the root (theme colors, fonts), the header (wordmark, HOME ROWS PRIORITY STATS MORE with the active page marked, theme switch, repo filter),
// the status line and the panel frame. The markup and styles are the approved mockups' (`reqts/mockups/v2-subpages/`), moved here unchanged from `home-v2.tsx`.

export const MONO = "'Space Mono', monospace"
export const DASH = '–'
const FONTS_HREF = 'https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600&family=Space+Mono:wght@400;700&display=swap'

/** Loads Space Grotesk and Space Mono from Google Fonts once per document, as the mockup's `<link>` does. A stylesheet `@import` is not used: it only works first in a bundle. */
function useFonts(): void {
  useEffect(() => {
    if (document.querySelector(`link[href="${FONTS_HREF}"]`) !== null) return
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = FONTS_HREF
    document.head.appendChild(link)
  }, [])
}

/** A mockup `style="..."` string as a React style object, so the markup copies the mockup's declarations as written. */
export const st = (css: string): CSSProperties =>
  Object.fromEntries(
    css.split(';').map((d) => d.trim()).filter((d) => d !== '').map((d) => {
      const at = d.indexOf(':')
      const key = d.slice(0, at).trim()
      return [key.startsWith('--') ? key : key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()), d.slice(at + 1).trim()]
    }),
  ) as CSSProperties

/** docketship#5462: `loading` until the first answer, `ok` while the newest read answered, `error` once the newest read failed or timed out (`data` is then the last good value, or null). */
export type ReadStatus = 'loading' | 'ok' | 'error'

export interface Read<T> {
  data: T | null
  /** The last poll failed; `data` is the last good value (never shown as 0). */
  failed: boolean
  status: ReadStatus
  /** Why the newest read failed (an `Error` whose message the panel shows); null while it did not. */
  error: unknown
  asOf: Date | null
  /** Reads again now, for a write that changes the data (a press that flips a row). The newest read wins; a poll that started earlier cannot overwrite it. */
  reload: () => void
}

/** The part of a read a panel needs to say how old its numbers are. */
type Aged = Pick<Read<unknown>, 'data' | 'failed' | 'asOf'> & Partial<Pick<Read<unknown>, 'error' | 'reload'>>

/** A status read: polled, a failed poll keeps the last value and marks the read failed. With a `key` the last answer is cached (`read-cache.ts`): the first render draws it and an old one is read again in the background.
 * docketship#5462: a read that has not answered in `READ_TIMEOUT_MS` is aborted (the `signal` handed to `load`) and fails with a timeout error; a newer read or the unmount aborts the one in flight. */
export function useRead<T>(load: ((signal: AbortSignal) => Promise<T>) | undefined, pollMs: number, key?: string): Read<T> {
  return useCachedRead(key, load, { pollMs })
}

/** docketship#5170: the owner-queue rows of repos the filter hides (v1's count under its repo selector), polled every minute. Home reads its own rows; the other pages take this. */
export function useHiddenNeeds(loadAttention: () => Promise<AttentionRow[]>, includes: (repo: string) => boolean): HiddenNeeds {
  const attention = useRead(loadAttention, 60_000, 'attention').data
  if (attention === null) return { total: 0, byRepo: {} }
  return hiddenNeedsOf(ownerQueue(attention.filter((r) => !includes(r.repo))))
}

/** The hidden owner-queue rows counted in total and per repo. `total` overrides the row count for a page that dedupes its own. */
export function hiddenNeedsOf(queue: ReadonlyArray<{ repo: string }>, total: number = queue.length): HiddenNeeds {
  const byRepo: Record<string, number> = {}
  for (const r of queue) byRepo[r.repo] = (byRepo[r.repo] ?? 0) + 1
  return { total, byRepo }
}

/** The owner-queue rows the repo filter hides: the total, and the count in each hidden repo. */
export interface HiddenNeeds { total: number; byRepo: Readonly<Record<string, number>> }
const hiddenTotal = (h: number | HiddenNeeds): number => (typeof h === 'number' ? h : h.total)
const hiddenTitle = (h: number | HiddenNeeds): string => {
  const repos = typeof h === 'number' ? [] : Object.entries(h.byRepo).sort(([a], [b]) => a.localeCompare(b))
  return repos.length === 0 ? 'Rows that wait on the owner in repos the filter hides' : `Waiting on the owner in hidden repos: ${repos.map(([repo, n]) => `${repo} ${n}`).join(', ')}`
}

export const clock = (d: Date): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

const BUBBLE = <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M2 3h12v8H7l-3 3v-3H2z" /></svg>

/** The chat bubble after a panel title: starts a thread about the panel. */
function DiscussButton({ title, busy, onClick }: { title: string; busy: Busy; onClick: () => void }): JSX.Element {
  const working = busy.phase === 'busy'
  return (
    <>
      <button type="button" className="v2-hit" aria-label={`Discuss the ${title.toLowerCase()} panel in a new thread`} title="Open a thread about this panel" disabled={working} aria-busy={working ? 'true' : undefined} style={st('margin-left: 6px; vertical-align: -1px; border: 0; background: none; padding: 0; line-height: 0; color: var(--v2-muted)')} onClick={onClick}>
        {working ? <span className="v2-spin" aria-hidden="true" style={st('margin-right: 0')} /> : busy.phase === 'done' ? <span aria-hidden="true" style={st('font-size: 12px; line-height: 13px')}>✓</span> : BUBBLE}
      </button>
      <span style={st('margin-left: 6px')}><BusyError phase={busy.phase} error={busy.error} /></span>
    </>
  )
}

export interface PanelProps {
  id: string
  /** The panel's `id` attribute, for a `#anchor` link to it. */
  anchor?: string
  label: string
  title: string
  style: string
  /** The home's band CSS targets the panel by this class (grid placement, per-band padding). */
  className?: string
  /** The reads the panel shows. A failed one that still holds a value puts the `as of` line under the panel, with the oldest of their times. */
  stale?: Aged | ReadonlyArray<Aged>
  /** docketship#5472: the panel draws skeleton blocks because a read it shows has no answer yet; the section says `aria-busy`. */
  loading?: boolean
  onDiscuss: (brief: string) => unknown
  /** The panel's head row and body, given the Discuss button to put after the title. */
  children: (discuss: JSX.Element) => ReactNode
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : error === null || error === undefined ? 'the read failed' : String(error))

/** An inline error with a Retry button, drawn inside the panel it belongs to. */
function PanelError({ title, message, onRetry }: { title: string; message: string; onRetry: () => void }): JSX.Element {
  return (
    <div role="alert" className="v2-err" style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 0')}>
      <span>{`Couldn't load ${title.toLowerCase()}: ${message}`}</span>
      <button type="button" className="v2-ghost" onClick={onRetry}>Retry</button>
    </div>
  )
}

/** docketship#5462: catches a render failure in one panel's body, so the panels beside it stay up. It shows the error and a Retry that renders the body again. */
export class PanelErrorBoundary extends Component<{ title: string; onRetry?: () => void; children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`panel "${this.props.title}" failed to render`, error, info.componentStack)
  }
  private retry = (): void => {
    this.props.onRetry?.()
    this.setState({ error: null })
  }
  override render(): ReactNode {
    return this.state.error === null ? this.props.children : <PanelError title={this.props.title} message={this.state.error.message} onRetry={this.retry} />
  }
}

/** One panel: the mockup's frame, its own style string, and the stale line a failed read adds. A failed read adds a Retry: inline error when it has no value to show, beside the `as of` line when it still has one. */
export function Panel({ id, anchor, label, title, style, className, stale, loading, onDiscuss, children }: PanelProps): JSX.Element {
  const ref = useRef<HTMLElement>(null)
  // The Discuss thread's first message carries the title and every value the panel shows (docketship#5038), except `data-sensitive` ones.
  const busy = useBusy()
  // An element marked `data-sensitive` (a new API token, docketship#5455) stays on screen and leaves the brief.
  const shownText = (): string => {
    const copy = ref.current?.cloneNode(true) as HTMLElement | undefined
    copy?.querySelectorAll('[data-sensitive]').forEach((el) => el.remove())
    return (copy?.textContent ?? '').replace(/\s+/g, ' ').trim()
  }
  const discuss = (): void => void busy.run(async () => onDiscuss(`${title}\n${shownText()}\nShown at ${clock(new Date(browserNow()))}`))
  const reads = ([] as Aged[]).concat(stale ?? [])
  const old = reads.flatMap((read) => (read.failed && read.data !== null && read.asOf !== null ? [read.asOf] : []))
  const oldest = old.length === 0 ? null : old.reduce((a, b) => (a < b ? a : b))
  const empty = reads.find((read) => read.failed && read.data === null)
  const retryAll = (): void => reads.forEach((read) => { if (read.failed) read.reload?.() })
  const canRetry = reads.some((read) => read.failed && read.reload !== undefined)
  return (
    <section ref={ref} id={anchor} aria-label={label} aria-busy={loading === true ? 'true' : undefined} data-testid={`v2-${id}`} className={className} style={st(style)}>
      <PanelErrorBoundary title={title} onRetry={retryAll}>
        <PanelBody render={() => children(<DiscussButton title={title} busy={busy} onClick={discuss} />)} />
      </PanelErrorBoundary>
      {empty !== undefined && empty.reload !== undefined ? <PanelError title={title} message={errorMessage(empty.error)} onRetry={retryAll} /> : null}
      {oldest === null ? null : (
        <div role="status" style={st('font-size: 11px; color: var(--v2-amber-text)')}>
          {`as of ${clock(oldest)} · retrying`}
          {canRetry ? <button type="button" className="v2-ghost" style={st('margin-left: 8px')} onClick={retryAll}>Retry</button> : null}
        </div>
      )}
    </section>
  )
}

/** Renders the panel's children inside the boundary: a throw in the render function reaches the boundary, not the panel above it. */
function PanelBody({ render }: { render: () => ReactNode }): JSX.Element {
  return <>{render()}</>
}

export const FRAME = 'border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 18px;'


const THEME_LABEL: Record<V2Choice, string> = { system: 'SYSTEM', light: 'LIGHT', dark: 'DARK' }
const THEME_HINT: Record<V2Choice, string> = { system: 'Follow the system', light: 'Light', dark: 'Dark' }
/** The theme switch's glyphs: a monitor for System, a sun for Light, a moon for Dark. */
const ICON = (children: ReactNode): JSX.Element => <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
const THEME_ICON: Record<V2Choice, JSX.Element> = {
  system: ICON(<><rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.25" /><path d="M5.5 13.75h5M8 11v2.75" /></>),
  light: ICON(<><circle cx="8" cy="8" r="2.75" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06" /></>),
  dark: ICON(<path d="M13.5 9.6A5.75 5.75 0 0 1 6.4 2.5a5.75 5.75 0 1 0 7.1 7.1z" />),
}
/** A text-styled menu trigger and the panel it opens; the panel hangs right-aligned under its trigger. */
const MENU_BUTTON = 'font: inherit; letter-spacing: inherit; line-height: inherit; border: 0; background: none; padding: 0; display: inline-flex; align-items: center'
const MENU_PANEL = 'position: absolute; z-index: 5; top: calc(100% + 8px); right: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; min-width: 120px; padding: 12px 16px; background: var(--v2-ground); border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 12px; letter-spacing: 0.02em; white-space: nowrap'
const BURGER_ICON = <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M3 5h12M3 9h12M3 13h12" /></svg>
const CLOSE_ICON = <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M4.5 4.5l9 9M13.5 4.5l-9 9" /></svg>
/** Closes a menu on a mouse-down outside `ref` or on Escape, while `open`. */
function useDismiss(ref: { current: HTMLElement | null }, open: boolean, close: () => void): void {
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => { if (!ref.current?.contains(e.target as Node)) close() }
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') close() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [ref, open, close])
}
/** The More trigger's chevron; it turns up while the menu is open. */
const CHEVRON = (open: boolean): JSX.Element => <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="v2-chevron" style={st(`transform: rotate(${open ? 180 : 0}deg)`)}><path d="M2 3.75 5 6.75 8 3.75" /></svg>

/** The repo menu's body while no repo has been read (still loading, a failed read, or none tracked): a line that says so and a link to where repos are tracked. */
function NoReposKnown(): JSX.Element {
  return <span style={st('display: flex; flex-direction: column; gap: 4px; color: var(--v2-muted)')}>No repos read yet<a href={navHref('settings')} style={st('color: inherit; text-decoration: underline')}>Settings</a></span>
}

/** "N hidden need you": the owner-queue rows of repos the filter hides. `testId` tells the desktop notice from the phone menu's. */
function HiddenNeedsNotice({ hiddenNeeds, testId, style }: { hiddenNeeds: number | HiddenNeeds; testId: string; style: string }): JSX.Element | null {
  const total = hiddenTotal(hiddenNeeds)
  return total > 0 ? <span data-testid={testId} title={hiddenTitle(hiddenNeeds)} style={st(style)}>{`${total} hidden need you`}</span> : null
}

/** docketship#5467: a page that ignores the repo filter shows this in the header in place of it: a label with no chevron, and the page's note as its tooltip. */
function RepoScope({ note, hiddenNeeds }: { note: string; hiddenNeeds: number | HiddenNeeds }): JSX.Element {
  return (
    <span style={st('position: relative')}>
      <span data-testid="v2-repo-scope" title={note} style={st('font-size: 12px; letter-spacing: 0.05em; color: var(--v2-muted); cursor: default')}>ALL REPOS</span>
      <HiddenNeedsNotice hiddenNeeds={hiddenNeeds} testId="v2-hidden-needs" style="position: absolute; right: 0; top: 20px; font-size: 10px; letter-spacing: 0.02em; white-space: nowrap; color: var(--v2-amber-text)" />
    </span>
  )
}

/** The header's repo filter: the mockup's `ALL REPOS ▾` text, opening a checklist of the repos. It closes on a click outside it and on Escape (docketship#5467). */
function RepoFilter({ known, filter, onChange, hiddenNeeds = 0 }: { known: readonly string[]; filter: ReturnType<typeof useRepoFilter>['filter']; onChange: (next: ReturnType<typeof useRepoFilter>['filter']) => void; hiddenNeeds?: number | HiddenNeeds }): JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(ref, open, close)
  const total = hiddenTotal(hiddenNeeds)
  const byRepo = typeof hiddenNeeds === 'number' ? {} : hiddenNeeds.byRepo
  const label = known.length === 0 ? 'Repos…' : repoFilterLabel(filter, known)
  return (
    <span ref={ref} style={st('position: relative')}>
      <button type="button" className="v2-hit" aria-haspopup="true" aria-expanded={open} aria-label={`Repos: ${label}${total > 0 ? `, ${total} hidden need you` : ''}`} onClick={() => setOpen((o) => !o)} style={st('font: inherit; font-size: 12px; letter-spacing: 0.05em; color: var(--v2-muted); background: none; border: 0; padding: 0; white-space: nowrap; text-align: right')}>{`${label.toUpperCase()} ▾`}</button>
      {open ? null : <HiddenNeedsNotice hiddenNeeds={hiddenNeeds} testId="v2-hidden-needs" style="position: absolute; right: 0; top: 20px; font-size: 10px; letter-spacing: 0.02em; white-space: nowrap; color: var(--v2-amber-text)" />}
      {open ? (
        <div role="group" aria-label="Repos in view" style={st('position: absolute; z-index: 5; right: 0; top: 22px; display: flex; flex-direction: column; gap: 6px; padding: 12px 16px; background: var(--v2-ground); border: var(--v2-outline-w) solid var(--v2-outline); border-radius: 12px; font-size: 12px; white-space: nowrap')}>
          {known.length === 0 ? <NoReposKnown /> : (
            <span style={st('display: flex; gap: 12px; color: var(--v2-muted)')}>
              <button type="button" onClick={() => onChange(ALL_REPOS)} style={st('font: inherit; background: none; border: 0; padding: 0; color: inherit; text-decoration: underline')}>All</button>
              <button type="button" onClick={() => onChange(selectNoRepos())} style={st('font: inherit; background: none; border: 0; padding: 0; color: inherit; text-decoration: underline')}>None</button>
            </span>
          )}
          {known.map((repo) => <label key={repo} style={st('display: flex; gap: 8px; align-items: center')}><input type="checkbox" checked={includesRepo(filter, repo)} onChange={() => onChange(toggleRepo(filter, repo, known))} />{byRepo[repo] !== undefined ? `${repo} (${byRepo[repo]} need you)` : repo}</label>)}
        </div>
      ) : null}
    </span>
  )
}

/** The repo filter inside the phone menu: a full-width row that expands, in place, into thumb-sized checkbox rows. */
function RepoSection({ known, filter, onChange, hiddenNeeds = 0, scope }: { known: readonly string[]; filter: ReturnType<typeof useRepoFilter>['filter']; onChange: (next: ReturnType<typeof useRepoFilter>['filter']) => void; hiddenNeeds?: number | HiddenNeeds; scope?: string }): JSX.Element {
  const [open, setOpen] = useState(false)
  const pill = 'box-sizing: border-box; font: inherit; font-size: 14px; color: var(--v2-text); background: none; border: 1px solid var(--v2-hairline); border-radius: 999px; padding: 8px 16px; min-height: 40px'
  const notice = <HiddenNeedsNotice hiddenNeeds={hiddenNeeds} testId="v2-hidden-needs-phone" style="padding: 0 0 8px; font-size: 12px; color: var(--v2-amber-text)" />
  // docketship#5467: a page that ignores the filter says so here, with no checklist to open.
  if (scope !== undefined) {
    return (
      <div style={st('display: flex; flex-direction: column; padding: 8px 0')}>
        <span data-testid="v2-repo-scope-phone" style={st('font-size: 14px; color: var(--v2-muted)')}>{scope}</span>
        {notice}
      </div>
    )
  }
  return (
    <div style={st('display: flex; flex-direction: column')}>
      <button type="button" aria-expanded={open} aria-label={`Repos: ${known.length === 0 ? 'Repos…' : repoFilterLabel(filter, known)}`} onClick={() => setOpen((o) => !o)} className="v2-burger-row" style={st('font: inherit; color: inherit; background: none; border: 0; padding: 0; text-align: left; justify-content: space-between')}>
        <span>{known.length === 0 ? 'Repos…' : repoFilterLabel(filter, known)}</span>{CHEVRON(open)}
      </button>
      {notice}
      {open ? (
        <div role="group" aria-label="Repos in view" style={st('display: flex; flex-direction: column; padding: 4px 0 8px')}>
          {known.length === 0 ? <NoReposKnown /> : (
            <span style={st('display: flex; gap: 8px; padding: 4px 0 8px')}>
              <button type="button" onClick={() => onChange(ALL_REPOS)} style={st(pill)}>All</button>
              <button type="button" onClick={() => onChange(selectNoRepos())} style={st(pill)}>None</button>
            </span>
          )}
          {known.map((repo) => (
            <label key={repo} style={st('display: flex; gap: 12px; align-items: center; min-height: 44px; font-size: 15px; overflow-wrap: anywhere')}>
              <input type="checkbox" checked={includesRepo(filter, repo)} onChange={() => onChange(toggleRepo(filter, repo, known))} style={st('width: 20px; height: 20px; flex: none; accent-color: var(--v2-text)')} />{repo}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** docketship#5468 (interface Rule 3): the events that may draw the full-width inverted band. Nothing else does: a routine notice is a toast, and red text stays on its own marks. `tests/unit/v2-emergency-callers.test.ts` scans every caller against this list. */
export const EMERGENCY_KINDS = ['refused', 'no-agent', 'machine-down', 'build-error', 'hub-unreachable'] as const
export type EmergencyKind = (typeof EMERGENCY_KINDS)[number]

export interface EmergencyItem {
  /** Identity of the row: the same emergency keeps its key between renders. */
  key: string
  kind: EmergencyKind
  text: string
  /** Hover text with the detail (a dependency's reason). */
  title?: string
  /** A button or two for the row (Fix). */
  actions?: ReactNode
}

/** The one reserved treatment for a system outage: a full-width row of inverted ground, drawn under the header, one alert per emergency. A row stays until its cause clears; it has no Dismiss and no count limit. */
export function EmergencyBand({ items }: { items: readonly EmergencyItem[] }): JSX.Element | null {
  const listed = items.filter((i) => (EMERGENCY_KINDS as readonly string[]).includes(i.kind))
  if (listed.length === 0) return null
  return (
    <div data-testid="v2-emergency" className="v2-emergency" style={st('display: flex; flex-direction: column; align-self: stretch; box-sizing: border-box; background: var(--v2-text); color: var(--v2-ground); border-radius: 12px; font-size: 13px; line-height: 18px')}>
      {listed.map((i, n) => (
        <div key={i.key} role="alert" data-emergency={i.kind} {...(i.title === undefined ? {} : { title: i.title })} style={st(`display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 10px 16px; font-weight: 600${n === 0 ? '' : '; border-top: 1px solid var(--v2-ground)'}`)}>
          <span style={st('flex: 1; min-width: 200px')}>{i.text}</span>
          {i.actions === undefined || i.actions === null ? null : <span style={st('display: inline-flex; gap: 8px; font-weight: 400')}>{i.actions}</span>}
        </div>
      ))}
    </div>
  )
}

export type V2PageId = 'home' | 'rows' | 'priority' | 'stats' | 'lessons' | 'merge-lane' | 'scorecard' | 'needs' | 'settings'

/** The path a nav link opens. */
export function navHref(page: V2PageId): string {
  return page === 'home' ? '/' : `/${page}`
}

const NAV: ReadonlyArray<readonly [V2PageId, string]> = [['home', 'HOME'], ['needs', 'NEEDS'], ['rows', 'ROWS'], ['priority', 'PRIORITY']]

/** The theme choice, stored in the page's prefs storage under its own key. */
export function useV2Theme(storage: Storage | undefined): { store: Storage; choice: V2Choice; pick: (next: V2Choice) => void } {
  const store = useMemo(() => storage ?? defaultStorage(), [storage])
  const [choice, setChoice] = useState<V2Choice>(() => loadV2Theme(store))
  const [prefersDark, setPrefersDark] = useState<boolean>(() => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent): void => setPrefersDark(e.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  // docketship#5085: the ground and the --v2-* colors also go on <html> and <body>, so the page behind the root is never the old theme's.
  useEffect(() => applyV2Ground(choice, prefersDark), [choice, prefersDark])
  const pick = (next: V2Choice): void => {
    setChoice(next)
    saveV2Theme(store, next)
  }
  return { store, choice, pick }
}

export interface V2FrameProps {
  /** The page on screen; null for a notice that is no page (an unknown address, a shell with no hub), where nothing in the nav is marked. */
  active: V2PageId | null
  choice: V2Choice
  onPick: (next: V2Choice) => void
  knownRepos: readonly string[]
  repoFilter: ReturnType<typeof useRepoFilter>
  /** `home` keeps the home mockup's box model; `sub` is the sub-page mockups' border-box one (`reqts/mockups/v2-subpages/`), with 20px more under the content. The header is the same for both (docketship#5089). */
  variant?: 'home' | 'sub'
  /** The MORE menu's page-specific contents; the frame wraps them in the menu panel and adds the theme switch at the foot. */
  moreMenu: ReactNode
  /** `GET /api/build` for the MORE menu foot, polled every minute. Default: the hub's. A null answer shows no build line. */
  loadBuild?: () => Promise<string | null>
  /** Blocked rows in repos the filter hides; above 0 the repo filter shows "N hidden need you". */
  hiddenNeeds?: number | HiddenNeeds
  /** docketship#5467: set by a page that ignores the repo filter. The header shows `ALL REPOS` with this note, and the phone menu shows the note, in place of the filter. */
  repoScope?: string
  /** docketship#5468: the system outages on screen now, drawn as the band under the header. Only Home and Rows hand any. */
  emergencies?: readonly EmergencyItem[]
  children: ReactNode
}

/** The pages' links in the hamburger panel, by label. */
const BURGER_PAGES: ReadonlyArray<readonly [V2PageId, string]> = [['home', 'Home'], ['needs', 'Needs you'], ['rows', 'Rows'], ['priority', 'Priority']]
/** The pages that sit under MORE rather than in the nav, in the order every menu lists them (docketship#5467: one list, so no menu drops one). */
const MORE_PAGES: ReadonlyArray<readonly [V2PageId, string]> = [['merge-lane', 'Merge lane'], ['stats', 'Stats'], ['scorecard', 'Scorecard'], ['lessons', 'Lessons'], ['settings', 'Settings']]
/** The header names the MORE page on screen beside MORE. */
const MORE_PAGE_LABEL: Partial<Record<V2PageId, string>> = { 'merge-lane': 'MERGE LANE', stats: 'STATS', scorecard: 'SCORECARD', lessons: 'LESSONS', settings: 'SETTINGS' }
const BURGER_MORE: ReadonlyArray<readonly [string, string]> = [...MORE_PAGES.map(([id, label]) => [navHref(id), label] as const), ['/docs', 'Docs'], ['/api/docs', 'API']]

/** The MORE menu's page links, Docs and API: what every page but Rows hands `V2Frame` as `moreMenu` (Rows lists the same pages inside its own menu). The page on screen is marked current. */
export function MoreLinks({ active }: { active: V2PageId | null }): JSX.Element {
  return (
    <>
      {MORE_PAGES.map(([id, label]) => <a key={id} href={navHref(id)} aria-current={active === id ? 'page' : undefined} style={active === id ? st('font-weight: 600') : undefined}>{label}</a>)}
      <a href="/docs">Docs</a><a href="/api/docs">API</a>
    </>
  )
}

/** Shared repo list across routes in `V2App` so navigating or reloading never flashes `REPOS… ▾` while a page's own fetch is in flight. */
export const KnownReposContext = createContext<{ repos: readonly string[]; remember: (repos: readonly string[]) => void } | null>(null)

/** The root, header and theme colors of a /v2 page; the page's own sections are the children. The header is docketship#5089's: the mark, the nav on the left, MORE with the theme switch, a fixed-width repo filter on the right, and a hamburger at 760px and below. */
export function V2Frame({ active, choice, onPick, knownRepos, repoFilter, variant = 'home', moreMenu, loadBuild = loadLiveBuild, hiddenNeeds = 0, repoScope, emergencies, children }: V2FrameProps): JSX.Element {
  useFonts()
  const sharedRepos = useContext(KnownReposContext)
  useEffect(() => {
    if (knownRepos.length > 0) sharedRepos?.remember(knownRepos)
  }, [knownRepos, sharedRepos])
  const effectiveRepos = knownRepos.length > 0 ? knownRepos : (sharedRepos?.repos ?? knownRepos)
  const moreLabel = active === null ? undefined : MORE_PAGE_LABEL[active]
  const build = useRead<string | null>(loadBuild, 60_000).data ?? null
  const [more, setMore] = useState(false)
  const [burger, setBurger] = useState(false)
  // Both menus close on a click outside them or on Escape.
  const moreRef = useRef<HTMLSpanElement>(null)
  const burgerRef = useRef<HTMLSpanElement>(null)
  const closeMore = useCallback(() => setMore(false), [])
  const closeBurger = useCallback(() => setBurger(false), [])
  useDismiss(moreRef, more, closeMore)
  useDismiss(burgerRef, burger, closeBurger)
  // The theme switch lives at the foot of the menu (the owner, 2026-12-01). `big` is the phone menu's full-width, 44px-tall version, with each icon's name beside it.
  const themeSwitchOf = (big: boolean): JSX.Element => (
    <span role="group" aria-label="Theme" title="Theme: follow the system, or pick light or dark. Stored per browser." style={st(`display: ${big ? 'flex' : 'inline-flex'}; gap: 2px; margin-top: 4px; padding: ${big ? 3 : 2}px; border: 1px solid var(--v2-hairline); border-radius: 999px; color: var(--v2-muted)${big ? '; align-self: stretch' : ''}`)}>
      {V2_CHOICES.map((c) => (
        <button key={c} type="button" aria-pressed={choice === c} aria-label={THEME_LABEL[c]} title={THEME_HINT[c]} onClick={() => onPick(c)} style={st(`display: inline-flex; align-items: center; justify-content: center; gap: 8px; border: 0; border-radius: 999px; ${big ? 'flex: 1; min-height: 44px; font: inherit; font-size: 14px' : 'padding: 4px 8px; line-height: 0'}; ${choice === c ? 'background: var(--v2-text); color: var(--v2-on-fill)' : 'background: none; color: inherit'}`)}>{THEME_ICON[c]}{big ? THEME_HINT[c].replace('Follow the system', 'System') : null}</button>
      ))}
    </span>
  )
  return (
    <div className="v2-root" data-testid="v2-root" data-v2-theme={choice} data-v2-variant={variant} style={st(`width: 100%; min-height: 100vh; box-sizing: border-box; background: var(--v2-ground); color: var(--v2-text); font-family: 'Space Grotesk', system-ui, sans-serif; font-size: 13px; line-height: 18px; display: flex; flex-direction: column`)}>
      <style>{v2ThemeCss()}</style>
      <div role="banner" style={st('display: flex; align-items: center; gap: 28px')}>
        <a href={navHref('home')} style={st('font-size: 26px; font-weight: 500; white-space: nowrap; color: inherit; text-decoration: none')}><LogoMark style={st('height: 1.2em; width: auto; margin: -0.47em 0.3em 0 0; vertical-align: -0.168em')} />docketship</a>
        {/* Right side: floats right (`margin-left: auto`); fixed-width slots on MORE and the repo filter keep every nav link stationary when labels change. */}
        <span className="v2-header-right" style={st('margin-left: auto; display: flex; align-items: center; gap: 20px; font-size: 12px; line-height: 18px; letter-spacing: 0.05em; color: var(--v2-muted)')}>
          <nav aria-label="Pages" className="v2-nav" style={st('display: flex; align-items: center; gap: 20px')}>
            {NAV.map(([id, label]) => <a key={id} href={navHref(id)} aria-current={active === id ? 'page' : undefined} style={active === id ? st('color: var(--v2-text); font-weight: 600') : undefined}>{label}</a>)}
            {/* The menu hangs from MORE itself, its right edge on MORE's right edge. Fixed min-width prevents MORE · <PAGE> from shifting nav links left. */}
            <span ref={moreRef} className="v2-more-slot" style={st('position: relative; display: inline-flex; min-width: 136px; justify-content: flex-start')}>
              <button type="button" aria-expanded={more} onClick={() => setMore((m) => !m)} style={st(`${MENU_BUTTON}; color: ${more || moreLabel !== undefined ? 'var(--v2-text)' : 'inherit'}${moreLabel === undefined ? '' : '; font-weight: 600'}; gap: 4px; white-space: nowrap`)}>
                {moreLabel === undefined ? 'MORE' : `MORE · ${moreLabel}`}{CHEVRON(more)}
              </button>
              {more ? <span style={st(MENU_PANEL)}>{moreMenu}<span style={st('display: flex; align-items: center; gap: 12px')}>{themeSwitchOf(false)}{build === null ? null : <span data-testid="v2-build" title="The build this page is served from" style={st('font-size: 10px; color: var(--v2-muted)')}>{`Build ${build.slice(0, 7)}`}</span>}</span></span> : null}
            </span>
          </nav>
          <span className="v2-repo-desk" style={st('min-width: 120px; display: inline-flex; align-items: center; justify-content: flex-end; white-space: nowrap')}>
            {repoScope === undefined ? <RepoFilter known={effectiveRepos} filter={repoFilter.filter} onChange={repoFilter.setFilter} hiddenNeeds={hiddenNeeds} /> : <RepoScope note={repoScope} hiddenNeeds={hiddenNeeds} />}
          </span>
          <span ref={burgerRef} className="v2-burger" style={st('position: relative; display: none')}>
            <button type="button" aria-label="Menu" aria-expanded={burger} aria-haspopup="true" onClick={() => setBurger((b) => !b)} style={st(`${MENU_BUTTON}; color: var(--v2-text); justify-content: center; width: 44px; height: 44px; margin: -8px -10px -8px 0`)}>{burger ? CLOSE_ICON : BURGER_ICON}</button>
            {burger ? (
              // The phone menu: a full-width sheet under the header, 44px+ tap rows, sections for pages, repos and theme.
              <nav aria-label="Pages menu" className="v2-burger-panel">
                <span className="v2-burger-head">Pages</span>
                {BURGER_PAGES.map(([id, label]) => <a key={id} href={navHref(id)} className="v2-burger-row" aria-current={active === id ? 'page' : undefined} style={active === id ? st('font-weight: 600') : undefined}>{label}</a>)}
                {BURGER_MORE.map(([href, label]) => <a key={href} href={href} className="v2-burger-row" aria-current={active !== null && href === navHref(active) ? 'page' : undefined} style={active !== null && href === navHref(active) ? st('font-weight: 600') : undefined}>{label}</a>)}
                <span className="v2-burger-head">Repos</span>
                <RepoSection known={effectiveRepos} filter={repoFilter.filter} onChange={repoFilter.setFilter} hiddenNeeds={hiddenNeeds} {...(repoScope === undefined ? {} : { scope: repoScope })} />
                <span className="v2-burger-head">Theme</span>
                {themeSwitchOf(true)}
              </nav>
            ) : null}
          </span>
        </span>
      </div>
      {emergencies === undefined ? null : <EmergencyBand items={emergencies} />}
      {/* The page body is the one main landmark; it takes the root's gap between the sections it holds. */}
      <main style={st('display: flex; flex-direction: column; gap: inherit; flex: 1 1 auto; min-width: 0')}>{children}</main>
    </div>
  )
}

export interface StatusLineProps {
  /** `data-state`: the lead word. */
  state: string
  red: boolean
  /** The lead's text after the dot. */
  lead: ReactNode
  children: ReactNode
  /** docketship#5472: the page draws rows it kept from an earlier visit while its live read connects; the status line says so (`cached · syncing…`). */
  cached?: boolean
}

/** The status line under the header: a dot and a lead word, then the muted facts. */
export function StatusLine({ state, red, lead, children, cached = false }: StatusLineProps): JSX.Element {
  const marker = useReadMarker()
  const markerText = cached ? 'cached · syncing…' : marker.updating ? 'updating…' : marker.staleAsOf === null ? null : `as of ${clock(new Date(marker.staleAsOf))}`
  return (
    <div role="status" data-state={state} data-testid="v2-status" className="v2-status" style={st('display: flex; align-items: center; gap: 14px; padding: 18px 2px 20px; border-bottom: var(--v2-outline-w) solid var(--v2-outline)')}>
      <span style={st(`display: inline-flex; align-items: center; gap: 8px; font-weight: 600; letter-spacing: 0.06em; font-size: 15px${red ? '; color: var(--v2-red-text)' : ''}`)}>
        <span style={st(`width: 10px; height: 10px; border-radius: 5px; background: ${red ? 'var(--v2-red-fill)' : 'var(--v2-text)'}`)} />{lead}
      </span>
      <span className="v2-status-text" style={st('color: var(--v2-muted)')}>{children}</span>
      {markerText === null ? null : <span data-testid="v2-read-marker" style={st('margin-left: auto; font-size: 11px; color: var(--v2-faint)')}>{markerText}</span>}
    </div>
  )
}
