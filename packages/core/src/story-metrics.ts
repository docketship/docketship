// STL-5: story paths, loops and time in state, computed from the row log's transition entries. Pure: no I/O, no clock. The CLI (src/cli/commands/metrics-paths-cli.ts) reads the archive and builds the points.
import { EPIC_STATES } from './epic-rows.ts'
import { STORY_STATES, type StoryStateName } from './story-rows.ts'

/** Who a story waits on in a state: the owner (a question, an approval, a stop), the machine (a build or a review that is running), a hold, another story or a date, or nobody (closed). */
export type WaitClass = 'owner' | 'machine' | 'held' | 'waiting' | 'closed'

export const WAIT_CLASSES: readonly WaitClass[] = ['owner', 'machine', 'held', 'waiting', 'closed']

/** Each story state in exactly one class (a test pins this to `STORY_STATES`). An epic-only state (Proposed, Verify) has no class and reads `unclassified` in the split. */
export const WAIT_CLASS: Readonly<Record<WaitClass, readonly StoryStateName[]>> = {
  owner: ['Approve', 'Answer', 'Review', 'Repro', 'Define', 'Stopped', 'DoneClaimed'],
  machine: ['Ready', 'InReview'],
  held: ['HeldOnHold', 'HeldMarker', 'HeldData', 'HeldExternal', 'HeldUntrusted'],
  waiting: ['Blocked', 'Deferred'],
  closed: ['ClosedDone', 'ClosedDropped', 'ClosedItems'],
}

const CLASS_OF: ReadonlyMap<string, WaitClass> = new Map(WAIT_CLASSES.flatMap((name) => WAIT_CLASS[name].map((state): [string, WaitClass] => [state, name])))
/** True for the states a story ends in (`closed` wait class). */
export const isClosedState = (state: string): boolean => CLASS_OF.get(state) === 'closed'
const STORY_SET: ReadonlySet<string> = new Set(STORY_STATES)
const EPIC_SET: ReadonlySet<string> = new Set(EPIC_STATES)

/** One transition entry of the row log's `core` layer: the subject's state changed `from` (null on the log's first look) `to` at `at`. `windowMs` is the entry's observation window, null when the log did not know its start. `at` is an ISO time. */
export interface PathPoint {
  subject: string
  at: string
  from: string | null
  to: string
  windowMs: number | null
  /** The row kind the entry records (`after.rowKind`); absent on entries written before STL-5. */
  rowKind?: 'story' | 'epic'
}

export interface PathMetricsOptions {
  /** How many of the most common paths `paths` lists. */
  top: number
}

export interface PathStat {
  path: string[]
  /** Subjects that took this path. */
  subjects: number
  /** Subjects that ended in a closed state: all of `subjects` when the path ends in one, else 0. */
  completed: number
  open: number
  /** Clock time from a subject's first record to its last transition, over the completed subjects; null when there are none. */
  medianMs: number | null
  p90Ms: number | null
  /** Sum over the path's states of (visits - 1). */
  loops: number
}

export interface StateStat {
  state: string
  waitClass: WaitClass | null
  visits: number
  /** Re-entries by one subject: for each subject, its visits to this state minus one, summed. */
  loops: number
  /** Visits that ended in a later transition. A subject's last visit is open and has no dwell. */
  finished: number
  medianMs: number | null
  p90Ms: number | null
  totalMs: number
}

export interface WaitClassStat {
  waitClass: WaitClass | 'unclassified'
  visits: number
  totalMs: number
  /** `totalMs` over the dwell of every class; 0 when there is no dwell. */
  share: number
}

export interface PathMetrics {
  subjects: number
  /** Entries that started a visit. Each is one transition into its `to` state. */
  visits: number
  /** Entries left out because they did not change the subject's state: `from` equals `to`, or `to` is the state of the subject's last visit. */
  sameState: number
  completed: number
  open: number
  /** Distinct paths, before `top` cuts the list. */
  pathCount: number
  paths: PathStat[]
  states: StateStat[]
  waitClasses: WaitClassStat[]
  totalDwellMs: number
  /** Median and p90 of the observation windows of the entries that started a visit: how far off a state's start time can be. */
  timingError: { n: number; medianMs: number | null; p90Ms: number | null }
}

