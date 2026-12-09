// STL-10: a story's lifecycle from its row log: stages (Shaping, Building, PR & CI, Merge, Needs you, Held, Done), the processing label inside each stage (working, waiting, stalled, queued), the moves between
// stages with the verb and actor, the inner loops (CI retries, rechecks, empty turns, stalls, queue waits) and the flags (loop, flip-flop, regression, unusual, dead end). `buildLifecycleSummary` adds the lifecycles up.
// Pure: no I/O, no clock beyond `now` (epoch ms). The hub routes `GET /api/rows/{id}/lifecycle` and `GET /api/lifecycle` read the archive and call these.
import { z } from 'zod'
import type { StoryPathEntry } from './story-path.ts'

const STAGES = ['Shaping', 'Building', 'PR & CI', 'Merge', 'Needs you', 'Held', 'Done'] as const
export type Stage = (typeof STAGES)[number]

const LABELS = ['working', 'waiting', 'stalled', 'queued'] as const
export type Label = (typeof LABELS)[number]

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** How long a story may sit in a place that should be moving before it reads as a dead end. */
export const DEAD_END_LIMITS_MS = {
  /** Building, label queued: no thread has picked the story up. */
  buildingQueued: 2 * HOUR_MS,
  /** PR & CI with the PR Red and no thread working on it. */
  redWithoutFix: 1 * HOUR_MS,
  /** Any stage but Needs you and Done, label stalled. */
  stalled: 30 * MINUTE_MS,
  /** Merge: the PR is mergeable or auto and still unmerged. */
  mergeUnmerged: 24 * HOUR_MS,
  /** Held with the same status. */
  heldUnchanged: 3 * 24 * HOUR_MS,
} as const

/** A move off the verb list within this window is flagged unusual; a longer window means the log missed a step in between. */
const UNUSUAL_WINDOW_MS = 2 * MINUTE_MS
/** A move out of a stage and straight back within this time is a flip-flop. */
const FLIP_FLOP_MS = 10 * MINUTE_MS
/** Times the same move, or turns that end alike, that make a loop. */
const LOOP_RUN = 3

/** The stage of a story state. InReview reads the PR status the snapshot records: Mergeable and Auto are Merge, NeedsReview is Needs you, anything else (Draft, Checking, Red, ClosingClosed, unknown) is PR & CI. Null for a state no story has. */
export function stageOf(state: string, prStatus?: string | null): Stage | null {
  switch (state) {
    case 'Define': case 'Repro': case 'Approve': return 'Shaping'
    case 'Ready': return 'Building'
    case 'InReview': return prStatus === 'Mergeable' || prStatus === 'Auto' ? 'Merge' : prStatus === 'NeedsReview' ? 'Needs you' : 'PR & CI'
    case 'Answer': case 'Review': case 'Stopped': case 'DoneClaimed': return 'Needs you'
    case 'Blocked': case 'Deferred': case 'HeldOnHold': case 'HeldMarker': case 'HeldData': case 'HeldExternal': case 'HeldUntrusted': return 'Held'
    case 'ClosedDone': case 'ClosedDropped': case 'ClosedItems': return 'Done'
    default: return null
  }
}

const WORKING_KINDS: ReadonlySet<string> = new Set(['starting', 'working', 'delegating'])
const WAITING_KINDS: ReadonlySet<string> = new Set(['asking', 'question', 'waiting-on'])
const STALLED_KINDS: ReadonlySet<string> = new Set(['stalled', 'silent', 'errored', 'failed', 'missing', 'worktree-missing'])

/** The processing label of a snapshot's work kind. A label is not a stage: it says what the thread side is doing inside whatever stage the story is in. */
export function labelOf(work: string | undefined): Label {
  if (work === undefined) return 'queued'
  if (WORKING_KINDS.has(work)) return 'working'
  if (WAITING_KINDS.has(work)) return 'waiting'
  if (STALLED_KINDS.has(work)) return 'stalled'
  return 'queued'
}

