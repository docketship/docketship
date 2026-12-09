// STL-6: thread hours and CI minutes per state, attributed from a story's visits. Pure: no I/O, no clock. The CLI (src/cli/commands/metrics-paths-cli.ts) reads the journal's run events and the archive's check entries and passes them in.
// A story's visits tile its observed range: each runs from its entry to the next visit's entry, and the last runs to `horizonMs`. A run's hours go to the visits it overlaps; a check's minutes go to the visit that holds its completion time.
import { isClosedState, visitsOf, type PathPoint } from './story-metrics.ts'

const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000

/** One `budget.run-start` or `budget.run-end` event of the hub's journal. `story` is the journal's subject (`story:owner/repo#N`, any case); `at` is an ISO time. */
export interface RunEvent {
  kind: 'start' | 'end'
  story: string
  threadId: string
  ordinal: number
  at: string
}

/** A run with both its start and its end. `story` is the key the start event carried. */
export interface Run {
  story: string
  threadId: string
  ordinal: number
  startMs: number
  endMs: number
}

export interface PairedRuns {
  runs: Run[]
  /** Runs with a start and no end: they count no hours. */
  open: number
  /** Distinct runs with an end and no start (the start is outside the journal files read). */
  endsWithoutStart: number
}

/** `story:Owner/Repo#7` and `owner/repo#7` name one story; this is the form they share. */
export const normalizedStory = (story: string): string => story.replace(/^story:/i, '').toLowerCase()
const normalized = normalizedStory

/**
 * A run is a start and the end with the same story, thread and ordinal. The earliest start and the earliest end of a run count, so an event the journal holds twice adds nothing.
 * Events may come in any order.
 */
export function pairRuns(events: readonly RunEvent[]): PairedRuns {
  const ordered = events
    .map((event, index) => ({ event, index, time: Date.parse(event.at) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => a.time - b.time || a.index - b.index)
  const starts = new Map<string, { story: string; threadId: string; ordinal: number; time: number }>()
  const ends = new Map<string, number>()
  for (const { event, time } of ordered) {
    const key = [normalized(event.story), event.threadId, event.ordinal].join('\u0000')
    if (event.kind === 'start' && !starts.has(key)) starts.set(key, { story: event.story, threadId: event.threadId, ordinal: event.ordinal, time })
    if (event.kind === 'end' && !ends.has(key)) ends.set(key, time)
  }
  const runs: Run[] = []
  let open = 0
  for (const [key, start] of starts) {
    const end = ends.get(key)
    if (end === undefined) open += 1
    else runs.push({ story: start.story, threadId: start.threadId, ordinal: start.ordinal, startMs: start.time, endMs: Math.max(end, start.time) })
  }
  return { runs, open, endsWithoutStart: [...ends.keys()].filter((key) => !starts.has(key)).length }
}

/** One completed check run: `at` is its completion time, `stories` the stories its PR closed (any case, with or without `story:`), `[]` when none is known. */
export interface CheckRun {
  at: string
  durationMs: number
  stories: readonly string[]
}

export interface AttributionInput {
  /** The transition points of the stories in the report, as `computePathMetrics` takes them. */
  points: readonly PathPoint[]
  runs: readonly Run[]
  checks: readonly CheckRun[]
  /** The end of the observed range: a story's last visit runs to it, and a run past it is clipped. */
  horizonMs: number
  /** False when the journal held no run event at all: thread hours read `null`, not 0. */
  runsKnown: boolean
  /** False when the archive held no check entry at all: CI minutes read `null`, not 0. */
  checksKnown: boolean
}

export interface StateAttribution {
  state: string
  threadHours: number | null
  ciMinutes: number | null
}

export interface PathAttribution {
  path: string[]
  /** Stories that took this path and ended in a closed state. */
  completed: number
  /** Mean over the completed stories; null when none completed or the data is unknown. */
  meanThreadHours: number | null
  meanCiMinutes: number | null
}

export interface UnattributedCheck {
  checks: number
  ciMinutes: number | null
}

export interface AttributionResult {
  states: StateAttribution[]
  paths: PathAttribution[]
  totals: { threadHours: number | null; ciMinutes: number | null }
  /** Check minutes in no state: `noStory` is a check with no known story, `noVisit` a check whose story shows no visit at the check's completion time (or is not in the report's stories). */
  unattributed: { ciMinutes: number | null; checks: number; noStory: UnattributedCheck; noVisit: UnattributedCheck }
}

interface Span {
  state: string
  startMs: number
  endMs: number
}

const overlapMs = (aStart: number, aEnd: number, bStart: number, bEnd: number): number => Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart))

