import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { AttentionRow } from '../../core/attention.js'
import type { ScorecardDay, ScorecardEvent, ScorecardMetric } from '../../core/scorecard.js'
import { loadAttention as loadAttentionRows, loadLiveBuild } from '../attention-api.js'
import { errorText } from '../error-text.js'
import { dueText, type RecurringView } from '../recurring-card.js'
import type { Storage } from '../project-select.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { startThread, type AskWhy } from './busy.js'
import { RememberOpenProvider, useRememberedOpen } from './remembered-open.js'
import { DASH, FRAME, MONO, MoreLinks, Panel, st, StatusLine, useHiddenNeeds, useV2Theme, V2Frame } from './frame.js'
import { Skeleton } from './skeleton.js'
import { EVENTS_SHOWN, pickerLines, scorecardModel, type BarGeom, type CardModel, type EventsPanelModel, type PickerLine, type ScorecardModel } from './scorecard-v2-model.js'
import { useCachedRead } from './read-cache.js'
import './scorecard-v2.css'

// docketship v2 Scorecard (reqts/v2-subpages.md S3): the redesigned Scorecard at `/scorecard?repo=`, beside the current page at `/scorecard`. The markup and styles are the approved mockups'
// (`reqts/mockups/v2-subpages/scorecard.html`, `-768`, `-390`, `-dark`, `scorecard-empty.html`, `-dark`). It reads the same hub scorecard as the current page. The mockup omits the Recurring card
// and the events list's fold; both stay (the owner, 2026-12-02), styled as v2 cards.

const VALUE_COLOR = { amber: '; color: var(--v2-amber-text); font-weight: 700', green: '; color: var(--v2-green-text)', plain: '' } as const
const pagePath = (repo: string): string => `/scorecard?repo=${encodeURIComponent(repo)}`

type Load = (repo: string) => Promise<{ rows: ScorecardDay[]; events: ScorecardEvent[] }>

/** The widest screen the one-column layout reaches, where the events card sits far below the charts (`scorecard-v2.css`). */
const PHONE = '(max-width: 719px)'

/**
 * A card's 14 bars and its dashed normal line, drawn in the mockup's 374 by 70 box. A bar is a button: a click, Enter or Space picks its day for the events panel.
 * The chart is one Tab stop: Tab lands on the selected bar (else today), and Left, Right, Home and End move between the 14 (docketship#5460).
 * A day with no event is a hollow dashed box; a day at 0 is a solid sliver; the picked day carries an underline, which today's full-strength bar does not.
 */
function Chart({ label, scale, bars, normalY, selected, amberToday, onPick }: { label: string; scale: string; bars: BarGeom[]; normalY: number | null; selected: string | null; amberToday: boolean; onPick: (day: string) => void }): JSX.Element {
  const refs = useRef<Array<SVGGElement | null>>([])
  const [rove, setRove] = useState<number | null>(null)
  const selectedIndex = bars.findIndex((b) => b.day === selected)
  const active = Math.min(rove ?? (selectedIndex >= 0 ? selectedIndex : bars.length - 1), bars.length - 1)
  const move = (to: number): void => {
    const next = Math.max(0, Math.min(bars.length - 1, to))
    setRove(next)
    refs.current[next]?.focus()
  }
  const keys = (e: KeyboardEvent, i: number, pick: () => void): void => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); return }
    const to = e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? bars.length - 1 : null
    if (to === null) return
    e.preventDefault()
    move(to)
  }
  return (
    <svg width="100%" height="70" viewBox="0 -3 374 70" preserveAspectRatio="none" role="group" aria-label={`${label}, scale 0 to ${scale}. Left and Right move between days.`} style={st('display: block')}>
      {bars.map((b, i) => {
        const strong = b.today || b.day === selected
        const pick = (): void => onPick(b.day)
        return (
          <g key={b.day} ref={(el) => { refs.current[i] = el }} className="v2-sc-bar" role="button" tabIndex={i === active ? 0 : -1} aria-label={b.label} aria-pressed={b.day === selected} data-testid="v2-scorecard-bar" data-day={b.day} data-kind={b.empty ? 'empty' : 'value'} data-today={b.today ? 'true' : 'false'} onFocus={() => setRove(i)} onClick={pick} onKeyDown={(e) => keys(e, i, pick)}>
            <title>{b.title}</title>
            <rect className="v2-sc-hit" x={b.x - 2} y={-3} width={26.7} height={70} fill="transparent" />
            {b.empty
              ? <rect x={b.x} y={b.y} width={22.7} height={b.height} rx={2} fill="none" stroke="var(--v2-faint)" strokeWidth="1" strokeDasharray="2 2" vectorEffect="non-scaling-stroke" />
              : <rect x={b.x} y={b.y} width={22.7} height={b.height} fill={b.today && amberToday ? 'var(--v2-amber-fill)' : 'var(--v2-text)'} opacity={strong ? 1 : 0.55} />}
            {b.day === selected ? <rect className="v2-sc-sel" x={b.x} y={65} width={22.7} height={2} fill="var(--v2-text)" /> : null}
            <rect className="v2-sc-ring" x={b.x - 2} y={-3} width={26.7} height={70} rx={3} fill="none" />
          </g>
        )
      })}
      {normalY === null ? null : <line x1="0" x2="374" y1={normalY} y2={normalY} stroke="var(--v2-faint)" strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
    </svg>
  )
}