/** The moves a story is expected to make: [verb, from stage, to stage]. A move between two other stages, or a stage pair in none of these, is unusual. */
export const EXPECTED_MOVES: ReadonlyArray<readonly [verb: string, from: Stage, to: Stage]> = [
  ['approve', 'Shaping', 'Building'],
  ['reshape', 'Building', 'Shaping'],
  ['open PR', 'Building', 'PR & CI'],
  ['abandon PR', 'PR & CI', 'Building'],
  ['abandon PR', 'Merge', 'Building'],
  ['pass checks', 'PR & CI', 'Merge'],
  ['recheck', 'Merge', 'PR & CI'],
  ['merge', 'Merge', 'Done'],
  ['close', 'Building', 'Done'],
  ['close', 'Shaping', 'Done'],
  ['close', 'Needs you', 'Done'],
  ['close', 'Held', 'Done'],
  ['force merge', 'PR & CI', 'Done'],
  ['ask you', 'Building', 'Needs you'],
  ['answer', 'Needs you', 'Building'],
  ['escalate', 'PR & CI', 'Needs you'],
  ['escalate', 'Merge', 'Needs you'],
  ['resume PR', 'Needs you', 'PR & CI'],
  ['resume PR', 'Needs you', 'Merge'],
  ['accept done', 'Needs you', 'Done'],
  ['reopen', 'Done', 'Needs you'],
  ['hold', 'Building', 'Held'],
  ['hold', 'Shaping', 'Held'],
  ['hold', 'PR & CI', 'Held'],
  ['hold', 'Merge', 'Held'],
  ['hold', 'Needs you', 'Held'],
  ['release', 'Held', 'Building'],
  ['release', 'Held', 'Shaping'],
  ['release', 'Held', 'PR & CI'],
  ['release', 'Held', 'Merge'],
  ['hand to you', 'Held', 'Needs you'],
]

/** The verb of a move between stages, or 'unusual' when EXPECTED_MOVES lists none. A move from DoneClaimed to Done is `accept done`; the other moves from Needs you to Done are `close`. */
export function verbOf(from: Stage, to: Stage, fromState?: string, fromPrStatus?: string | null): string {
  if (from === 'Needs you' && to === 'Done' && fromState === 'DoneClaimed') return 'accept done'
  // A PR that is not known to be Red, Checking or Draft when the story closes was merged, not forced.
  if (from === 'PR & CI' && to === 'Done') return fromPrStatus === 'Red' || fromPrStatus === 'Checking' || fromPrStatus === 'Draft' ? 'force merge' : 'merge'
  return EXPECTED_MOVES.find(([, f, t]) => f === from && t === to)?.[0] ?? 'unusual'
}

interface LifecycleActor {
  login: string
  type?: string
  marker?: string
}

/** An event that may have caused a move, as the transition entry lists it. `actor` is optional: a later change to the log adds it to webhook causes. */
export interface LifecycleCause {
  kind: string
  ref: string
  at: string
  detail?: string
  actor?: LifecycleActor
}

interface LabelSegment {
  label: Label
  enter: string
  /** Null while the label is current. */
  leave: string | null
  durationMs: number
}

interface StageSegment {
  stage: Stage
  /** The status that entered the stage: the state name, or the PR status for InReview (`unknown` when the snapshot records none). */
  status: string
  enter: string
  leave: string | null
  durationMs: number
  /** The kind of the cause that entered the stage (`op`, `webhook`, ...); null on the log's first look or when the entry lists none. */
  enteredBy: string | null
  labels: LabelSegment[]
}

interface LifecycleMove {
  at: string
  from: Stage
  to: Stage
  /** An EXPECTED_MOVES verb, or 'unusual'. */
  verb: string
  /** `you` (an owner press), a login or `event` (a webhook), `hub` (a timer or sweep), `thread` (a thread ending or T3 event), `unknown` (no cause listed). */
  actor: string
  causeKind: string | null
  cause: LifecycleCause[]
  /** How long the log watched before it saw the move (its observation window); null when the log did not know its start. A longer window means more could have happened unseen. */
  gapMs: number | null
  /** Time in the stage left up to the move; null when the log did not see the story enter it. */
  fromDwellMs: number | null
}

type InnerLoopKind = 'ci-retry' | 'recheck' | 'empty-turn' | 'stall' | 'queue-wait'

