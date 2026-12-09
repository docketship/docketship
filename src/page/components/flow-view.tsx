// STL-10: the Flow view of the picker, over all stories, read from the hub's `GET /api/lifecycle` (`story-lifecycle-api.ts`). Three tabs. Flow: the stages as boxes (Shaping, Building, PR & CI, Merge, Done on one row,
// Needs you and Held below), the observed moves as edges whose stroke grows with the square root of their count, the top and slowest stage paths, loop counts and the Needs-you breakdown. Stuck: the dead ends,
// oldest first, each opening its story's swimlane. Board: a column per stage with a count per processing label; a cell filters the Stuck table.
// Test hooks: `data-tab`, `data-stage-box`, `data-edge`, `data-count`, `data-unusual`, `data-edge-label`, `data-top-path`, `data-slow-path`, `data-loop-kind`, `data-needs-status`, `data-needs-cause`, `data-stuck`,
// `data-board-stage`, `data-board-cell`.
import { Fragment, useEffect, useId, useRef, useState, type JSX, type RefObject } from 'react'
import type { Label, LifecycleSummary, Stage } from '../../../packages/core/src/story-lifecycle.js'
import { isNarrowFlow, layoutFlow } from '../lifecycle-layout.js'
import { dwellText, LANE_ORDER, movesText, round } from '../lifecycle-format.js'
import { StoryPathPanel } from './story-path.js'
import { Button } from './ui/button.js'

export interface BoardFilter {
  stage: Stage
  /** Set by a processing-label cell of a working stage; absent when a whole stage was chosen. */
  label?: Label
}

/** A stroke is `BASE_WIDTH` plus `WIDTH_PER_ROOT` for each unit of the square root of the edge's count. */
const BASE_WIDTH = 1
const WIDTH_PER_ROOT = 1.5
const strokeOf = (count: number): number => round(BASE_WIDTH + WIDTH_PER_ROOT * Math.sqrt(count))
const ARROW = 8


const KIND_NAMES: Record<string, string> = { 'ci-retry': 'CI retries', recheck: 'rechecks', 'empty-turn': 'empty turns', stall: 'stalls', 'queue-wait': 'queue waits', loop: 'loops', 'flip-flop': 'flip-flops', regression: 'regressions', unusual: 'unusual moves', 'dead-end': 'dead ends' }
const kindName = (kind: string): string => KIND_NAMES[kind] ?? kind
const storiesText = (count: number): string => `${count} ${count === 1 ? 'story' : 'stories'}`

/** The label of an edge: verb, count and median gap; the count alone in a container narrower than the one-row layout (`isNarrowFlow`), where the verb and gap stay in the edge's title. */
function edgeLabelText(edge: LifecycleSummary['stageMoves'][number], narrow = false): string {
  if (narrow) return `x${edge.count}`
  return edge.medianFromMs === null ? `${edge.verb} x${edge.count}` : `${edge.verb} x${edge.count}, ${dwellText(edge.medianFromMs)}`
}

/** The width the diagram lays out for when the container cannot be measured (a test, or a browser with no ResizeObserver). */
const FALLBACK_WIDTH = 1000
/** Box names are drawn at this size, in panel pixels; edge labels at LABEL_FONT. */
const BOX_FONT = 12
const LABEL_FONT = 11

