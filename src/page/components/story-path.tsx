// STL-10: the Path section of a story's or epic's expanded row. The toggle reads the hub's `GET /api/rows/{id}/lifecycle` when it opens (`story-lifecycle-api.ts`) and draws a swimlane: a lane per stage (Shaping,
// Building, PR & CI, Merge, Done, Needs you, Held), time running left to right, a bar for each visit to a stage shaded by processing label, a thin connector for each move, flags as markers, a step list and the
// inner-loop counts. A long quiet gap is compressed and marked with a break.
// Test hooks: `data-lane`, `data-segment`, `data-stage`, `data-label`, `data-legend`, `data-move`, `data-step`, `data-flag`, `data-flag-marker`, `data-inner-loop`, `data-day-tick`, `data-break`.
import { useEffect, useId, useState, type JSX } from 'react'
import type { Stage, StoryLifecycle } from '../../../packages/core/src/story-lifecycle.js'
import type { PageRow } from '../../core/page-rows-types.js'
import { errorMessage } from '../../util/errors.js'
import { dwellText, LABEL_ORDER, LANE_ORDER, round, timeText } from '../lifecycle-format.js'
import { loadStoryLifecycle, type StoryLifecycleResponse } from '../story-lifecycle-api.js'

type PathState = { kind: 'loading' } | { kind: 'ready'; lifecycle: StoryLifecycleResponse } | { kind: 'error'; message: string }

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** An interval between two events longer than this is compressed to `BREAK_WIDTH` and marked. */
const QUIET_MS = 36 * HOUR_MS
const BREAK_WIDTH = 56
const ACTIVE_WIDTH = 760
const MIN_INTERVAL_WIDTH = 3
const GUTTER = 84
const LANE_HEIGHT = 30
const TOP = 8
const AXIS_HEIGHT = 30
/** An hourly axis sets its day labels on a second row, under the hour labels, so it is taller. */
const HOURLY_AXIS_HEIGHT = 34
/** A label bar gets its name and time written inside when it is at least this many px per character of that text, plus padding. */
const LABEL_CHAR_PX = 6
const LABEL_TEXT_PAD = 12
const RIGHT = 16
const BAR_INSET = 5
const MIN_BAR_WIDTH = 3

interface Interval {
  from: number
  to: number
  x: number
  width: number
  quiet: boolean
}

/** The time scale: the breakpoints of the story (every stage and label boundary, every flag, the end) cut time into intervals; an interval longer than QUIET_MS gets a fixed width and a break mark. */
function scaleOf(lifecycle: StoryLifecycle, end: number): { intervals: Interval[]; total: number; xOf: (ms: number) => number } {
  const points = new Set<number>([end])
  for (const segment of lifecycle.segments) {
    points.add(Date.parse(segment.enter))
    if (segment.leave !== null) points.add(Date.parse(segment.leave))
    for (const label of segment.labels) {
      points.add(Date.parse(label.enter))
      if (label.leave !== null) points.add(Date.parse(label.leave))
    }
  }
  for (const flag of lifecycle.flags) points.add(Date.parse(flag.at))
  const times = [...points].filter((ms) => Number.isFinite(ms) && ms <= end).sort((a, b) => a - b)
  const active = times.slice(1).reduce((sum, ms, i) => sum + (ms - (times[i] as number) > QUIET_MS ? 0 : ms - (times[i] as number)), 0)
  const perMs = ACTIVE_WIDTH / Math.max(active, HOUR_MS)
  const intervals: Interval[] = []
  let x = 0
  times.slice(1).forEach((ms, i) => {
    const from = times[i] as number
    const quiet = ms - from > QUIET_MS
    const width = quiet ? BREAK_WIDTH : Math.max(MIN_INTERVAL_WIDTH, (ms - from) * perMs)
    intervals.push({ from, to: ms, x, width, quiet })
    x += width
  })
  const xOf = (ms: number): number => {
    const first = intervals[0]
    if (first === undefined) return 0
    if (ms <= first.from) return GUTTER
    const hit = intervals.find((interval) => ms <= interval.to) ?? (intervals[intervals.length - 1] as Interval)
    const t = Math.min(1, Math.max(0, (ms - hit.from) / (hit.to - hit.from)))
    return GUTTER + hit.x + t * hit.width
  }
  return { intervals, total: x, xOf }
}