interface InnerLoop {
  kind: InnerLoopKind
  stage: Stage | null
  count: number
  /** Time spent: Red before each retry, stalled, or queued. Null for kinds with no time of their own. */
  totalMs: number | null
}

type FlagKind = 'loop' | 'flip-flop' | 'regression' | 'unusual' | 'dead-end'

interface LifecycleFlag {
  kind: FlagKind
  at: string
  stage: Stage | null
  detail: string
  /** For a dead end: how long the story has sat there up to `now`. Null for the other flags. */
  ageMs: number | null
  /** For a dead end: the limit the story passed (a DEAD_END_LIMITS_MS value). Absent for the other flags. */
  limitMs?: number
}

interface LifecycleCurrent {
  stage: Stage
  label: Label
  status: string
  prStatus: string | null
  sinceMs: number
}

export interface StoryLifecycle {
  subject: string | null
  current: LifecycleCurrent | null
  segments: StageSegment[]
  moves: LifecycleMove[]
  loops: InnerLoop[]
  flags: LifecycleFlag[]
  /** Milliseconds in each stage, the last segment running to `now`. */
  stageMs: Record<Stage, number>
}

const CauseSchema = z.object({
  kind: z.string(),
  ref: z.string(),
  at: z.string(),
  detail: z.string().optional(),
  actor: z.object({ login: z.string(), type: z.string().optional(), marker: z.string().optional() }).optional().catch(undefined),
})

const SnapshotSchema = z.object({ state: z.string(), work: z.string().optional().catch(undefined), prStatus: z.string().optional().catch(undefined) })

const TransitionSchema = z.object({
  before: SnapshotSchema.nullable().catch(null),
  after: SnapshotSchema.extend({ rowKind: z.enum(['story', 'epic']).optional().catch(undefined) }),
  window: z.object({ since: z.string().nullable(), until: z.string() }).optional().catch(undefined),
  cause: z.array(CauseSchema).catch([]),
})

interface Point {
  time: number
  at: string
  state: string
  stage: Stage
  label: Label
  prStatus: string | undefined
  status: string
  before: { state: string; stage: Stage; prStatus: string | undefined } | null
  gapMs: number | null
  cause: LifecycleCause[]
}

const statusOf = (state: string, prStatus: string | undefined): string => (state === 'InReview' ? (prStatus ?? 'unknown') : state)

const CAUSE_PRIORITY = ['op', 'webhook', 'ending', 't3', 'sweep', 'tick']

/** The cause that stands for a move: the highest priority kind listed (an owner press before a webhook before a thread ending, then T3, sweep, tick). The entry lists candidates and claims none; this is the one the lifecycle names. */
function chosenCause(cause: readonly LifecycleCause[]): LifecycleCause | null {
  for (const kind of CAUSE_PRIORITY) {
    const hit = cause.find((item) => item.kind === kind)
    if (hit !== undefined) return hit
  }
  return cause[0] ?? null
}

/** The actor of a cause: an op is the owner (`you`); a webhook is its `actor.login` when the log recorded one, else `event`; a sweep or tick is the hub; a thread ending or T3 event is a thread. */
export function actorOf(cause: LifecycleCause | null): string {
  if (cause === null) return 'unknown'
  switch (cause.kind) {
    case 'op': return 'you'
    case 'webhook': return cause.actor?.login ?? 'event'
    case 'sweep': case 'tick': return 'hub'
    case 'ending': case 't3': return 'thread'
    default: return 'unknown'
  }
}

function pointsOf(entries: readonly StoryPathEntry[]): { subject: string | null; points: Point[] } {
  const parsed = entries
    .flatMap((line, index) => {
      if (line.layer !== 'core' || line.kind !== 'transition') return []
      const transition = TransitionSchema.safeParse(line.entry)
      return transition.success && transition.data.after.rowKind !== 'epic' ? [{ line, transition: transition.data, index, time: Date.parse(line.at) }] : []
    })
    .sort((a, b) => a.time - b.time || a.index - b.index)
  const points: Point[] = []
  let subject: string | null = null
  for (const { line, transition, time } of parsed) {
    const { after, before, window } = transition
    const stage = stageOf(after.state, after.prStatus)
    if (stage === null) continue
    const beforeStage = before === null ? null : stageOf(before.state, before.prStatus)
    const gap = window === undefined || window.since === null ? null : Date.parse(window.until) - Date.parse(window.since)
    subject ??= line.subject
    points.push({
      time,
      at: line.at,
      state: after.state,
      stage,
      label: labelOf(after.work),
      prStatus: after.prStatus,
      status: statusOf(after.state, after.prStatus),
      before: before === null || beforeStage === null ? null : { state: before.state, stage: beforeStage, prStatus: before.prStatus },
      gapMs: gap !== null && Number.isFinite(gap) && gap >= 0 ? gap : null,
      cause: transition.cause,
    })
  }
  return { subject, points }
}