/** The width of `ref`'s element, kept current with a ResizeObserver; `FALLBACK_WIDTH` until it reports. */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(FALLBACK_WIDTH)
  useEffect(() => {
    const element = ref.current
    if (element === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width
      if (next !== undefined && next > 0) setWidth(Math.floor(next))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return width
}

function LifecycleDiagram({ summary }: { summary: LifecycleSummary }): JSX.Element {
  const wrap = useRef<HTMLDivElement>(null)
  const measured = useWidth(wrap)
  const id = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const arrow = `flow-arrow-${id}`
  const arrowUnusual = `flow-arrow-unusual-${id}`
  const narrow = isNarrowFlow(measured)
  const layout = layoutFlow(summary.stageMoves.map((edge) => ({ from: edge.from, to: edge.to, text: edgeLabelText(edge, narrow) })), measured)
  const { viewBox } = layout
  return (
    <div className="flow-diagram-scroll" ref={wrap}>
    <svg className="flow-diagram" width={viewBox.width} height={viewBox.height} viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`} role="img" aria-label={`Lifecycle flow of ${storiesText(summary.stories)} through the stages`}>
      <defs>
        {[
          [arrow, 'flow-arrow'],
          [arrowUnusual, 'flow-arrow flow-arrow-unusual'],
        ].map(([markerId, className]) => (
          <marker key={markerId} id={markerId} viewBox="0 0 6 6" refX="5" refY="3" markerWidth={ARROW} markerHeight={ARROW} markerUnits="userSpaceOnUse" orient="auto">
            <path className={className} d="M0,0 L6,3 L0,6 z" />
          </marker>
        ))}
      </defs>
      {summary.stageMoves.map((edge, index) => {
        const unusual = edge.verb === 'unusual'
        return (
          <path
            key={`${edge.from}\u0000${edge.to}`}
            className={unusual ? 'flow-edge flow-edge-unusual' : 'flow-edge'}
            data-edge={`${edge.from}>${edge.to}`}
            data-count={edge.count}
            data-unusual={unusual ? 'true' : 'false'}
            strokeWidth={strokeOf(edge.count)}
            d={layout.edges[index]?.d}
            markerEnd={`url(#${unusual ? arrowUnusual : arrow})`}
          >
            <title>{`${edge.verb}: ${edge.from} to ${edge.to}, ${movesText(edge.count)} by ${storiesText(edge.stories)}, median ${edge.medianFromMs === null ? 'unknown' : dwellText(edge.medianFromMs)} in ${edge.from} before the move`}</title>
          </path>
        )
      })}
      {LANE_ORDER.map((stage) => {
        const box = layout.boxes[stage]
        return (
          <g key={stage} className="flow-box" data-stage-box={stage}>
            <rect x={box.x} y={box.y} width={box.w} height={box.h} rx="6" />
            <text x={box.x + box.w / 2} y={box.y + box.h / 2 + 4} fontSize={BOX_FONT} textAnchor="middle">{stage}</text>
          </g>
        )
      })}
      {summary.stageMoves.map((edge, index) => {
        const label = layout.edges[index]?.label
        if (label === undefined) return null
        return (
          <g key={`${edge.from}\u0000${edge.to}`} className="flow-edge-label" data-edge-label={`${edge.from}>${edge.to}`}>
            <rect className="flow-edge-label-bg" x={label.x} y={label.y} width={label.w} height={label.h} rx="3" />
            <text className="flow-edge-label-text" x={round(label.x + label.w / 2)} y={round(label.y + label.h - 4)} fontSize={LABEL_FONT} textAnchor="middle">{edgeLabelText(edge, narrow)}</text>
          </g>
        )
      })}
    </svg>
    </div>
  )
}

function PathList({ title, hook, paths }: { title: string; hook: string; paths: LifecycleSummary['topPaths'] }): JSX.Element {
  return (
    <div className="flow-paths">
      <h3 className="flow-heading">{title}</h3>
      {paths.length === 0 ? (
        <p className="flow-note">No path in this range.</p>
      ) : (
        <ol>
          {paths.map((item) => (
            <li key={item.path.join('\u0000')} {...{ [hook]: '' }}>{`${item.path.join(' → ')}: ${storiesText(item.stories)}, median ${dwellText(item.medianTotalMs)}`}</li>
          ))}
        </ol>
      )}
    </div>
  )
}