const dayLabel = (ms: number): string => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

const hourLabel = (ms: number): string => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric' })
/** A span under this reads by hours; a longer one by days. */
const HOURLY_SPAN_MS = 2 * DAY_MS
/** A span up to this ticks every hour; a longer one every 3 hours. */
const EVERY_HOUR_SPAN_MS = 12 * HOUR_MS

/** Hour ticks of a span under two days: every local hour up to 12 hours of span, every third hour above that, inside the intervals that were not compressed. */
function hourTicks(intervals: readonly Interval[], xOf: (ms: number) => number, span: number): Array<{ x: number; label: string }> {
  const step = span <= EVERY_HOUR_SPAN_MS ? 1 : 3
  const ticks: Array<{ x: number; label: string }> = []
  const seen = new Set<number>()
  for (const interval of intervals) {
    if (interval.quiet) continue
    const at = new Date(interval.from)
    at.setMinutes(0, 0, 0)
    if (at.getTime() < interval.from) at.setHours(at.getHours() + 1)
    for (; at.getTime() <= interval.to; at.setHours(at.getHours() + 1)) {
      // An hour on the boundary of two intervals belongs to both.
      if (at.getHours() % step !== 0 || seen.has(at.getTime())) continue
      seen.add(at.getTime())
      ticks.push({ x: xOf(at.getTime()), label: hourLabel(at.getTime()) })
    }
  }
  return ticks
}

/** Day ticks: the first moment, each local midnight inside an interval that was not compressed, and the end of each compressed interval. */
function dayTicks(intervals: readonly Interval[], xOf: (ms: number) => number, midnights: boolean): Array<{ x: number; label: string }> {
  const first = intervals[0]
  if (first === undefined) return []
  const ticks = [{ x: xOf(first.from), label: dayLabel(first.from) }]
  for (const interval of intervals) {
    if (interval.quiet) {
      ticks.push({ x: xOf(interval.to), label: dayLabel(interval.to) })
      continue
    }
    if (!midnights) continue
    const midnight = new Date(interval.from)
    midnight.setHours(24, 0, 0, 0)
    for (let ms = midnight.getTime(); ms < interval.to; ms += DAY_MS) ticks.push({ x: xOf(ms), label: dayLabel(ms) })
  }
  return ticks
}

const INNER_LOOP_NAMES: Record<string, string> = { 'ci-retry': 'CI retries', recheck: 'rechecks', 'empty-turn': 'empty turns', stall: 'stalls', 'queue-wait': 'queue wait' }

/** The header line: a processing label only for the four working stages; Done reads since when, Needs you what it waits on, Held how long. */
function headerText(current: NonNullable<StoryLifecycle['current']>, enter: string | undefined): string {
  const named = `${current.stage} (${current.status})`
  if (current.stage === 'Done') return enter === undefined ? named : `${named} since ${timeText(enter)}`
  if (current.stage === 'Needs you') return `${named}, waiting on you for ${dwellText(current.sinceMs)}`
  if (current.stage === 'Held') return `${named} for ${dwellText(current.sinceMs)}`
  return `${named}, ${current.label} for ${dwellText(current.sinceMs)}`
}

const causeText = (cause: StoryLifecycle['moves'][number]['cause']): string => (cause.length === 0 ? '-' : cause.map((item) => (item.detail === undefined ? `${item.kind} ${item.ref}` : `${item.kind}: ${item.detail}`)).join('; '))