function segmentsOf(points: readonly Point[], now: number): StageSegment[] {
  const segments: StageSegment[] = []
  const close = (segment: StageSegment, time: number): void => {
    segment.leave = new Date(time).toISOString()
    segment.durationMs = Math.max(0, time - Date.parse(segment.enter))
    const last = segment.labels[segment.labels.length - 1]
    if (last !== undefined) {
      last.leave = segment.leave
      last.durationMs = Math.max(0, time - Date.parse(last.enter))
    }
  }
  points.forEach((point, i) => {
    const previous = points[i - 1]
    const open = segments[segments.length - 1]
    if (open === undefined || previous === undefined || previous.stage !== point.stage) {
      if (open !== undefined) close(open, point.time)
      const entering = previous === undefined && point.before === null ? null : chosenCause(point.cause)?.kind ?? null
      segments.push({ stage: point.stage, status: point.status, enter: point.at, leave: null, durationMs: 0, enteredBy: entering, labels: [{ label: point.label, enter: point.at, leave: null, durationMs: 0 }] })
      return
    }
    const last = open.labels[open.labels.length - 1]
    if (last !== undefined && last.label !== point.label) {
      last.leave = point.at
      last.durationMs = Math.max(0, point.time - Date.parse(last.enter))
      open.labels.push({ label: point.label, enter: point.at, leave: null, durationMs: 0 })
    }
  })
  const last = segments[segments.length - 1]
  if (last !== undefined) {
    last.durationMs = Math.max(0, now - Date.parse(last.enter))
    for (const label of last.labels) if (label.leave === null) label.durationMs = Math.max(0, now - Date.parse(label.enter))
  }
  return segments
}

function movesOf(points: readonly Point[], segments: readonly StageSegment[]): LifecycleMove[] {
  const moves: LifecycleMove[] = []
  points.forEach((point, i) => {
    const previous = points[i - 1]
    const from = previous === undefined ? point.before : { state: previous.state, stage: previous.stage, prStatus: previous.prStatus }
    if (from === null || from.stage === point.stage) return
    const cause = chosenCause(point.cause)
    // The segment the story leaves is the last one that began before this point.
    const left = [...segments].reverse().find((segment) => segment.stage === from.stage && Date.parse(segment.enter) < point.time)
    moves.push({
      at: point.at,
      from: from.stage,
      to: point.stage,
      verb: verbOf(from.stage, point.stage, from.state, from.prStatus),
      actor: actorOf(cause),
      causeKind: cause?.kind ?? null,
      cause: point.cause,
      gapMs: point.gapMs,
      fromDwellMs: left === undefined || previous === undefined ? null : point.time - Date.parse(left.enter),
    })
  })
  return moves
}

