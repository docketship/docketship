import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { AttentionRow } from '../../core/attention.js'
import { loadAttention as loadAttentionRows, loadLiveBuild } from '../attention-api.js'
import { errorText } from '../error-text.js'
import type { Storage } from '../project-select.js'
import type { ReplayStats, StatsApi } from '../stats-types.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { startThread, type AskWhy } from './busy.js'
import { DASH, FRAME, MONO, MoreLinks, Panel, st, StatusLine, useHiddenNeeds, useV2Theme, V2Frame } from './frame.js'
import { barWidth, failureTime, FLAG_RATE, sideList, statsV2Model, statusParts, STEP_COLUMNS_PX, STEP_GAP_PX, STEPS_SHOWN, stepDescription, threadSubject, type SideLine, type StepLine, type ThreadOutcome } from './stats-v2-model.js'
import { useCachedRead } from './read-cache.js'
import { Skeleton, Updating } from './skeleton.js'
import './stats-v2.css'

// docketship#5082 (reqts/v2-subpages.md, Stats): the redesigned Stats page at `/stats` (the former current page is retired). The markup and styles are the approved mockups'
// (`reqts/mockups/v2-subpages/stats.html`, `stats-dark.html`). It reads the same hub statistics as the current page (`StatsApi`), for the same three time windows, and links each step's threads to their timelines.

const HOUR_MS = 3_600_000
const WINDOWS = [
  { id: '24h', label: 'Last 24 hours', ms: 24 * HOUR_MS },
  { id: '7d', label: 'Last 7 days', ms: 7 * 24 * HOUR_MS },
  { id: '30d', label: 'Last 30 days', ms: 30 * 24 * HOUR_MS },
] as const
type WindowId = (typeof WINDOWS)[number]['id']
/** Thread chips shown before "+N MORE". */
const CHIPS_SHOWN = 7

const STEP_GRID = `display: grid; grid-template-columns: minmax(0, 1fr) ${STEP_COLUMNS_PX.map((w) => `${w}px`).join(' ')}; column-gap: ${STEP_GAP_PX}px; align-items: center`
const HEAD = 'font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint)'
const timelineHref = (threadId: string): string => `/api/threads/${encodeURIComponent(threadId)}/replay`
/** A step name's tooltip: what the step is, then its full name, for a name the column clips. */
const stepTitle = (kind: string): string => `${stepDescription(kind)} Step: ${kind}.`
/** The window `?window=` names, or the first (24 hours) when it names none. */
function windowFromUrl(): WindowId {
  if (typeof location === 'undefined') return '24h'
  const asked = new URLSearchParams(location.search).get('window')
  return WINDOWS.find((w) => w.id === asked)?.id ?? '24h'
}
/** Writes the window to `?window=` (the default 24 hours leaves no param), keeping every other param. A history that throws leaves the choice in memory. */
function windowToUrl(id: WindowId): void {
  try {
    const params = new URLSearchParams(location.search)
    if (id === '24h') params.delete('window')
    else params.set('window', id)
    const search = params.toString()
    history.replaceState(history.state, '', `${location.pathname}${search === '' ? '' : `?${search}`}${location.hash}`)
  } catch {
    // no history: the choice stays on the page
  }
}
const NONE_RECORDED = 'No steps recorded in this window.'
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** A rate's bar: a 6px track, filled to `width` percent. */
function Bar({ width, flagged, track }: { width: number; flagged: boolean; track: string }): JSX.Element {
  return (
    <span style={st(`${track}; height: 6px; border-radius: 3px; background: var(--v2-track); display: block; position: relative`)}>
      <span style={st(`position: absolute; left: 0; top: 0; bottom: 0; width: ${width}%; border-radius: 3px; background: ${flagged ? 'var(--v2-amber-fill)' : 'var(--v2-text)'}`)} />
    </span>
  )
}

const figure = (text: string, flagged: boolean, faint: boolean): JSX.Element => (
  <span style={st(`font-family: ${MONO}; font-size: 12px; text-align: right${flagged ? '; color: var(--v2-amber-text); font-weight: 700' : faint ? '; color: var(--v2-faint)' : ''}`)}>{text}</span>
)