/** Thread hours of each state are the overlap of each run with each visit; the CI minutes of each state are the checks that completed in it, split equally between the stories a check closes. */
export function computeAttribution(input: AttributionInput): AttributionResult {
  const bySubject = new Map<string, PathPoint[]>()
  for (const point of input.points) bySubject.set(point.subject, [...(bySubject.get(point.subject) ?? []), point])

  const runsOf = new Map<string, Run[]>()
  for (const run of input.runs) runsOf.set(normalized(run.story), [...(runsOf.get(normalized(run.story)) ?? []), run])

  const subjects = new Map<string, { path: string[]; closed: boolean; spans: Span[]; threadMs: number; ciMs: number }>()
  const byKey = new Map<string, string>()
  const states = new Map<string, { threadMs: number; ciMs: number }>()
  const stateOf = (name: string): { threadMs: number; ciMs: number } => {
    const held = states.get(name) ?? { threadMs: 0, ciMs: 0 }
    states.set(name, held)
    return held
  }

  for (const [subject, points] of bySubject) {
    const { visits } = visitsOf(points)
    if (visits.length === 0) continue
    const spans = visits.map((visit, i): Span => ({ state: visit.state, startMs: visit.at, endMs: visits[i + 1]?.at ?? Math.max(input.horizonMs, visit.at) }))
    const last = visits[visits.length - 1]
    const held = { path: visits.map((visit) => visit.state), closed: last !== undefined && isClosedState(last.state), spans, threadMs: 0, ciMs: 0 }
    subjects.set(subject, held)
    if (!byKey.has(normalized(subject))) byKey.set(normalized(subject), subject)
    for (const span of spans) {
      stateOf(span.state)
      for (const run of runsOf.get(normalized(subject)) ?? []) {
        const ms = overlapMs(run.startMs, run.endMs, span.startMs, span.endMs)
        stateOf(span.state).threadMs += ms
        held.threadMs += ms
      }
    }
  }

  const noStory = { checks: 0, ms: 0 }
  const noVisit = { checks: 0, ms: 0 }
  for (const check of input.checks) {
    const stories = [...new Set(check.stories.map(normalized))]
    if (stories.length === 0) {
      noStory.checks += 1
      noStory.ms += check.durationMs
      continue
    }
    const share = check.durationMs / stories.length
    const completedMs = Date.parse(check.at)
    let missed = 0
    for (const story of stories) {
      const subject = byKey.get(story)
      const held = subject === undefined ? undefined : subjects.get(subject)
      const spans = held?.spans ?? []
      // A span holds [start, end); the last span also holds its end, so a check that completes at the horizon lands in the state the story was in.
      const span = spans.find((candidate, i) => completedMs >= candidate.startMs && (completedMs < candidate.endMs || (i === spans.length - 1 && completedMs <= candidate.endMs)))
      if (held === undefined || span === undefined) {
        missed += share
        continue
      }
      stateOf(span.state).ciMs += share
      held.ciMs += share
    }
    if (missed > 0) {
      noVisit.checks += 1
      noVisit.ms += missed
    }
  }

  const paths = new Map<string, { path: string[]; completed: number; threadMs: number; ciMs: number }>()
  for (const held of subjects.values()) {
    const key = held.path.join('\u0000')
    const entry = paths.get(key) ?? { path: held.path, completed: 0, threadMs: 0, ciMs: 0 }
    if (held.closed) {
      entry.completed += 1
      entry.threadMs += held.threadMs
      entry.ciMs += held.ciMs
    }
    paths.set(key, entry)
  }

  const hours = (ms: number): number | null => (input.runsKnown ? ms / HOUR_MS : null)
  const minutes = (ms: number): number | null => (input.checksKnown ? ms / MINUTE_MS : null)
  const stateList = [...states.entries()].map(([state, held]): StateAttribution => ({ state, threadHours: hours(held.threadMs), ciMinutes: minutes(held.ciMs) }))
  const total = (pick: (held: { threadMs: number; ciMs: number }) => number): number => [...states.values()].reduce((sum, held) => sum + pick(held), 0)
  return {
    states: stateList,
    paths: [...paths.values()].map((entry): PathAttribution => ({ path: entry.path, completed: entry.completed, meanThreadHours: entry.completed === 0 ? null : hours(entry.threadMs / entry.completed), meanCiMinutes: entry.completed === 0 ? null : minutes(entry.ciMs / entry.completed) })),
    totals: { threadHours: hours(total((held) => held.threadMs)), ciMinutes: minutes(total((held) => held.ciMs)) },
    unattributed: {
      ciMinutes: minutes(noStory.ms + noVisit.ms),
      checks: noStory.checks + noVisit.checks,
      noStory: { checks: noStory.checks, ciMinutes: minutes(noStory.ms) },
      noVisit: { checks: noVisit.checks, ciMinutes: minutes(noVisit.ms) },
    },
  }
}