const CARD = `${FRAME} padding: 20px 24px 18px; position: relative`
const upper = (text: string): string => text.toUpperCase()

/** The head, the chart and the footer every card shares. `foot` is the card's last line. */
function CardBody({ title, bubble, value, valueTone, valueTitle, cap, capTitle, chart, axis, scale, foot }: { title: string; bubble: JSX.Element; value: string; valueTone: 'amber' | 'green' | 'plain'; valueTitle: string; cap: string; capTitle: string; chart: JSX.Element; axis: [string, string]; scale: string; foot: JSX.Element }): JSX.Element {
  return (
    <>
      <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
        <span style={st('flex-grow: 1')}>{upper(title)}{bubble}</span>
        <span title={valueTitle} style={st(`font-family: ${MONO}; font-size: 18px; letter-spacing: 0; font-weight: 400${VALUE_COLOR[valueTone]}`)}>{value}</span>
      </div>
      <div className="v2-sc-cap" title={capTitle} style={st('text-align: right; margin-top: 2px; letter-spacing: 0.04em')}>{cap}</div>
      <div style={st('margin-top: 12px')}>{chart}</div>
      <div style={st('display: flex; justify-content: space-between; font-size: 10px; color: var(--v2-faint); margin-top: 3px')}><span>{upper(axis[0])}</span><span>DASHED: 14-DAY NORMAL</span><span>{upper(axis[1])}</span></div>
      <div className="v2-sc-cap" title="The tallest a bar or the dashed line can draw; the bottom is 0." style={st('margin-top: 2px')}>{`SCALE 0 TO ${upper(scale)}`}</div>
      <div style={st('border-top: 1px solid var(--v2-hairline); margin-top: 12px; padding-top: 9px; font-size: 12px; color: var(--v2-muted)')}>{foot}</div>
    </>
  )
}

function MetricCard({ card, selected, onPick, discuss }: { card: CardModel; selected: { metric: ScorecardMetric; day: string }; onPick: (metric: ScorecardMetric, day: string) => void; discuss: (brief: string) => void }): JSX.Element {
  return (
    <div data-testid="v2-scorecard-card" data-metric={card.metric} data-state={card.slipping ? 'slipping' : 'ok'} style={st('display: contents')}>
      <Panel id={`scorecard-${card.metric}`} label={card.name} title={card.name} style={CARD} onDiscuss={discuss}>
        {(bubble) => (
          <CardBody
            title={card.name} bubble={bubble} value={card.valueText} valueTone={card.valueTone} valueTitle={card.valueTitle} cap={card.cap} capTitle={card.capTitle} axis={card.axis} scale={card.scale}
            chart={<Chart label={`${card.name}, last 14 days`} scale={card.scale} bars={card.bars} normalY={card.normalY} selected={selected.metric === card.metric ? selected.day : null} amberToday={card.slipping} onPick={(day) => onPick(card.metric, day)} />}
            foot={card.normalText === null ? <span title={card.normalTitle}>No normal yet: under 5 events in the 14 days before today.</span> : (
              <>
                {'Normal over 14 days: '}<b title={card.normalTitle}>{card.normalText}</b>{'.'}
                {card.worst === null ? null : <>{` ${card.worst.word}: `}<span title={card.worst.title} style={card.worst.amber ? st('color: var(--v2-amber-text); font-weight: 600') : undefined}>{card.worst.text}</span>{'.'}</>}
              </>
            )}
          />
        )}
      </Panel>
    </div>
  )
}