/** A step's newest failures with time, thread and message, or a plain note when the journal kept no error text for it. */
function FailureList({ step }: { step: StepLine }): JSX.Element {
  const kept = step.recentFailures.some((f) => f.message !== null)
  return (
    <div data-testid="v2-stat-failures" style={st('display: flex; flex-direction: column; gap: 4px; font-size: 12px')}>
      {step.failureRate === 0 ? <span style={st('color: var(--v2-faint)')}>No run of this step failed in this window. Refusals and loops count in their own columns.</span> : step.recentFailures.length === 0 ? <span style={st('color: var(--v2-faint)')}>The journal keeps no error text for this step.</span> : (
        <>
          {step.recentFailures.map((f, i) => (
            <div key={`${f.threadId}-${f.at}-${i}`} style={st('display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap')}>
              <span style={st(`font-family: ${MONO}; font-size: 11px; color: var(--v2-faint)`)}>{failureTime(f.at)}</span>
              <a href={timelineHref(f.threadId)} title={f.threadId} style={st(`font-family: ${MONO}; font-size: 11px`)}>{threadSubject(f.threadId, { [f.threadId]: f.subject })}</a>
              <span>{f.message ?? 'The journal kept no error text for this failure.'}</span>
            </div>
          ))}
          {kept ? null : <span style={st('color: var(--v2-faint)')}>The journal keeps no error text for this step.</span>}
        </>
      )}
    </div>
  )
}

const OUTCOME_LABEL: Record<ThreadOutcome, string> = { failed: 'failed', refused: 'refused', looped: 'looped' }
type ThreadFilter = 'all' | ThreadOutcome

/** The five figures a narrow table drops (COUNT, MEDIAN, P90, REFUSED, LOOP RATE), shown from the compact width down. */
function StepMetrics({ step }: { step: StepLine }): JSX.Element {
  const items: [string, string][] = [['COUNT', String(step.count)], ['MEDIAN', step.median], ['P90', step.p90], ['REFUSED', step.refused], ['LOOP RATE', step.loop]]
  return (
    <div data-testid="v2-stat-metrics" className="v2-stat-metrics" style={st('flex-wrap: wrap; gap: 4px 18px; font-size: 12px')}>
      {items.map(([label, value]) => <span key={label} style={st('display: inline-flex; gap: 6px; align-items: baseline')}><span style={st(HEAD)}>{label}</span><span style={st(`font-family: ${MONO}`)}>{value}</span></span>)}
    </div>
  )
}

/** A step's threads, failed, refused and looped ones first with outcome badges, filterable by outcome. The chips wrap, so "+N MORE ›" stays on screen. */
function ThreadList({ step }: { step: StepLine }): JSX.Element {
  const [filter, setFilter] = useState<ThreadFilter>('all')
  const [allChips, setAllChips] = useState(false)
  const count = (outcome: ThreadOutcome): number => step.threads.filter((t) => t.outcomes.includes(outcome)).length
  const filters: [ThreadFilter, string, number][] = [['all', 'All', step.threads.length], ['failed', 'Failed', count('failed')], ['refused', 'Refused', count('refused')], ['looped', 'Looped', count('looped')]]
  const matching = filter === 'all' ? step.threads : step.threads.filter((t) => t.outcomes.includes(filter))
  const chips = allChips ? matching : matching.slice(0, CHIPS_SHOWN)
  const more = matching.length - CHIPS_SHOWN
  return (
    <>
      <div role="group" aria-label="Thread outcome" style={st('display: flex; gap: 8px; flex-wrap: wrap')}>
        {filters.map(([id, label, n]) => (
          <button key={id} type="button" aria-pressed={filter === id} onClick={() => { setFilter(id); setAllChips(false) }} style={st(`font: inherit; font-size: 10px; letter-spacing: 0.04em; background: none; border: 0; padding: 0; cursor: pointer; color: ${filter === id ? 'var(--v2-text)' : 'var(--v2-faint)'}; text-decoration: ${filter === id ? 'underline' : 'none'}`)}>{`${label} ${n}`}</button>
        ))}
      </div>
      <div style={st('display: flex; gap: 6px; align-items: center; flex-wrap: wrap')}>
        {chips.map((t) => (
          <a key={t.id} href={timelineHref(t.id)} title={t.id} style={st(`font-family: ${MONO}; font-size: 11px; border: 1px solid var(--v2-hairline); border-radius: 999px; padding: 2px 10px`)}>
            {threadSubject(t.id, step.subjects)}
            {t.outcomes.map((o) => <span key={o} style={st(`margin-left: 6px; font-size: 10px; color: ${o === 'failed' ? 'var(--v2-amber-text)' : 'var(--v2-faint)'}`)}>{` ${OUTCOME_LABEL[o]}`}</span>)}
          </a>
        ))}
        {more > 0 ? <button type="button" className="v2-cap" onClick={() => setAllChips((a) => !a)} style={st('letter-spacing: 0.04em; margin-left: 4px; font: inherit; font-size: 10px; background: none; border: 0; padding: 0; cursor: pointer')}>{allChips ? 'SHOW FEWER ‹' : `+${more} MORE ›`}</button> : null}
      </div>
    </>
  )
}