export function FlowTab({ summary }: { summary: LifecycleSummary }): JSX.Element {
  const { needsYou } = summary
  return (
    <div className="flow-tab">
      <LifecycleDiagram summary={summary} />
      <PathList title="Top paths" hook="data-top-path" paths={summary.topPaths} />
      <PathList title="Slowest paths" hook="data-slow-path" paths={summary.slowestPaths} />
      <h3 className="flow-heading">Loops</h3>
      {summary.loops.length === 0 && summary.flags.length === 0 ? (
        <p className="flow-note">No inner loop in this range.</p>
      ) : (
        <ul className="flow-loops">
          {summary.loops.map((loop) => (
            <li key={`loop-${loop.kind}`} data-loop-kind={loop.kind}>{`${kindName(loop.kind)}: ${loop.total} in ${storiesText(loop.stories)}`}</li>
          ))}
          {summary.flags.map((flag) => (
            <li key={`flag-${flag.kind}`} data-flag-kind={flag.kind}>{`${kindName(flag.kind)}: ${flag.total} in ${storiesText(flag.stories)}`}</li>
          ))}
        </ul>
      )}
      <h3 className="flow-heading">Needs you</h3>
      <p className="flow-note">{`${needsYou.entries} ${needsYou.entries === 1 ? 'entry' : 'entries'}, ${dwellText(needsYou.totalMs)} in all`}</p>
      <div className="flow-needs">
        <ul>
          {needsYou.byStatus.map((group) => (
            <li key={group.key} data-needs-status={group.key}>{`${group.key}: ${group.entries} ${group.entries === 1 ? 'entry' : 'entries'}, ${dwellText(group.totalMs)}`}</li>
          ))}
        </ul>
        <ul>
          {needsYou.byCause.map((group) => (
            <li key={group.key} data-needs-cause={group.key}>{`entered by ${group.key}: ${group.entries} ${group.entries === 1 ? 'entry' : 'entries'}, ${dwellText(group.totalMs)}`}</li>
          ))}
        </ul>
      </div>
    </div>
  )
}

export function StuckTab({ summary, filter, onClear }: { summary: LifecycleSummary; filter: BoardFilter | null; onClear: () => void }): JSX.Element {
  const [open, setOpen] = useState<string | null>(null)
  const rows = summary.stuck.filter((item) => filter === null || (item.stage === filter.stage && (filter.label === undefined || item.label === filter.label)))
  return (
    <div className="flow-tab">
      {filter === null ? null : (
        <p className="flow-stuck-filter">
          {`Showing ${filter.stage}${filter.label === undefined ? '' : `, ${filter.label}`} `}
          <Button variant="outline" size="compact" className="sm:text-xs" onClick={onClear}>Clear filter</Button>
        </p>
      )}
      {rows.length === 0 ? (
        <p className="flow-note flow-stuck-empty">{filter === null ? 'No story is stuck.' : `No stuck story in ${filter.stage}${filter.label === undefined ? '' : `, ${filter.label}`}.`}</p>
      ) : (
        <div className="flow-table-scroll">
        <table className="flow-table flow-stuck">
          <thead>
            <tr>
              <th>Story</th>
              <th>Stage</th>
              <th>Label</th>
              <th>Reason</th>
              <th>Age</th>
              <th>Limit</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((item) => (
              <Fragment key={item.subject}>
                <tr data-stuck={item.subject}>
                  <td>
                    <Button variant="outline" size="compact" className="flow-stuck-open sm:text-xs" aria-expanded={open === item.subject} onClick={() => setOpen((was) => (was === item.subject ? null : item.subject))}>
                      {item.subject}
                    </Button>
                  </td>
                  <td>{item.stage ?? '-'}</td>
                  <td>{item.label}</td>
                  <td>{item.reason}</td>
                  <td>{dwellText(item.ageMs)}</td>
                  <td>{dwellText(item.limitMs)}</td>
                </tr>
                {open === item.subject ? (
                  <tr className="flow-stuck-swimlane">
                    <td colSpan={6}>
                      <StoryPathPanel row={{ key: `story:${item.subject}`, kind: 'story', presentation: { section: 'ready' } }} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </div>
  )
}