/**
 * `story` when every state is a story state, `epic` when every state is an epic state and at least one is not a story state, else null. A subject that visited only shared names (Ready, Answer, ClosedDone)
 * reads as a story, since the row log's entry does not say whether its row is a story or an epic.
 */
export function kindOfStates(states: Iterable<string>): 'story' | 'epic' | null {
  const all = [...states]
  if (all.every((state) => STORY_SET.has(state))) return 'story'
  return all.every((state) => EPIC_SET.has(state)) ? 'epic' : null
}

/** A subject's kind, and whether an entry recorded it (`recorded`) or it was read from the state names. */
export interface SubjectKindResult {
  kind: 'story' | 'epic' | null
  recorded: boolean
}

/**
 * The kind a subject's entries record (`rowKind`; a row never changes kind, so one entry that carries it settles the subject, and entries written before STL-5 add nothing). Entries that record both
 * kinds give null. When no entry records a kind, `kindOfStates` reads it from the state names.
 */
export function kindOfSubject(points: readonly Pick<PathPoint, 'to' | 'rowKind'>[]): SubjectKindResult {
  const recorded = new Set(points.flatMap((point) => (point.rowKind === undefined ? [] : [point.rowKind])))
  if (recorded.size === 0) return { kind: kindOfStates(points.map((point) => point.to)), recorded: false }
  const [only] = recorded
  return { kind: recorded.size === 1 && only !== undefined ? only : null, recorded: true }
}

/** The middle value of an ascending list: the mean of the two middle values for an even count. */
function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  const high = sorted[mid]
  const low = sorted[sorted.length % 2 === 0 ? mid - 1 : mid]
  return high === undefined || low === undefined ? null : (low + high) / 2
}

/** Nearest-rank 90th percentile of an ascending list. */
function p90(sorted: readonly number[]): number | null {
  return sorted.length === 0 ? null : (sorted[Math.ceil(sorted.length * 0.9) - 1] ?? null)
}

const ascending = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b)

/** One visit of a subject to a state: the entry that started it, and the time to the subject's next visit. */
export interface Visit {
  state: string
  at: number
  /** Time to the subject's next visit; null for its last. */
  dwellMs: number | null
  /** STL-7: the position in `points` of the entry that started the visit. */
  index: number
}

/** Visits of one subject, oldest first, and the entries it left out. */
export function visitsOf(points: readonly PathPoint[]): { visits: Visit[]; windows: Array<number | null>; skipped: number } {
  const ordered = points.map((point, index) => ({ point, index, time: Date.parse(point.at) })).sort((a, b) => a.time - b.time || a.index - b.index)
  const visits: Visit[] = []
  const windows: Array<number | null> = []
  let skipped = 0
  for (const { point, index, time } of ordered) {
    if ((point.from !== null && point.from === point.to) || visits[visits.length - 1]?.state === point.to) {
      skipped += 1
      continue
    }
    const last = visits[visits.length - 1]
    if (last !== undefined) last.dwellMs = time - last.at
    visits.push({ state: point.to, at: time, dwellMs: null, index })
    windows.push(point.windowMs)
  }
  return { visits, windows, skipped }
}