/** One step's drawer: the figures a narrow table drops, then its threads and its newest failures. */
function StepDrawer({ step, threads, failures }: { step: StepLine; threads: boolean; failures: boolean }): JSX.Element {
  return (
    <div data-testid="v2-stat-drawer" style={st('display: flex; flex-direction: column; gap: 8px; padding: 6px 0 10px 18px')}>
      <StepMetrics step={step} />
      {threads ? <ThreadList step={step} /> : null}
      {failures ? <FailureList step={step} /> : null}
    </div>
  )
}

/** One step's row: its figures, a bar for the failure rate, and the toggle for its thread chips. */
function StepRow({ step, first }: { step: StepLine; first: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [failuresOpen, setFailuresOpen] = useState(false)
  return (
    <div data-testid="v2-stat-step" data-kind={step.kind} className="v2-stat-step">
      <div className="v2-stat-row" style={st(`${STEP_GRID}; height: 36px; border-top: ${first ? '0' : '1px solid var(--v2-hairline)'}`)}>
        <span className="v2-ell" title={stepTitle(step.kind)} style={st(`font-family: ${MONO}; font-size: 13px${step.failing ? '; font-weight: 700' : ''}`)}>{step.kind}</span>
        <span style={st(`font-family: ${MONO}; font-size: 12px; text-align: right`)}>{step.count}</span>
        <span style={st('text-align: right')}><span style={st(`font-family: ${MONO}; font-size: 12px${step.medianZero ? '; color: var(--v2-faint)' : ''}`)}>{step.median}</span></span>
        <span style={st('text-align: right')}><span style={st(`font-family: ${MONO}; font-size: 12px${step.p90Zero ? '; color: var(--v2-faint)' : ''}`)}>{step.p90}</span></span>
        <span style={st('display: flex; align-items: center; gap: 8px')}>
          <Bar width={barWidth(step.failureRate)} flagged={step.failing} track="width: 70px" />
          <span style={st('min-width: 34px; text-align: right')}>{step.failureRate === 0 ? figure(step.failure, step.failing, true) : (
            <button type="button" aria-expanded={failuresOpen} aria-label={`Show recent failures of ${step.kind}`} title="Show this step's most recent failures" onClick={() => setFailuresOpen((o) => !o)} style={st('font: inherit; background: none; border: 0; padding: 0; color: inherit; cursor: pointer; text-decoration: underline dotted')}>{figure(step.failure, step.failing, false)}</button>
          )}</span>
        </span>
        {figure(step.refused, false, step.refusedRate === 0)}
        {figure(step.loop, step.looping, step.loopRate === null || step.loopRate === 0)}
        <button type="button" aria-expanded={open} title="List the threads this step fired on" onClick={() => setOpen((o) => !o)} style={st('font: inherit; font-size: 12px; white-space: nowrap; background: none; border: 0; padding: 0; color: inherit; text-align: left; cursor: pointer')}>
          {`${open ? '▾' : '▸'} ${plural(step.threadIds.length, 'thread', 'threads')}`}
        </button>
      </div>
      {open || failuresOpen ? <StepDrawer step={step} threads={open} failures={failuresOpen} /> : null}
    </div>
  )
}

/** Fails most / Loops most: the top four steps by one rate. A row opens its step's drawer, with the failures for Fails most and the looped threads for Loops most. */
function SideLineRow({ id, line, first }: { id: string; line: SideLine; first: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  const failing = id === 'fails-most'
  return (
    <div data-testid={`v2-${id}-line`}>
      <div style={st(`display: grid; grid-template-columns: minmax(0, 1fr) 56px 40px; column-gap: 10px; align-items: center; height: 32px; border-top: ${first ? '0' : '1px solid var(--v2-hairline)'}`)}>
        <button type="button" className="v2-ell" aria-expanded={open} aria-label={`${failing ? 'Show recent failures of' : 'Show looped threads of'} ${line.kind}`} title={stepTitle(line.kind)} onClick={() => setOpen((o) => !o)} style={st(`font-family: ${MONO}; font-size: 12px; background: none; border: 0; padding: 0; color: inherit; text-align: left; cursor: pointer`)}>{line.kind}</button>
        <Bar width={line.width} flagged={line.flagged} track="" />
        {figure(line.percent, line.flagged, false)}
      </div>
      <div style={st('font-size: 10px; color: var(--v2-faint); margin-top: -4px; padding-bottom: 4px')}>{line.sample}</div>
      {open ? <StepDrawer step={line.step} threads failures={failing} /> : null}
    </div>
  )
}

function SidePanel({ id, label, side, lines, empty, loading, discuss }: { id: string; label: string; side: string; lines: SideLine[]; empty: string; loading: boolean; discuss: (brief: string) => void }): JSX.Element {
  const ceiling = lines[0]?.ceiling
  return (
    <Panel id={id} label={label} title={label} style={`${FRAME} padding: 22px 24px; position: relative`} loading={loading} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
            <span style={st('flex-grow: 1')}>{`${label.toUpperCase()}`}{bubble}</span>
            <span style={st('font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); font-weight: 400')}>{ceiling === undefined ? side : `${side} · BARS END AT ${ceiling}%`}</span>
          </div>
          <div style={st('margin-top: 8px')}>
            {loading ? <Skeleton label={label.toLowerCase()} rows={SIDE_SKELETON_ROWS} rowHeight={20} gap={26} /> : lines.length === 0 ? <div style={st('font-size: 12px; color: var(--v2-faint); padding: 8px 0')}>{empty}</div> : lines.map((l, i) => <SideLineRow key={l.kind} id={id} line={l} first={i === 0} />)}
          </div>
        </>
      )}
    </Panel>
  )
}