/** The swimlane of one lifecycle, from `GET /api/rows/{id}/lifecycle`. */
function LifecycleSwimlane({ lifecycle }: { lifecycle: StoryLifecycle }): JSX.Element {
  const id = useId().replace(/[^A-Za-z0-9_-]/g, '')
  if (lifecycle.segments.length === 0) return <p className="story-path-note">No lifecycle recorded for this row.</p>
  const arrow = `swimlane-arrow-${id}`
  const last = lifecycle.segments[lifecycle.segments.length - 1]
  const end = last === undefined ? 0 : last.leave === null ? Date.parse(last.enter) + last.durationMs : Date.parse(last.leave)
  const { intervals, total, xOf } = scaleOf(lifecycle, end)
  const laneTop = (stage: Stage): number => TOP + LANE_ORDER.indexOf(stage) * LANE_HEIGHT
  const lanesBottom = TOP + LANE_ORDER.length * LANE_HEIGHT
  const width = GUTTER + total + RIGHT
  const span = end - Date.parse(lifecycle.segments[0]?.enter ?? '')
  const hourly = span < HOURLY_SPAN_MS
  const height = lanesBottom + (hourly ? HOURLY_AXIS_HEIGHT : AXIS_HEIGHT)
  // Hour labels sit on the first row under the axis; on an hourly axis the day labels take a second row below them.
  const hourTextY = lanesBottom + 15
  const dayTextY = hourly ? lanesBottom + 27 : lanesBottom + 15
  const segmentIndexAt = (at: string): number => lifecycle.segments.findIndex((segment) => Date.parse(segment.enter) === Date.parse(at))
  const { current } = lifecycle
  return (
    <div className="swimlane-wrap">
      {current === null ? null : (
        <div className="swimlane-header">
          <span className="swimlane-current">{headerText(current, last?.enter)}</span>
        </div>
      )}
      <div className="swimlane-scroll">
        <svg className="swimlane" width="100%" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Lifecycle of ${lifecycle.subject ?? 'a story'}, ${lifecycle.segments.length} stage visits`}>
          <defs>
            <marker id={arrow} viewBox="0 0 6 6" refX="5" refY="3" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto">
              <path className="swimlane-arrow" d="M0,0 L6,3 L0,6 z" />
            </marker>
          </defs>
          {LANE_ORDER.map((stage) => (
            <g key={stage} className="swimlane-lane" data-lane={stage}>
              <rect className="swimlane-lane-bg" x={0} y={laneTop(stage)} width={width} height={LANE_HEIGHT} />
              <text className="swimlane-lane-name" x={6} y={laneTop(stage) + LANE_HEIGHT / 2 + 4}>{stage}</text>
              {lifecycle.segments.map((segment, index) => {
                if (segment.stage !== stage) return null
                const x0 = xOf(Date.parse(segment.enter))
                const x1 = segment.leave === null ? xOf(end) : xOf(Date.parse(segment.leave))
                const barWidth = Math.max(MIN_BAR_WIDTH, x1 - x0)
                return (
                  <g key={segment.enter} className="swimlane-segment" data-segment={index} data-stage={stage}>
                    <rect className="swimlane-bar" x={round(x0)} y={laneTop(stage) + BAR_INSET} width={round(barWidth)} height={LANE_HEIGHT - 2 * BAR_INSET} rx="3">
                      <title>{`${stage} (${segment.status}) for ${dwellText(segment.durationMs)}`}</title>
                    </rect>
                    {segment.labels.map((label) => {
                      const l0 = xOf(Date.parse(label.enter))
                      const l1 = label.leave === null ? xOf(end) : xOf(Date.parse(label.leave))
                      const labelWidth = Math.max(MIN_BAR_WIDTH, l1 - l0)
                      const text = `${label.label} ${dwellText(label.durationMs)}`
                      return (
                        <g key={label.enter}>
                          <rect className={`swimlane-label swimlane-label-${label.label}`} data-label={label.label} x={round(l0)} y={laneTop(stage) + BAR_INSET} width={round(labelWidth)} height={LANE_HEIGHT - 2 * BAR_INSET}>
                            <title>{`${label.label} for ${dwellText(label.durationMs)}`}</title>
                          </rect>
                          {labelWidth >= text.length * LABEL_CHAR_PX + LABEL_TEXT_PAD ? (
                            <text className="swimlane-label-text" data-label-text={label.label} x={round(l0 + LABEL_TEXT_PAD / 2)} y={laneTop(stage) + LANE_HEIGHT / 2 + 4}>
                              {text}
                            </text>
                          ) : null}
                        </g>
                      )
                    })}
                  </g>
                )
              })}
            </g>
          ))}
          {intervals
            .filter((interval) => interval.quiet)
            .map((interval) => {
              const x = GUTTER + interval.x + interval.width / 2
              return (
                <g key={interval.from} className="swimlane-break" data-break={dwellText(interval.to - interval.from)}>
                  <path className="swimlane-break-gap" d={`M${round(x - 4)},${TOP} L${round(x + 4)},${lanesBottom}`} />
                  <path className="swimlane-break-line" d={`M${round(x - 7)},${TOP} L${round(x + 1)},${lanesBottom}`} />
                  <path className="swimlane-break-line" d={`M${round(x - 1)},${TOP} L${round(x + 7)},${lanesBottom}`} />
                  <text className="swimlane-break-text" x={round(x)} y={lanesBottom + 20} textAnchor="middle">{`${dwellText(interval.to - interval.from)} quiet`}</text>
                </g>
              )
            })}
          {lifecycle.moves.map((move, index) => {
            const k = segmentIndexAt(move.at)
            if (k < 1) return null
            const x = xOf(Date.parse(move.at))
            const y1 = laneTop(move.from) + LANE_HEIGHT / 2
            const y2 = laneTop(move.to) + LANE_HEIGHT / 2
            const toEdge = y2 > y1 ? laneTop(move.to) + BAR_INSET : laneTop(move.to) + LANE_HEIGHT - BAR_INSET
            return (
              <g key={`${move.at}-${index}`} className="swimlane-move" data-move={index + 1}>
                <path className="swimlane-connector" d={`M${round(x)},${y1} L${round(x)},${toEdge}`} markerEnd={`url(#${arrow})`} />
                <title>{`${move.verb} by ${move.actor}: ${move.from} to ${move.to}`}</title>
              </g>
            )
          })}
          {lifecycle.flags.map((flag, index) => {
            if (flag.stage === null) return null
            const x = xOf(Date.parse(flag.at))
            const y = laneTop(flag.stage) + 5
            return (
              <path key={`${flag.kind}-${flag.at}-${index}`} className={`swimlane-flag swimlane-flag-${flag.kind}`} data-flag-marker={flag.kind} d={`M${round(x)},${y - 5} l5,5 l-5,5 l-5,-5 z`}>
                <title>{`${flag.kind}: ${flag.detail}`}</title>
              </path>
            )
          })}
          <line className="swimlane-axis" x1={GUTTER} x2={width - RIGHT} y1={lanesBottom} y2={lanesBottom} />
          {hourly
            ? hourTicks(intervals, xOf, span).map((tick, index) => (
                <g key={`hour-${index}`} className="swimlane-tick" data-hour-tick={tick.label}>
                  <line x1={round(tick.x)} x2={round(tick.x)} y1={lanesBottom} y2={lanesBottom + 4} />
                  <text x={round(tick.x)} y={hourTextY} textAnchor="middle">{tick.label}</text>
                </g>
              ))
            : null}
          {dayTicks(intervals, xOf, !hourly).map((tick, index) => (
            <g key={`${tick.label}-${index}`} className="swimlane-tick" data-day-tick={tick.label}>
              <line x1={round(tick.x)} x2={round(tick.x)} y1={lanesBottom} y2={lanesBottom + 5} />
              <text x={round(tick.x) + 3} y={dayTextY}>{tick.label}</text>
            </g>
          ))}
        </svg>
      </div>
      <div className="swimlane-legend">
        {LABEL_ORDER.map((label) => (
          <span key={label} className="swimlane-legend-item" data-legend={label}>
            <span className={`swimlane-swatch swimlane-label-${label}`} />
            {label}
          </span>
        ))}
      </div>
      {lifecycle.loops.length === 0 ? null : (
        <div className="swimlane-loops">
          {lifecycle.loops.map((loop) => (
            <span key={`${loop.kind}-${loop.stage ?? ''}`} className="swimlane-loop" data-inner-loop={loop.kind}>
              <strong>{loop.count}</strong>
              {` ${INNER_LOOP_NAMES[loop.kind] ?? loop.kind}${loop.stage === null ? '' : ` in ${loop.stage}`}${loop.totalMs === null ? '' : `, ${dwellText(loop.totalMs)}`}`}
            </span>
          ))}
        </div>
      )}
      {lifecycle.flags.length === 0 ? null : (
        <ul className="swimlane-flags">
          {lifecycle.flags.map((flag, index) => (
            <li key={`${flag.kind}-${flag.at}-${index}`} data-flag={flag.kind}>
              <span className={`swimlane-flag-kind swimlane-flag-${flag.kind}`}>{flag.kind}</span>
              {` ${timeText(flag.at)}: ${flag.detail}${flag.ageMs === null ? '' : `, ${dwellText(flag.ageMs)}${flag.limitMs === undefined ? '' : ` (limit ${dwellText(flag.limitMs)})`}`}`}
            </li>
          ))}
        </ul>
      )}
      {lifecycle.moves.length === 0 ? (
        <p className="story-path-note" data-no-moves>
          No moves yet.
        </p>
      ) : (
      <div className="swimlane-steps-scroll">
      <table className="swimlane-steps">
        <thead>
          <tr>
            <th>Time</th>
            <th>Verb</th>
            <th>Move</th>
            <th>Actor</th>
            <th>Cause</th>
            <th>Gap</th>
          </tr>
        </thead>
        <tbody>
          {lifecycle.moves.map((move, index) => (
            <tr key={`${move.at}-${index}`} data-step={index + 1} data-unusual={move.verb === 'unusual' ? 'true' : 'false'}>
              <td>
                <time dateTime={move.at}>{timeText(move.at)}</time>
              </td>
              <td>{move.verb}</td>
              <td>{`${move.from} → ${move.to}`}</td>
              <td>{move.actor}</td>
              <td>{causeText(move.cause)}</td>
              <td>{dwellText(move.gapMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      )}
    </div>
  )
}

/** What the panel reads of a row: its key, its kind, and the section and need that tell it a move reached the page. A caller with no row of its own passes these three. */
export interface PathPanelRow {
  key: PageRow['key']
  kind: PageRow['kind']
  presentation: Pick<PageRow['presentation'], 'section' | 'need'>
}

export function StoryPathPanel({ row, load = loadStoryLifecycle }: { row: PathPanelRow; load?: (key: string) => Promise<StoryLifecycleResponse> }): JSX.Element {
  const [state, setState] = useState<PathState>({ kind: 'loading' })
  // The row's section and need change when a move reaches the page; the lifecycle reads again then.
  const served = `${row.presentation.section}|${row.presentation.need ?? ''}`
  useEffect(() => {
    let current = true
    load(row.key).then(
      (lifecycle) => current && setState({ kind: 'ready', lifecycle }),
      (error: unknown) => current && setState({ kind: 'error', message: errorMessage(error) }),
    )
    return () => {
      current = false
    }
  }, [row.key, served])

  if (state.kind === 'loading') return <p className="story-path-note">Loading lifecycle…</p>
  if (state.kind === 'error') return <p className="story-path-note">Lifecycle unavailable: {state.message}</p>
  return (
    <div className="story-path-body">
      <LifecycleSwimlane lifecycle={state.lifecycle} />
    </div>
  )
}