/** Paths, loops and dwell for the subjects in `points` (any order). A path starts at the first state the points show for a subject. */
export function computePathMetrics(points: readonly PathPoint[], options: PathMetricsOptions): PathMetrics {
  const bySubject = new Map<string, PathPoint[]>()
  for (const point of points) bySubject.set(point.subject, [...(bySubject.get(point.subject) ?? []), point])

  const states = new Map<string, { visits: number; loops: number; dwells: number[] }>()
  const paths = new Map<string, { path: string[]; subjects: number; loops: number; durations: number[] }>()
  const classes = new Map<WaitClass | 'unclassified', { visits: number; totalMs: number }>()
  const windows: number[] = []
  let subjectCount = 0
  let visitCount = 0
  let sameState = 0
  let completed = 0
  let open = 0

  for (const subjectPoints of bySubject.values()) {
    const found = visitsOf(subjectPoints)
    sameState += found.skipped
    if (found.visits.length === 0) continue
    subjectCount += 1
    visitCount += found.visits.length
    for (const window of found.windows) if (window !== null) windows.push(window)

    const perState = new Map<string, number>()
    for (const visit of found.visits) {
      perState.set(visit.state, (perState.get(visit.state) ?? 0) + 1)
      const stat = states.get(visit.state) ?? { visits: 0, loops: 0, dwells: [] }
      stat.visits += 1
      if (visit.dwellMs !== null) stat.dwells.push(visit.dwellMs)
      states.set(visit.state, stat)
      const name = CLASS_OF.get(visit.state) ?? 'unclassified'
      const bucket = classes.get(name) ?? { visits: 0, totalMs: 0 }
      bucket.visits += 1
      bucket.totalMs += visit.dwellMs ?? 0
      classes.set(name, bucket)
    }
    let loops = 0
    for (const [state, count] of perState) {
      loops += count - 1
      const stat = states.get(state)
      if (stat !== undefined) stat.loops += count - 1
    }

    const path = found.visits.map((visit) => visit.state)
    const key = path.join('\u0000')
    const entry = paths.get(key) ?? { path, subjects: 0, loops, durations: [] }
    entry.subjects += 1
    const first = found.visits[0]
    const last = found.visits[found.visits.length - 1]
    if (first !== undefined && last !== undefined && CLASS_OF.get(last.state) === 'closed') {
      completed += 1
      entry.durations.push(last.at - first.at)
    } else open += 1
    paths.set(key, entry)
  }

  const pathStats: PathStat[] = [...paths.values()]
    .sort((a, b) => b.subjects - a.subjects || (a.path.join(' > ') < b.path.join(' > ') ? -1 : 1))
    .map((entry) => {
      const sorted = ascending(entry.durations)
      return { path: entry.path, subjects: entry.subjects, completed: entry.durations.length, open: entry.subjects - entry.durations.length, medianMs: median(sorted), p90Ms: p90(sorted), loops: entry.loops }
    })

  const stateStats: StateStat[] = [...states.entries()]
    .map(([state, stat]): StateStat => {
      const sorted = ascending(stat.dwells)
      return { state, waitClass: CLASS_OF.get(state) ?? null, visits: stat.visits, loops: stat.loops, finished: sorted.length, medianMs: median(sorted), p90Ms: p90(sorted), totalMs: sorted.reduce((sum, ms) => sum + ms, 0) }
    })
    .sort((a, b) => b.visits - a.visits || (a.state < b.state ? -1 : 1))

  const totalDwellMs = [...classes.values()].reduce((sum, bucket) => sum + bucket.totalMs, 0)
  const classNames: Array<WaitClass | 'unclassified'> = classes.has('unclassified') ? [...WAIT_CLASSES, 'unclassified'] : [...WAIT_CLASSES]
  const waitClasses = classNames.map((waitClass): WaitClassStat => {
    const bucket = classes.get(waitClass) ?? { visits: 0, totalMs: 0 }
    return { waitClass, visits: bucket.visits, totalMs: bucket.totalMs, share: totalDwellMs === 0 ? 0 : bucket.totalMs / totalDwellMs }
  })

  const sortedWindows = ascending(windows)
  return {
    subjects: subjectCount,
    visits: visitCount,
    sameState,
    completed,
    open,
    pathCount: pathStats.length,
    paths: pathStats.slice(0, Math.max(0, options.top)),
    states: stateStats,
    waitClasses,
    totalDwellMs,
    timingError: { n: sortedWindows.length, medianMs: median(sortedWindows), p90Ms: p90(sortedWindows) },
  }
}