function loopsOf(points: readonly Point[], segments: readonly StageSegment[], moves: readonly LifecycleMove[]): InnerLoop[] {
  const loops: InnerLoop[] = []
  // CI retries: a Red PR that goes back to Checking. The time is what the PR spent Red before each retry.
  let retries = 0
  let redMs = 0
  points.forEach((point, i) => {
    const previous = points[i - 1]
    if (previous === undefined || point.state !== 'InReview' || previous.state !== 'InReview') return
    if (previous.prStatus === 'Red' && point.prStatus === 'Checking') {
      retries += 1
      let start = i - 1
      while (start > 0 && points[start - 1]?.state === 'InReview' && points[start - 1]?.prStatus === 'Red') start -= 1
      redMs += point.time - (points[start]?.time ?? point.time)
    }
  })
  if (retries > 0) loops.push({ kind: 'ci-retry', stage: 'PR & CI', count: retries, totalMs: redMs })
  const rechecks = moves.filter((move) => move.verb === 'recheck').length
  if (rechecks > 0) loops.push({ kind: 'recheck', stage: 'Merge', count: rechecks, totalMs: null })
  let empty = 0
  let stalls = 0
  let stalledMs = 0
  const queued = new Map<Stage, { count: number; ms: number }>()
  for (const segment of segments) {
    segment.labels.forEach((label, j) => {
      if (segment.stage === 'Building' && label.label === 'working' && segment.labels[j + 1]?.label === 'queued') empty += 1
      if (label.label === 'stalled') {
        stalls += 1
        stalledMs += label.durationMs
      }
      if (label.label === 'queued' && (segment.stage === 'Building' || segment.stage === 'PR & CI' || segment.stage === 'Merge')) {
        const known = queued.get(segment.stage) ?? { count: 0, ms: 0 }
        queued.set(segment.stage, { count: known.count + 1, ms: known.ms + label.durationMs })
      }
    })
  }
  if (empty > 0) loops.push({ kind: 'empty-turn', stage: 'Building', count: empty, totalMs: null })
  if (stalls > 0) loops.push({ kind: 'stall', stage: null, count: stalls, totalMs: stalledMs })
  for (const stage of STAGES) {
    const known = queued.get(stage)
    if (known !== undefined) loops.push({ kind: 'queue-wait', stage, count: known.count, totalMs: known.ms })
  }
  return loops
}

function sinceWhile(points: readonly Point[], holds: (point: Point) => boolean): number | null {
  let index = points.length - 1
  const last = points[index]
  if (last === undefined || !holds(last)) return null
  while (index > 0 && holds(points[index - 1] as Point)) index -= 1
  return (points[index] as Point).time
}