/** docketship#5472: the blocks a panel with no answer draws. A step row is 36 px plus its 1 px rule; a side line is 32 px plus its 14 px sample line. */
const STEP_SKELETON_ROWS = 8
const SIDE_SKELETON_ROWS = 4

/** One clock for every render, so the data effect does not re-run each render. */
const browserClock = (): Date => new Date(browserNow())

export interface StatsV2Props {
  api: StatsApi
  askWhy: AskWhy
  /** The repos the header's filter lists. The hub's statistics carry no repo, so the filter does not change this page. Default: none. */
  repos?: () => Promise<string[]>
  /** The prefs storage for the theme choice. Default: the browser's. */
  storage?: Storage
  now?: () => Date
  /** `GET /api/build` for the MORE menu foot. Default: the hub's. */
  loadBuild?: () => Promise<string | null>
  /** The rows that wait on the owner, for the repo filter's hidden-needs count. Default: the hub's. */
  loadAttention?: () => Promise<AttentionRow[]>
}

export function StatsV2({ api, askWhy, repos, storage, now = browserClock, loadBuild = loadLiveBuild, loadAttention = loadAttentionRows }: StatsV2Props): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const hiddenNeeds = useHiddenNeeds(loadAttention, repoFilter.includes)
  const [windowId, setWindowIdHeld] = useState<WindowId>(windowFromUrl)
  const setWindowId = useCallback((id: WindowId): void => {
    setWindowIdHeld(id)
    windowToUrl(id)
  }, [])
  const [note, setNote] = useState<ReactNode>(null)
  const [all, setAll] = useState(false)
  const [knownRepos, setKnownRepos] = useState<string[]>([])
  const windowOf = WINDOWS.find((w) => w.id === windowId)!

  const discuss = useCallback((brief: string) => startThread(askWhy, brief, setNote), [askWhy])

  useEffect(() => {
    if (repos === undefined) return undefined
    let live = true
    void repos().then((list) => live && setKnownRepos(list), () => undefined)
    return () => {
      live = false
    }
  }, [repos])

  // reqts/page-read-cache.md: the last answer for this window draws at once; an old one is read again in the background.
  const loadStats = useCallback(() => api.stats(new Date(now().getTime() - windowOf.ms).toISOString()), [api, windowOf.ms, now])
  // docketship#5472: a window switch keeps the last window's answer on screen (`carried`) under "Updating…" until the new window's read settles.
  const statsRead = useCachedRead<ReplayStats>(`stats:${windowId}`, loadStats, { pollMs: 0, keepPrevious: true })
  const stats = statsRead.data
  const error = statsRead.failed ? errorText(statsRead.error) : null
  const shownWindow = useRef(windowOf)
  if (!statsRead.carried) shownWindow.current = windowOf
  const loading = stats === null && error === null

  const model = useMemo(() => (stats === null ? null : statsV2Model(stats.rows)), [stats])
  const parts = model === null ? null : statusParts(model)
  const shown = model === null ? [] : all ? model.steps : model.steps.slice(0, STEPS_SHOWN)
  const hidden = model === null ? 0 : model.steps.length - STEPS_SHOWN
  const threshold = `${Math.round(FLAG_RATE * 100)}%`

  return (
    <V2Frame
      active="stats"
      variant="sub"
      choice={choice}
      onPick={pick}
      knownRepos={knownRepos}
      repoFilter={repoFilter}
      loadBuild={loadBuild}
      hiddenNeeds={hiddenNeeds}
      repoScope="Steps cover every repo. The repo filter does not narrow this page."
      moreMenu={<MoreLinks active="stats" />}
    >
      <StatusLine state="STEPS" red={false} lead="STEPS">
        {parts === null ? DASH : parts.steps === 0 ? `0 steps recorded in the ${shownWindow.current.label.toLowerCase()}` : (
          <>
            {`${plural(parts.steps, 'step', 'steps')} in the ${shownWindow.current.label.toLowerCase()} · `}
            {parts.failing === 0 ? `no step fails on ${threshold} or more of its runs` : <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{parts.failing === 1 ? `1 step fails on ${parts.failingFrom ?? threshold} of its runs` : `${parts.failing} fail on ${parts.failingFrom ?? threshold} or more of their runs`}</span>}
            {' · '}
            <span className="v2-dotted" title="A thread loops on a step when the step fires on it more than twice.">{parts.loopTracked === 0 ? '0 loop-tracked steps' : parts.looping === 0 ? 'no step loops' : plural(parts.looping, 'step loops', 'steps loop')}</span>
          </>
        )}
      </StatusLine>
      {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}
      {error === null ? null : (
        <div style={st('display: flex; align-items: baseline; gap: 12px')}>
          <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{error}</p>
          <button type="button" className="v2-ghost" onClick={() => void statsRead.reload()}>Retry reading stats</button>
        </div>
      )}

      <div className="v2-stat-controls" style={st('display: flex; align-items: center; gap: 10px')}>
        <span className="v2-cap" style={st('letter-spacing: 0.05em')}>WINDOW</span>
        <label className="v2-ghost" title="Choose the time window the table covers" style={st('display: inline-flex; align-items: center; gap: 8px; position: relative')}>
          <select aria-label="Window" value={windowId} onChange={(e) => setWindowId(e.target.value as WindowId)} className="v2-stat-window" style={st('padding-right: 16px')}>
            {WINDOWS.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
          </select>
          <span aria-hidden="true" style={st('color: var(--v2-muted); position: absolute; right: 0; pointer-events: none')}>▾</span>
        </label>
        <Updating updating={statsRead.carried} />
        <span style={st('flex-grow: 1')} />
        <span className="v2-cap">EACH ROW IS ONE KIND OF JOURNAL EVENT</span>
      </div>

      <div className="v2-stat-main" style={st('display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 24px 28px; align-items: start')}>
        <Panel id="steps" label="Steps" title="Steps, worst first" style={`${FRAME} padding: 22px 26px 14px; position: relative`} loading={loading} onDiscuss={discuss}>
          {(bubble) => (
            <>
              <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
                <span style={st('flex-grow: 1')}>{'STEPS, WORST FIRST'}{bubble}</span>
                <span style={st(`font-family: ${MONO}; font-size: 18px; font-weight: 400; letter-spacing: 0`)}>{model === null ? DASH : model.steps.length}<small style={st('font-size: 11px; color: var(--v2-faint)')}>{' STEPS'}</small></span>
              </div>
              {model === null ? (loading ? <Skeleton label="steps" rows={STEP_SKELETON_ROWS} rowHeight={20} gap={17} style={st('margin-top: 30px')} /> : <p style={st('font-size: 12px; color: var(--v2-faint)')}>{DASH}</p>) : model.steps.length === 0 ? <p style={st('font-size: 12px; color: var(--v2-faint)')}>No journal events in this window.</p> : (
                <>
                  <div className="v2-stat-head" style={st(`${STEP_GRID}; height: 30px; align-items: end; padding-bottom: 6px; ${HEAD}`)}>
                    <span>STEP</span>
                    <span style={st('text-align: right')}><span className="v2-dotted" title="How many times the step fired in the window.">COUNT</span></span>
                    <span style={st('text-align: right')}><span className="v2-dotted" title="Half of the runs finished faster than this.">MEDIAN</span></span>
                    <span style={st('text-align: right')}><span className="v2-dotted" title="Nine in ten runs finished faster than this.">P90</span></span>
                    <span><span className="v2-dotted" title="Share of runs that ended in failure.">FAILURE RATE</span></span>
                    <span style={st('text-align: right')}><span className="v2-dotted" title="Share of runs the step turned away before starting.">REFUSED</span></span>
                    <span style={st('text-align: right')}><span className="v2-dotted" title="Share of threads where the step fired more than twice.">LOOP RATE</span></span>
                    <span>THREADS</span>
                  </div>
                  {shown.map((step, i) => <StepRow key={step.kind} step={step} first={i === 0} />)}
                  {hidden > 0 ? (
                    <div style={st('display: flex; justify-content: space-between; border-top: 1px solid var(--v2-hairline); padding-top: 12px')}>
                      <button type="button" className="v2-cap" onClick={() => setAll((a) => !a)} style={st('letter-spacing: 0.04em; font: inherit; font-size: 10px; background: none; border: 0; padding: 0; cursor: pointer')}>{all ? 'SHOW FEWER STEPS ‹' : `SHOW ${hidden} MORE STEPS ›`}</button>
                      <span className="v2-cap">{`${shown.length} OF ${model.steps.length}`}</span>
                    </div>
                  ) : null}
                </>
              )}
            </>
          )}
        </Panel>
        <div style={st('display: flex; flex-direction: column; gap: 24px')}>
          <SidePanel id="fails-most" label="Fails most" side="FAILURE RATE" lines={model === null ? [] : sideList(model.steps, 'failure')} empty={model === null ? DASH : model.steps.length === 0 ? NONE_RECORDED : 'No step failed in this window.'} loading={loading} discuss={discuss} />
          <SidePanel id="loops-most" label="Loops most" side="LOOP RATE" lines={model === null ? [] : sideList(model.steps, 'loop')} empty={model === null ? DASH : model.steps.length === 0 ? NONE_RECORDED : parts !== null && parts.loopTracked === 0 ? '0 loop-tracked steps in this window.' : 'No thread looped on a step in this window.'} loading={loading} discuss={discuss} />
        </div>
      </div>
    </V2Frame>
  )
}