const verdictColor = (verdict: string): string => (verdict === 'miss' ? 'var(--v2-amber-text)' : verdict === 'hit' ? 'var(--v2-green-text)' : 'var(--v2-faint)')

/** The events behind the picked day, four at first, with the fold after them. */
function EventsCard({ panel, repo, onPick, discuss }: { panel: EventsPanelModel; repo: string; onPick: (day: string) => void; discuss: (brief: string) => void }): JSX.Element {
  const [more, setMore] = useState(false)
  const [shownFor, setShownFor] = useState(`${panel.metric}/${panel.day}`)
  // A new pick starts folded again.
  if (shownFor !== `${panel.metric}/${panel.day}`) {
    setShownFor(`${panel.metric}/${panel.day}`)
    setMore(false)
  }
  const shown = more ? panel.events : panel.events.slice(0, EVENTS_SHOWN)
  return (
    <Panel id="scorecard-events" label="Events behind" title={`Events behind the ${panel.short} number`} style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <CardBody
            title={panel.title} bubble={bubble} value={panel.valueText} valueTone="plain" valueTitle={panel.capTitle} cap={panel.cap} capTitle={panel.capTitle} axis={panel.axis} scale={`${panel.scale} events`}
            chart={<Chart label="Events a day, last 14 days" scale={`${panel.scale} events`} bars={panel.bars} normalY={panel.normalY} selected={panel.day} amberToday={false} onPick={onPick} />}
            foot={<>{'Normal over 14 days: '}<b title={panel.normalTitle}>{panel.normalText}</b>{' a day. Click a bar to list its events.'}</>}
          />
          <div aria-live="polite" style={st('margin-top: 6px')}>
            {panel.events.length === 0 ? <p style={st('margin: 8px 0 0; font-size: 12px; color: var(--v2-faint)')}>No event on this day.</p> : null}
            {shown.map((e) => {
              const text = `#${e.number}${e.title === null || e.title === `${repo.toLowerCase()}#${e.number}` ? '' : ` ${e.title}`}`
              const verdict = e.verdict === '' ? 'answered' : e.verdict
              return (
                <a key={e.number} className="v2-sc-event" data-testid="v2-scorecard-event" href={e.url} target="_blank" rel="noreferrer" title={`${text}: ${verdict}${e.detail === null ? '' : `, ${e.detail}`}. Opens the PR on GitHub.`} style={st('display: grid; grid-template-columns: 62px minmax(0, 1fr) auto; column-gap: 10px; align-items: center; height: 32px; border-top: 1px solid var(--v2-hairline)')}>
                  <span style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; color: ${verdictColor(e.verdict)}`)}>{verdict}</span>
                  <span className="v2-ell" style={st('font-size: 12px')}>{text}</span>
                  <span style={st(`font-family: ${MONO}; font-size: 11px; color: var(--v2-faint)`)}>{e.detail ?? ''}</span>
                </a>
              )
            })}
            {panel.events.length > EVENTS_SHOWN ? (
              <div style={st('border-top: 1px solid var(--v2-hairline); padding-top: 10px')}>
                <button type="button" className="v2-sc-cap" aria-expanded={more} onClick={() => setMore((m) => !m)}>{more ? 'SHOW FEWER ‹' : `${panel.events.length - EVENTS_SHOWN} MORE ›`}</button>
              </div>
            ) : null}
          </div>
        </>
      )}
    </Panel>
  )
}

const HOW_TO_READ: ReadonlyArray<JSX.Element> = [
  <><span style={st(`font-family: ${MONO}; color: var(--v2-text)`)}>▮</span>{' One bar is one day. Today is the right-hand bar; the picked day has an underline.'}</>,
  <><span style={st(`font-family: ${MONO}; color: var(--v2-text)`)}>┄</span>{' The dashed line is the 14-day normal. Each chart says where its scale tops out.'}</>,
  <><span style={st('color: var(--v2-amber-fill)')}>▮</span>{' Only today\'s bar turns amber, and only when today runs more than 10% worse than normal.'}</>,
  <><span style={st(`font-family: ${MONO}; color: var(--v2-faint)`)}>▭</span>{' A hollow dashed box is a day with no events. A thin solid line is a day at 0.'}</>,
  <><span style={st('color: var(--v2-green-text); font-weight: 600')}>Green</span>{' text is better than normal by more than 10%. '}<span style={st('color: var(--v2-amber-text); font-weight: 600')}>Amber</span>{' is worse by more than 10%. Plain text is within 10%, or under 5 events today, which reads 5 EVENTS NEEDED.'}</>,
  <>Click a bar, or Tab to a chart and use the arrow keys, Home and End to move along its days and Enter to pick one. The events behind it list in the events card.</>,
]

function Recurring({ repo, load, discuss }: { repo: string; load: (repo: string) => Promise<RecurringView>; discuss: (brief: string) => void }): JSX.Element | null {
  // docketship#5473: open until the viewer folds it, and the browser remembers the choice.
  const [open, setOpen] = useRememberedOpen('scorecard.recurring', undefined, true)
  const loadView = useCallback(() => load(repo), [load, repo])
  const read = useCachedRead<RecurringView>(`recurring:${repo.toLowerCase()}`, loadView, { pollMs: 0 })
  const view = read.data
  const error = read.failed ? errorText(read.error) : null
  if (error !== null) return <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{`The recurring entries were not read: ${error}`}</p>
  if (view === null || view.entries.length === 0) return null
  const cols = 'display: grid; grid-template-columns: minmax(0, 1fr) 130px 180px 170px; column-gap: 16px; align-items: center; min-width: 720px'
  return (
    <Panel id="scorecard-recurring" label="Recurring" title="Recurring" style={`${FRAME} padding: 20px 24px 14px; position: relative`} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
            <span style={st('flex-grow: 1')}>
              <button type="button" aria-expanded={open} title={open ? 'Fold the recurring entries' : 'Show the recurring entries'} onClick={() => setOpen(!open)} style={st('font: inherit; letter-spacing: inherit; text-transform: uppercase; background: none; border: 0; padding: 0; color: inherit')}>
                Recurring<span aria-hidden="true" style={st('margin-left: 6px; color: var(--v2-muted)')}>{open ? '▾' : '▸'}</span>
              </button>{bubble}
            </span>
            <span style={st('font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); font-weight: 400')} title="The entries of the repo file's recurring: list">{`${view.entries.length} SCHEDULED`}</span>
          </div>
          {!open ? null : (
            <div style={st('overflow-x: auto; margin-top: 8px')}>
              <div style={st(`${cols}; height: 30px; align-items: end; padding-bottom: 6px; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint)`)}><span>ENTRY</span><span>CRON (UTC)</span><span>NEXT DUE</span><span>LAST</span></div>
              {view.entries.map((entry) => (
                <div key={entry.id} data-testid="v2-scorecard-recurring-row" style={st(`${cols}; height: 40px; border-top: 1px solid var(--v2-hairline)`)}>
                  <span className="v2-ell" title={entry.title} style={st('font-size: 13px')}>{entry.id}</span>
                  <span title="The cron expression, read in UTC" style={st(`font-family: ${MONO}; font-size: 12px`)}>{entry.cron}</span>
                  <span title={entry.nextDue ?? 'No due time'} style={st('font-size: 12px')}>{dueText(entry.nextDue)}</span>
                  <LastRun repo={repo} last={entry.last} />
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Panel>
  )
}

function LastRun({ repo, last }: { repo: string; last: RecurringView['entries'][number]['last'] }): JSX.Element {
  if (last === null) return <span style={st('font-size: 12px; color: var(--v2-faint)')}>none yet</span>
  if (last.kind === 'skipped') return <span title={last.error ?? 'skipped'} style={st('font-size: 12px; color: var(--v2-amber-text); font-weight: 600')}>{last.error ? `skipped: ${last.error}` : 'skipped'}</span>
  const filed = last.kind === 'filed'
  return (
    <a href={`https://github.com/${repo}/issues/${last.issue}`} target="_blank" rel="noreferrer" title={`Due ${last.dueAt}`} style={st(`font-size: 12px; font-weight: 600; color: ${filed ? 'var(--v2-green-text)' : 'var(--v2-amber-text)'}`)}>
      {filed ? `filed #${last.issue}` : `skipped: #${last.issue} open`}
    </a>
  )
}

/** docketship#5472: the repo page's four panels (three metric cards and the events card) as skeleton blocks until the repo's read answers: a title row over a 14-day chart and its foot line. */
function LoadingCards({ discuss }: { discuss: (brief: string) => void }): JSX.Element {
  return (
    <div className="v2-sc-grid" style={st('display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; align-items: start')}>
      {['metric one', 'metric two', 'metric three', 'events'].map((name) => (
        <div key={name} data-testid="v2-scorecard-loading" aria-busy="true" style={st('display: contents')}>
          <Panel id={`scorecard-loading-${name.replace(' ', '-')}`} label={`Scorecard ${name}`} title="Scorecard" style={CARD} loading onDiscuss={discuss}>
            {() => (
              <>
                <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{'SCORECARD'}</div>
                <Skeleton label={`scorecard ${name}`} rows={5} rowHeight={28} gap={14} style={st('margin-top: 14px')} />
              </>
            )}
          </Panel>
        </div>
      ))}
    </div>
  )
}

/** The mockup's "WHICH REPO?" panel: one row per repo with its 14-day merge sparkline and what is worth a look. */
function Picker({ lines, hidden, error, onRetry, discuss }: { lines: PickerLine[] | null; hidden: number; error: string | null; onRetry: () => void; discuss: (brief: string) => void }): JSX.Element {
  const cols = 'display: grid; grid-template-columns: minmax(0, 1fr) 120px 260px 20px; column-gap: 20px'
  return (
    <Panel id="scorecard-picker" label="Which repo?" title="Which repo?" style={`${FRAME} max-width: 900px; padding: 24px 28px 14px; position: relative`} loading={lines === null && error === null} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
            <span style={st('flex-grow: 1')}>WHICH REPO?{bubble}</span>
            <span style={st('font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); font-weight: 400')}>SCORECARDS ARE PER REPO</span>
          </div>
          <div className="v2-sc-pick-head" style={st(`${cols}; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); height: 30px; align-items: end; padding-bottom: 6px`)}>
            <span>REPO</span>
            <span title="Pull requests merged a day over the last 14 days">MERGED · 14 D</span>
            <span title="The rate furthest past its 14-day normal, if any">WORTH A LOOK</span>
            <span />
          </div>
          {error !== null ? (
            <div style={st('display: flex; align-items: baseline; gap: 12px; padding: 10px 0')}>
              <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{`The scorecard was not read: ${error}`}</p>
              <button type="button" className="v2-ghost" onClick={onRetry}>Retry reading scorecard</button>
            </div>
          ) : lines === null ? <Skeleton label="repos" rows={5} rowHeight={28} gap={24} /> : lines.length === 0 ? <p style={st('font-size: 12px; color: var(--v2-faint)')}>No repo has scorecard events yet.</p> : lines.map((l) => (
            <a key={l.repo} className="v2-sc-pick-row" data-repo={l.repo} href={pagePath(l.repo)} title={`Open the scorecard for ${l.repo}. ${l.title}`} style={st(`${cols}; align-items: center; height: 52px; border-top: 1px solid var(--v2-hairline); position: relative`)}>
              <span className="v2-ell" style={st(`font-weight: ${l.warn ? 600 : 400}`)}>{l.repo}</span>
              {l.points === null
                ? <svg width="120" height="20" viewBox="0 0 120 20" aria-hidden="true"><line x1="0" y1="17" x2="120" y2="17" stroke="var(--v2-dash)" strokeWidth="1.4" strokeDasharray="3 3" /></svg>
                : <svg width="120" height="20" viewBox="0 0 120 20" aria-hidden="true"><polyline fill="none" stroke="var(--v2-text)" strokeWidth="1.4" points={l.points} /></svg>}
              <span className="v2-ell" style={st(`font-size: 12px; ${l.warn ? 'color: var(--v2-amber-text); font-weight: 600' : 'color: var(--v2-muted)'}`)}>{l.text}</span>
              <span style={st('color: var(--v2-muted)')} aria-hidden="true">›</span>
            </a>
          ))}
          {hidden === 0 ? null : <p data-testid="v2-sc-hidden" style={st('margin: 10px 0 0; font-size: 12px; color: var(--v2-faint)')}>{`${hidden} ${hidden === 1 ? 'repo is' : 'repos are'} hidden by the repo filter.`}</p>}
          <div className="v2-sc-cap" style={st('margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--v2-hairline); letter-spacing: 0.04em')}>{'A SCORECARD LINK CARRIES ITS REPO: '}<span style={st(`font-family: ${MONO}; letter-spacing: 0`)}>/scorecard?repo=owner/name</span></div>
        </>
      )}
    </Panel>
  )
}

/** The strip under the status line: this repo, underlined, and a link to each other repo's scorecard. */
function RepoStrip({ repo, known }: { repo: string; known: readonly string[] }): JSX.Element {
  const all = known.some((k) => k.toLowerCase() === repo.toLowerCase()) ? known : [repo, ...known]
  return (
    <nav aria-label="Repos" className="v2-sc-strip" style={st('display: flex; gap: 22px; align-items: baseline; font-size: 12px; color: var(--v2-muted); border-bottom: 1px solid var(--v2-hairline); padding-bottom: 10px; margin-top: -6px')}>
      <span className="v2-sc-cap" style={st('letter-spacing: 0.05em; margin-right: 4px')}>REPO</span>
      {all.map((r) => {
        const current = r.toLowerCase() === repo.toLowerCase()
        return <a key={r} href={pagePath(r)} title={r} aria-current={current ? 'page' : undefined} style={st(current ? 'color: var(--v2-text); font-weight: 600; box-shadow: 0 11px 0 -9.5px var(--v2-text)' : '')}>{current ? r : (r.split('/').at(-1) ?? r)}</a>
      })}
      <span style={st('flex-grow: 1')} />
      <a href="/scorecard" className="v2-sc-cap" title="Pick any repo to see its scorecard">ALL REPOS ›</a>
    </nav>
  )
}

/** One clock for every render, so the data effect does not re-run each render. */
const browserClock = (): Date => new Date(browserNow())

export interface ScorecardV2Props {
  /** The repo in the address; null shows the repo picker. */
  repo: string | null
  /** One repo's day rows and events (`GET /api/scorecard?repo=&days=15&events=true`). */
  load: Load
  /** Every repo's day rows, for the picker. */
  loadAll: () => Promise<ScorecardDay[]>
  /** The repo's recurring entries. Absent: no Recurring card. */
  loadRecurring?: (repo: string) => Promise<RecurringView>
  /** The repos the strip and the picker list besides those with rows. Default: none. */
  repos?: () => Promise<string[]>
  /** Every repo the hub serves, switched on or off (`GET /api/repo-settings`). It tells a mistyped repo from one with no events. Absent or not read: no repo is called untracked. */
  servedRepos?: () => Promise<string[]>
  askWhy: AskWhy
  storage?: Storage
  now?: () => Date
  /** `GET /api/build` for the MORE menu foot. Default: the hub's. */
  loadBuild?: () => Promise<string | null>
  /** The rows that wait on the owner, for the repo filter's hidden-needs count. Default: the hub's. */
  loadAttention?: () => Promise<AttentionRow[]>
}

export function ScorecardV2({ repo, load, loadAll, loadRecurring, repos, servedRepos, askWhy, storage, now = browserClock, loadBuild = loadLiveBuild, loadAttention = loadAttentionRows }: ScorecardV2Props): JSX.Element {
  const { store, choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const hiddenNeeds = useHiddenNeeds(loadAttention, repoFilter.includes)
  const [note, setNote] = useState<ReactNode>(null)
  const [knownRepos, setKnownRepos] = useState<string[]>([])
  const [served, setServed] = useState<string[] | null>(null)
  const [picked, setPicked] = useState<{ metric: ScorecardMetric; day: string } | null>(null)
  const eventsRef = useRef<HTMLDivElement>(null)

  // On a phone the events card sits below every chart; a tap on a metric's bar brings it into view.
  const cueEvents = useCallback((): void => {
    const el = eventsRef.current
    if (el === null || typeof window.matchMedia !== 'function' || !window.matchMedia(PHONE).matches) return
    el.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [])

  const discuss = useCallback((brief: string) => startThread(askWhy, brief, setNote), [askWhy])

  useEffect(() => {
    if (repos === undefined) return undefined
    let live = true
    void repos().then((list) => live && setKnownRepos(list), () => undefined)
    return () => {
      live = false
    }
  }, [repos])

  useEffect(() => {
    if (servedRepos === undefined) return undefined
    let live = true
    void servedRepos().then((list) => live && setServed(list), () => undefined)
    return () => {
      live = false
    }
  }, [servedRepos])

  // reqts/page-read-cache.md: the last answer draws at once; the one the page is not showing sends no read.
  const loadRepo = useCallback(() => load((repo ?? '').toLowerCase()), [load, repo])
  const dataRead = useCachedRead<{ rows: ScorecardDay[]; events: ScorecardEvent[] }>(repo === null ? undefined : `scorecard-page:${repo.toLowerCase()}`, repo === null ? undefined : loadRepo, { pollMs: 0 })
  const allRead = useCachedRead<ScorecardDay[]>(repo === null ? 'scorecard-page:all' : undefined, repo === null ? loadAll : undefined, { pollMs: 0 })
  const data = repo === null ? null : dataRead.data
  const all = repo === null ? allRead.data : null
  const shownRead = repo === null ? allRead : dataRead
  const error = shownRead.failed ? errorText(shownRead.error) : null
  useEffect(() => setPicked(null), [repo, load, loadAll])

  const model: ScorecardModel | null = useMemo(() => (repo === null || data === null ? null : scorecardModel(data.rows, data.events, repo, now())), [repo, data, now])
  const allLines = useMemo(() => (all === null ? null : pickerLines(all, knownRepos, now())), [all, knownRepos, now])
  const lines = useMemo(() => (allLines === null ? null : allLines.filter((l) => repoFilter.includes(l.repo))), [allLines, repoFilter.includes])
  const hiddenRepos = allLines === null || lines === null ? 0 : allLines.length - lines.length
  const selected = picked ?? model?.selected ?? null
  const panel = model === null || selected === null || model.cards.length === 0 ? null : model.events(selected.metric, selected.day)

  // A repo with events is never called untracked: the hub may have stopped serving it inside the 14 days.
  const untracked = repo !== null && model !== null && model.cards.length === 0 && served !== null && !served.some((r) => r.toLowerCase() === repo.toLowerCase())

  const status = ((): JSX.Element | string => {
    if (repo === null) return 'Pick a repo to see its last 14 days'
    if (model === null) return DASH
    if (untracked) return `${repo} · not tracked by this hub`
    if (model.cards.length === 0) return `${repo} · no scorecard events in the last 14 days`
    return (
      <>
        {`${repo} · last 14 days to ${model.today} · `}
        {model.scored === 0
          ? `0 of ${model.cards.length} scored today`
          : model.worse.length === 0
          ? `none of ${model.cards.length} worse than normal`
          : <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`${model.worse.length} of ${model.cards.length} worse than normal: ${model.worse.join(', ')}`}</span>}
        {model.better === 0 ? null : <>{' · '}<span style={st('color: var(--v2-green-text); font-weight: 600')}>{`${model.better} better`}</span></>}
      </>
    )
  })()

  return (
    <RememberOpenProvider store={store}>
    <V2Frame
      active="scorecard"
      variant="sub"
      choice={choice}
      onPick={pick}
      knownRepos={knownRepos}
      repoFilter={repoFilter}
      loadBuild={loadBuild}
      hiddenNeeds={hiddenNeeds}
      moreMenu={<MoreLinks active="scorecard" />}
    >
      <StatusLine state="SCORECARD" red={false} lead="SCORECARD">{status}</StatusLine>
      {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}
      {error === null || repo === null ? null : (
        <div style={st('display: flex; align-items: baseline; gap: 12px')}>
          <p role="alert" style={st('margin: 0; font-size: 12px; color: var(--v2-red-text)')}>{`The scorecard was not read: ${error}`}</p>
          <button type="button" className="v2-ghost" onClick={() => void shownRead.reload()}>Retry reading scorecard</button>
        </div>
      )}

      {repo === null ? <Picker lines={error === null ? lines : null} hidden={error === null ? hiddenRepos : 0} error={error} onRetry={() => void shownRead.reload()} discuss={discuss} /> : (
        <>
          <RepoStrip repo={repo} known={knownRepos} />
          {model === null && error === null ? <LoadingCards discuss={discuss} /> : null}
          {model !== null && model.cards.length === 0 ? (
            <Panel id="scorecard-empty" label="Scorecard" title="Scorecard" style={`${FRAME} padding: 22px 26px; position: relative`} onDiscuss={discuss}>
              {(bubble) => (
                <>
                  <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{'SCORECARD'}{bubble}</div>
                  <p style={st('margin: 8px 0 0; font-size: 12px; color: var(--v2-faint)')}>{untracked ? <>{`This hub does not track ${repo}. Check the spelling, or `}<a href="/scorecard" style={st('color: inherit; text-decoration: underline')}>pick a repo</a>.</> : 'No scorecard events for this repo in the last 14 days.'}</p>
                </>
              )}
            </Panel>
          ) : null}
          {model !== null && model.cards.length > 0 && selected !== null && panel !== null ? (
            <div className="v2-sc-grid" style={st('display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; align-items: start')}>
              {model.cards.map((card) => <MetricCard key={card.metric} card={card} selected={selected} onPick={(metric, day) => { setPicked({ metric, day }); cueEvents() }} discuss={discuss} />)}
              <div ref={eventsRef} style={st('scroll-margin-top: 12px; min-width: 0')}>
                <EventsCard panel={panel} repo={repo} onPick={(day) => setPicked({ metric: panel.metric, day })} discuss={discuss} />
              </div>
              <Panel id="scorecard-how" label="How to read" title="How to read the scorecard" style={CARD} onDiscuss={discuss}>
                {(bubble) => (
                  <>
                    <div style={st('font-weight: 600; letter-spacing: 0.04em')}>{'HOW TO READ'}{bubble}</div>
                    <div style={st('display: flex; flex-direction: column; gap: 9px; margin-top: 12px; font-size: 12px; color: var(--v2-muted)')}>
                      {HOW_TO_READ.map((line, i) => <div key={i}>{line}</div>)}
                    </div>
                  </>
                )}
              </Panel>
            </div>
          ) : null}
          {loadRecurring === undefined || untracked ? null : <Recurring repo={repo} load={loadRecurring} discuss={discuss} />}
        </>
      )}
    </V2Frame>
    </RememberOpenProvider>
  )
}