function flagsOf(points: readonly Point[], moves: readonly LifecycleMove[], now: number): LifecycleFlag[] {
  const flags: LifecycleFlag[] = []
  // Loop: the same move 3 times, with only its reverse between (A to B, B to A, A to B, B to A, A to B).
  moves.forEach((move, i) => {
    let times = 1
    for (let j = i - 2; j >= 0; j -= 2) {
      const again = moves[j]
      const back = moves[j + 1]
      if (again !== undefined && back !== undefined && again.from === move.from && again.to === move.to && back.from === move.to && back.to === move.from) times += 1
      else break
    }
    if (times === LOOP_RUN) flags.push({ kind: 'loop', at: move.at, stage: move.to, detail: `${move.verb} (${move.from} to ${move.to}) ${LOOP_RUN} times`, ageMs: null })
  })
  // Loop: 3 turns alike. A turn is a working phase and the phase after it; the outcome is that phase's stage and label.
  const phases = points.filter((point, i) => i === 0 || points[i - 1]?.stage !== point.stage || points[i - 1]?.label !== point.label)
  const outcomes = phases.flatMap((phase, i) => (phase.label === 'working' && phases[i + 1] !== undefined ? [phases[i + 1] as Point] : []))
  let alike = 0
  outcomes.forEach((outcome, i) => {
    const previous = outcomes[i - 1]
    alike = previous !== undefined && previous.stage === outcome.stage && previous.label === outcome.label ? alike + 1 : 1
    if (alike === LOOP_RUN) flags.push({ kind: 'loop', at: outcome.at, stage: outcome.stage, detail: `${LOOP_RUN} turns in a row ended at ${outcome.stage} (${outcome.label})`, ageMs: null })
  })
  moves.forEach((move, i) => {
    const previous = moves[i - 1]
    if (previous !== undefined && previous.from === move.to && previous.to === move.from && Date.parse(move.at) - Date.parse(previous.at) <= FLIP_FLOP_MS) {
      flags.push({ kind: 'flip-flop', at: move.at, stage: move.to, detail: `${move.from} to ${move.to} and back within ${Math.round((Date.parse(move.at) - Date.parse(previous.at)) / MINUTE_MS)} min`, ageMs: null })
    }
    if ((move.from === 'Merge' && move.to === 'Building') || move.from === 'Done') flags.push({ kind: 'regression', at: move.at, stage: move.to, detail: `${move.verb}: ${move.from} to ${move.to}`, ageMs: null })
    if (move.verb === 'unusual' && move.gapMs !== null && move.gapMs < UNUSUAL_WINDOW_MS) flags.push({ kind: 'unusual', at: move.at, stage: move.to, detail: `${move.from} to ${move.to} is not an expected move, seen within ${Math.round(move.gapMs / 1000)} s`, ageMs: null })
  })
  const last = points[points.length - 1]
  if (last !== undefined) {
    const dead = (reason: string, holds: (point: Point) => boolean, limit: number): void => {
      const since = sinceWhile(points, holds)
      if (since !== null && now - since >= limit) flags.push({ kind: 'dead-end', at: new Date(since).toISOString(), stage: last.stage, detail: reason, ageMs: now - since, limitMs: limit })
    }
    if (last.stage !== 'Needs you' && last.stage !== 'Done') dead('stalled', (p) => p.label === 'stalled' && p.stage === last.stage, DEAD_END_LIMITS_MS.stalled)
    dead('Building queued with no thread', (p) => p.stage === 'Building' && p.label === 'queued', DEAD_END_LIMITS_MS.buildingQueued)
    dead('PR Red with no fix thread', (p) => p.stage === 'PR & CI' && p.prStatus === 'Red' && p.label !== 'working' && p.label !== 'waiting', DEAD_END_LIMITS_MS.redWithoutFix)
    dead('Merge unmerged', (p) => p.stage === 'Merge', DEAD_END_LIMITS_MS.mergeUnmerged)
    dead('Held unchanged', (p) => p.stage === 'Held' && p.status === last.status, DEAD_END_LIMITS_MS.heldUnchanged)
  }
  return flags.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

/** The lifecycle of one subject from its row log entries (any order; entries that are not core transitions, name no story state, or belong to an epic are ignored). `now` is epoch ms. */
export function buildStoryLifecycle(entries: readonly StoryPathEntry[], now: number): StoryLifecycle {
  const { subject, points } = pointsOf(entries)
  const segments = segmentsOf(points, now)
  const moves = movesOf(points, segments)
  const stageMs = Object.fromEntries(STAGES.map((stage) => [stage, 0])) as Record<Stage, number>
  for (const segment of segments) stageMs[segment.stage] += segment.durationMs
  const last = points[points.length - 1]
  return {
    subject,
    current: last === undefined ? null : { stage: last.stage, label: last.label, status: last.status, prStatus: last.prStatus ?? null, sinceMs: Math.max(0, now - (segments[segments.length - 1] === undefined ? last.time : Date.parse((segments[segments.length - 1] as StageSegment).enter))) },
    segments,
    moves,
    loops: loopsOf(points, segments, moves),
    flags: flagsOf(points, moves, now),
    stageMs,
  }
}

interface StageEdge {
  from: Stage
  to: Stage
  /** The verb of the first move seen on this edge; 'unusual' when EXPECTED_MOVES lists none. */
  verb: string
  count: number
  stories: number
  /** Median time in `from` before the move; null when no move of this edge has a known time. */
  medianFromMs: number | null
}

interface StagePathSummary {
  path: Stage[]
  stories: number
  /** Median time from the first stage's entry to the end (or `now`). */
  medianTotalMs: number
}

interface KindCount {
  kind: string
  stories: number
  total: number
}

interface NeedsYouGroup {
  key: string
  entries: number
  totalMs: number
}

interface StuckStory {
  subject: string
  stage: Stage | null
  /** The story's processing label now. */
  label: Label
  reason: string
  ageMs: number
  /** The limit the story passed. */
  limitMs: number
}

interface BoardCell {
  stage: Stage
  label: Label
  count: number
}

interface BoardStatusCell {
  stage: Stage
  status: string
  count: number
}

/** One story now in a stage, for the v2 flow board's cards. The hub adds `title` from its rows when it holds one. */
interface StageStory {
  /** The log subject, `owner/repo#N`. */
  subject: string
  repo: string
  number: number
  title?: string
  label: Label
  status: string
  /** Time in the stage up to the hub clock. */
  sinceMs: number
  /** True when `sinceMs` passes the median time stories spent in this stage before leaving it, or the story is a dead end. */
  pastDwell: boolean
}

interface StageStories {
  stage: Stage
  /** Newest first, at most STAGE_STORIES_SHOWN. */
  stories: StageStory[]
}

/** The most stories listed per stage on the summary. */
const STAGE_STORIES_SHOWN = 20

export interface LifecycleSummary {
  stories: number
  stageMoves: StageEdge[]
  /** Most stories first. */
  topPaths: StagePathSummary[]
  /** Longest median total time first. */
  slowestPaths: StagePathSummary[]
  loops: KindCount[]
  flags: KindCount[]
  needsYou: { entries: number; totalMs: number; byStatus: NeedsYouGroup[]; byCause: NeedsYouGroup[] }
  /** Dead ends, oldest first. */
  stuck: StuckStory[]
  /** Stories now in each stage and label. */
  board: BoardCell[]
  /** Stories now in each stage by status (the state name, or the PR status for InReview). */
  boardStatuses: BoardStatusCell[]
  /** The stories now in each stage that holds any, in stage order. Absent on a summary built before the field existed. */
  stages?: StageStories[]
}

const PATHS_SHOWN = 5

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const high = sorted[middle] ?? 0
  return sorted.length % 2 === 1 ? high : Math.floor(((sorted[middle - 1] ?? 0) + high) / 2)
}

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** The lifecycles added up: moves between stages with median time in the stage left, the most common and slowest stage paths, loops and flags by kind, Needs-you time by status and entering cause, the dead ends, and the board of stage by label. */
export function buildLifecycleSummary(subjects: readonly StoryLifecycle[], now: number): LifecycleSummary {
  void now
  const edges = new Map<string, { from: Stage; to: Stage; verb: string; count: number; stories: Set<string>; times: number[] }>()
  const paths = new Map<string, { path: Stage[]; totals: number[] }>()
  const loops = new Map<string, { stories: number; total: number }>()
  const flags = new Map<string, { stories: number; total: number }>()
  const byStatus = new Map<string, NeedsYouGroup>()
  const byCause = new Map<string, NeedsYouGroup>()
  const stuck: StuckStory[] = []
  const board = new Map<string, BoardCell>()
  const statuses = new Map<string, BoardStatusCell>()
  const needs = { entries: 0, totalMs: 0 }
  const stageDwells = new Map<Stage, number[]>()
  const current: Array<{ life: StoryLifecycle; id: string; dead: boolean }> = []
  let stories = 0
  subjects.forEach((life, index) => {
    if (life.segments.length === 0) return
    stories += 1
    const id = life.subject ?? `#${index}`
    for (const move of life.moves) {
      const key = `${move.from}\u0000${move.to}`
      const edge = edges.get(key) ?? { from: move.from, to: move.to, verb: move.verb, count: 0, stories: new Set<string>(), times: [] }
      edge.count += 1
      edge.stories.add(id)
      if (move.fromDwellMs !== null) {
        edge.times.push(move.fromDwellMs)
        stageDwells.set(move.from, [...(stageDwells.get(move.from) ?? []), move.fromDwellMs])
      }
      edges.set(key, edge)
    }
    const path = life.segments.map((segment) => segment.stage)
    const pathKey = path.join('\u0000')
    const total = life.segments.reduce((sum, segment) => sum + segment.durationMs, 0)
    const known = paths.get(pathKey) ?? { path, totals: [] }
    known.totals.push(total)
    paths.set(pathKey, known)
    // A story counts once per loop kind; queue-wait has one loop per stage.
    const loopTotals = new Map<string, number>()
    for (const loop of life.loops) loopTotals.set(loop.kind, (loopTotals.get(loop.kind) ?? 0) + loop.count)
    for (const [kind, count] of loopTotals) {
      const entry = loops.get(kind) ?? { stories: 0, total: 0 }
      loops.set(kind, { stories: entry.stories + 1, total: entry.total + count })
    }
    const flagCounts = new Map<string, number>()
    for (const flag of life.flags) flagCounts.set(flag.kind, (flagCounts.get(flag.kind) ?? 0) + 1)
    for (const [kind, count] of flagCounts) {
      const entry = flags.get(kind) ?? { stories: 0, total: 0 }
      flags.set(kind, { stories: entry.stories + 1, total: entry.total + count })
    }
    for (const segment of life.segments) {
      if (segment.stage !== 'Needs you') continue
      needs.entries += 1
      needs.totalMs += segment.durationMs
      for (const [map, key] of [[byStatus, segment.status], [byCause, segment.enteredBy ?? 'none']] as const) {
        const group = map.get(key) ?? { key, entries: 0, totalMs: 0 }
        group.entries += 1
        group.totalMs += segment.durationMs
        map.set(key, group)
      }
    }
    for (const flag of life.flags) if (flag.kind === 'dead-end' && flag.ageMs !== null) stuck.push({ subject: id, stage: flag.stage, label: life.current?.label ?? 'queued', reason: flag.detail, ageMs: flag.ageMs, limitMs: flag.limitMs ?? 0 })
    if (life.current !== null) {
      current.push({ life, id, dead: life.flags.some((flag) => flag.kind === 'dead-end' && flag.ageMs !== null) })
      const key = `${life.current.stage}\u0000${life.current.label}`
      const cell = board.get(key) ?? { stage: life.current.stage, label: life.current.label, count: 0 }
      cell.count += 1
      board.set(key, cell)
      const statusKey = `${life.current.stage}\u0000${life.current.status}`
      const statusCell = statuses.get(statusKey) ?? { stage: life.current.stage, status: life.current.status, count: 0 }
      statusCell.count += 1
      statuses.set(statusKey, statusCell)
    }
  })
  const pathSummaries = [...paths.values()].map((item): StagePathSummary => ({ path: item.path, stories: item.totals.length, medianTotalMs: medianOf(item.totals) ?? 0 }))
  const kindCounts = (map: Map<string, { stories: number; total: number }>): KindCount[] =>
    [...map].map(([kind, value]) => ({ kind, ...value })).sort((a, b) => b.total - a.total || byKey(a.kind, b.kind))
  const groups = (map: Map<string, NeedsYouGroup>): NeedsYouGroup[] => [...map.values()].sort((a, b) => b.totalMs - a.totalMs || byKey(a.key, b.key))
  const stageStories: StageStories[] = []
  for (const stage of STAGES) {
    const items = current.flatMap(({ life, id, dead }): StageStory[] => {
      const now = life.current
      const parsed = /^(.+)#(\d+)$/.exec(id)
      if (now === null || now.stage !== stage || parsed === null) return []
      const usual = medianOf(stageDwells.get(stage) ?? [])
      return [{ subject: id, repo: parsed[1] ?? '', number: Number(parsed[2]), label: now.label, status: now.status, sinceMs: now.sinceMs, pastDwell: dead || (usual !== null && now.sinceMs > usual) }]
    })
    if (items.length === 0) continue
    stageStories.push({ stage, stories: items.sort((a, b) => a.sinceMs - b.sinceMs || byKey(a.subject, b.subject)).slice(0, STAGE_STORIES_SHOWN) })
  }
  return {
    stories,
    stages: stageStories,
    stageMoves: [...edges.values()]
      .map((edge) => ({ from: edge.from, to: edge.to, verb: edge.verb, count: edge.count, stories: edge.stories.size, medianFromMs: medianOf(edge.times) }))
      .sort((a, b) => b.count - a.count || byKey(a.from + a.to, b.from + b.to)),
    topPaths: [...pathSummaries].sort((a, b) => b.stories - a.stories || byKey(a.path.join(), b.path.join())).slice(0, PATHS_SHOWN),
    slowestPaths: [...pathSummaries].sort((a, b) => b.medianTotalMs - a.medianTotalMs || byKey(a.path.join(), b.path.join())).slice(0, PATHS_SHOWN),
    loops: kindCounts(loops),
    flags: kindCounts(flags),
    needsYou: { ...needs, byStatus: groups(byStatus), byCause: groups(byCause) },
    stuck: stuck.sort((a, b) => b.ageMs - a.ageMs || byKey(a.subject, b.subject)),
    boardStatuses: [...statuses.values()].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || b.count - a.count || byKey(a.status, b.status)),
    board: [...board.values()].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || LABELS.indexOf(a.label) - LABELS.indexOf(b.label)),
  }
}
