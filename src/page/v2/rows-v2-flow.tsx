import { useEffect, useId, useRef, useState, type KeyboardEvent, type JSX } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { Label, LifecycleSummary, Stage } from '../../../packages/core/src/story-lifecycle.js'
import { errorMessage } from '../../util/errors.js'
import { FlowTab, StuckTab, type BoardFilter } from '../components/flow-view.js'
import { dwellText, LABEL_ORDER, LANE_ORDER } from '../lifecycle-format.js'
import { loadLifecycleSummary, type LifecycleQuery } from '../story-lifecycle-api.js'
import { MONO, st } from './frame.js'
import { Skeleton, Updating } from './skeleton.js'

// The Flow body of /v2 Rows (reqts/mockups/v2-subpages/rows-views.html): FLOW / STUCK / BOARD tabs over the hub's `GET /api/lifecycle`, the same read the current page's Flow view makes.
// Board: seven columns (five stages, Needs you, Held). The hub's summary counts stories per stage and label; the stories past a stage's usual dwell come from its `stuck` list and draw as amber cards.

export type LoadLifecycle = (query: LifecycleQuery) => Promise<LifecycleSummary>

type TabName = 'flow' | 'stuck' | 'board'
/** docketship#5472: `ready` keeps the range and repo its summary answers, and `updating` while the next range's read runs; the last summary stays on screen until that read settles. */
type FlowState = { kind: 'loading' } | { kind: 'ready'; summary: LifecycleSummary; days: number; repo: string | null; updating: boolean } | { kind: 'error'; message: string }

const DAY_MS = 86_400_000
const RANGES: readonly number[] = [7, 30, 90]
const DEFAULT_DAYS = 30
const TABS: ReadonlyArray<{ name: TabName; text: string }> = [
  { name: 'flow', text: 'FLOW' },
  { name: 'stuck', text: 'STUCK' },
  { name: 'board', text: 'BOARD' },
]
const WORKING_STAGES: readonly Stage[] = ['Shaping', 'Building', 'PR & CI', 'Merge']
const STAGE_TITLE: Record<Stage, string> = { Shaping: 'SHAPING', Building: 'BUILDING', 'PR & CI': 'PR & CI', Merge: 'MERGE', Done: 'DONE', 'Needs you': 'NEEDS YOU', Held: 'HELD' }

interface Cell {
  key: string
  text: string
  count: number
  label?: Label
}

function cellsOf(summary: LifecycleSummary, stage: Stage): Cell[] {
  if (WORKING_STAGES.includes(stage)) {
    return LABEL_ORDER.map((label) => ({ key: label, text: label, count: summary.board.find((c) => c.stage === stage && c.label === label)?.count ?? 0, label })).filter((c) => c.count > 0)
  }
  if (stage === 'Done') return []
  return summary.boardStatuses.filter((c) => c.stage === stage).map((c) => ({ key: c.status, text: stage === 'Needs you' && c.status === 'NeedsReview' ? 'PR NeedsReview' : c.status, count: c.count }))
}

/** The board's seven columns before the read answers: a head row over a few cells, in the same boxes the answer fills. */
const FLOW_SKELETON_ROWS = 6
function BoardSkeleton(): JSX.Element {
  return (
    <div className="v2-fboard" data-testid="v2-board-skeleton">
      {LANE_ORDER.map((stage) => (
        <div key={stage} className="v2-fcol" data-board-stage={stage}>
          <Skeleton label={`${STAGE_TITLE[stage].toLowerCase()} column`} rows={4} rowHeight={28} gap={8} />
        </div>
      ))}
    </div>
  )
}

function Board({ summary, onPick }: { summary: LifecycleSummary; onPick: (filter: BoardFilter) => void }): JSX.Element {
  return (
    <>
      <div className="v2-fboard">
        {LANE_ORDER.map((stage) => {
          const total = summary.board.filter((c) => c.stage === stage).reduce((sum, c) => sum + c.count, 0) + (stage === 'Needs you' || stage === 'Held' ? summary.boardStatuses.filter((c) => c.stage === stage).reduce((sum, c) => sum + c.count, 0) : 0)
          const stuck = summary.stuck.filter((s) => s.stage === stage)
          return (
            <div key={stage} className="v2-fcol" data-board-stage={stage}>
              <button type="button" className="v2-fh" title={`Show the stuck stories in ${stage}`} onClick={() => onPick({ stage })}>
                <span style={st('font-weight: 600; letter-spacing: 0.04em; font-size: 12px')}>{STAGE_TITLE[stage]}</span>
                <span data-testid="v2-board-count" style={st(`font-family: ${MONO}; font-size: 12px`)}>{total}</span>
              </button>
              {stuck.map((s) => (
                <div key={s.subject} className="v2-fcard v2-fcard-warn" data-warn="true" title={`${s.reason}: ${dwellText(s.ageMs)} against a usual ${dwellText(s.limitMs)}`}>
                  <div style={st('display: flex; justify-content: space-between; gap: 6px')}>
                    <b style={st(`font-family: ${MONO}; font-size: 11px`)}>{s.subject.replace(/^.*#/, '#')}</b>
                    <span className="v2-tag" style={st('color: var(--v2-amber-text)')}>{s.label.toUpperCase()}</span>
                  </div>
                  <div className="v2-ell2">{s.reason}</div>
                </div>
              ))}
              {cellsOf(summary, stage).map((cell) => (
                <button key={cell.key} type="button" className="v2-fcard v2-fcell" data-board-cell={`${stage}:${cell.key}`} onClick={() => onPick(cell.label === undefined ? { stage } : { stage, label: cell.label })}>
                  <span className="v2-tag" style={st('color: var(--v2-faint)')}>{cell.text.toUpperCase()}</span>
                  <b style={st(`font-family: ${MONO}; font-size: 11px`)}>{cell.count}</b>
                </button>
              ))}
            </div>
          )
        })}
      </div>
      <div className="v2-cap" style={st('margin-top: 10px; text-transform: none; font-size: 11px')}>A column header shows the story count; a cell counts the stories at one processing label. Amber cards have waited past the stage&apos;s usual dwell. Tap a column header to filter the Stuck table.</div>
    </>
  )
}

/** The FLOW / STUCK / BOARD tabs with the 7D / 30D / 90D range, over one lifecycle read per range and repo. `repo` is the one project the hub reads (null: every project); `scope` says in text what the read does not narrow to. */
export function FlowBoard({ load = loadLifecycleSummary, repo = null, scope = null }: { load?: LoadLifecycle; repo?: string | null; scope?: string | null }): JSX.Element {
  const [days, setDays] = useState(DEFAULT_DAYS)
  const [tab, setTab] = useState<TabName>('board')
  const [filter, setFilter] = useState<BoardFilter | null>(null)
  const [state, setState] = useState<FlowState>({ kind: 'loading' })
  useEffect(() => {
    let current = true
    // A range switch keeps the board on screen; another repo's board is not drawn for this one.
    setState((held) => (held.kind === 'ready' && held.repo === repo ? { ...held, updating: true } : { kind: 'loading' }))
    load({ since: new Date(browserNow() - days * DAY_MS).toISOString(), repo }).then(
      (summary) => current && setState({ kind: 'ready', summary, days, repo, updating: false }),
      (error: unknown) => current && setState({ kind: 'error', message: errorMessage(error) }),
    )
    return () => {
      current = false
    }
  }, [days, repo, load])
  // docketship#5474: the tabs are one tab stop; the arrow keys, Home and End move between them and select the one they land on.
  const ids = useId()
  const tabRefs = useRef<Partial<Record<TabName, HTMLButtonElement | null>>>({})
  const onTabKey = (e: KeyboardEvent<HTMLElement>): void => {
    const at = TABS.findIndex((t) => t.name === tab)
    const to = e.key === 'ArrowRight' ? (at + 1) % TABS.length : e.key === 'ArrowLeft' ? (at + TABS.length - 1) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : null
    if (to === null) return
    e.preventDefault()
    const next = TABS[to]!.name
    setTab(next)
    tabRefs.current[next]?.focus()
  }
  return (
    <div className="v2-flow" data-testid="v2-flow" aria-busy={state.kind === 'loading' || (state.kind === 'ready' && state.updating) ? 'true' : undefined}>
      <div style={st('display: flex; gap: 10px; margin-top: 14px; align-items: center; flex-wrap: wrap')}>
        <span className="v2-seg" role="tablist" aria-label="Flow view" onKeyDown={onTabKey}>
          {TABS.map((t) => (
            <button key={t.name} ref={(el) => { tabRefs.current[t.name] = el }} id={`${ids}-tab-${t.name}`} type="button" role="tab" aria-selected={tab === t.name} aria-controls={`${ids}-panel`} tabIndex={tab === t.name ? 0 : -1} onClick={() => setTab(t.name)}>{t.text}</button>
          ))}
        </span>
        <span style={st('flex-grow: 1')} />
        {RANGES.map((range) => (
          <button key={range} type="button" className="v2-chip" aria-pressed={range === days} onClick={() => setDays(range)}>{`${range}D`}</button>
        ))}
        <Updating updating={state.kind === 'ready' && state.updating} />
        <span className="v2-cap">{state.kind === 'ready' ? `${state.summary.stories} STORIES · LAST ${state.days} DAYS` : `LAST ${days} DAYS`}</span>
      </div>
      {scope === null ? null : <p className="v2-cap" data-testid="v2-flow-scope" style={st('margin: 10px 0 0; text-transform: none; font-size: 11px')}>{scope}</p>}
      <div role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-tab-${tab}`}>
      {state.kind === 'loading' ? <div style={st('margin-top: 14px')}>{tab === 'board' ? <BoardSkeleton /> : <Skeleton label="lifecycle" rows={FLOW_SKELETON_ROWS} rowHeight={16} gap={10} />}</div> : null}
      {state.kind === 'error' ? <p role="alert" style={st('margin: 14px 0 0; font-size: 12px; color: var(--v2-red-text)')}>{`Lifecycle unavailable: ${state.message}`}</p> : null}
      {state.kind === 'ready' ? (
        tab === 'board' ? (
          <div style={st('margin-top: 14px')}>
            <Board
              summary={state.summary}
              onPick={(picked) => {
                setFilter(picked)
                setTab('stuck')
              }}
            />
          </div>
        ) : tab === 'stuck' ? (
          <div className="v2-flowtab" style={st('margin-top: 14px')}>
            <StuckTab summary={state.summary} filter={filter} onClear={() => setFilter(null)} />
          </div>
        ) : (
          <div className="v2-flowtab" data-testid="v2-flow-tab" style={st('margin-top: 14px')}>
            <FlowTab summary={state.summary} />
          </div>
        )
      ) : null}
      </div>
    </div>
  )
}
