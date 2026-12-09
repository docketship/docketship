// STL-9: the flow across stories. `buildFlow` runs `buildStoryPath` for each subject of the entries and adds the paths up: how often each move happened and how long the phase before it had lasted, which outcomes
// the stories loop on, the turns that ended with no outcome, the stories looping now, and the time in each bucket. Pure: no I/O, no clock beyond `now`.
import { z } from 'zod'
import { buildStoryPath, type PathTotals, type StoryPath, type StoryPathEntry } from './story-path.ts'

export interface FlowEdge {
  from: string
  to: string
  /** Moves made, over all stories. */
  count: number
  /** Stories that made the move at least once. */
  stories: number
  /** Median time in `from` before the move, in ms; null when no move of this edge has a known time (a first look has none). */
  medianFromMs: number | null
}

export interface FlowLoop {
  /** An outcome phase stories reached more than once from Working. */
  outcome: string
  /** Stories that reached it more than once. */
  stories: number
  /** Times reached, over those stories. */
  total: number
  /** The most times one story reached it. */
  maxPerStory: number
}

export interface FlowLoopingNow {
  subject: string
  kind: 'story' | 'epic'
  current: string
  /** Time in the current phase up to `now`. */
  timeInCurrentMs: number
  /** What the last 3 turns did alike: "asked 3 times", "HeldOnHold 4 times" or "3 turns ended with no outcome". */
  loopText: string
}

export interface Flow {
  kind: 'story' | 'epic'
  /** Subjects of that kind that have a path. */
  stories: number
  /** Most moves first. */
  edges: FlowEdge[]
  /** Stories affected first, then total. */
  loops: FlowLoop[]
  /** Turns that ended with no outcome, and how many stories had at least one. */
  emptyTurns: { turns: number; stories: number }
  /** Longest in their phase first. */
  loopingNow: FlowLoopingNow[]
  /** Milliseconds in each bucket, summed over the stories. */
  totals: PathTotals
}

export interface FlowOptions {
  /** Which subjects count; stories when absent. */
  kind?: 'story' | 'epic'
}

const KindSchema = z.object({ after: z.object({ rowKind: z.enum(['story', 'epic']).optional().catch(undefined) }) })

/** A subject with a `pr:` or other prefix is not a story or an epic. */
export const isRowSubject = (subject: string): boolean => !/^[a-z]+:/.test(subject)

/** The kind the subject's latest core transition names; a story when none names one (entries written before the kind was logged). */
export function kindOf(entries: readonly StoryPathEntry[]): 'story' | 'epic' {
  let kind: 'story' | 'epic' = 'story'
  let latest = Number.NEGATIVE_INFINITY
  for (const line of entries) {
    if (line.layer !== 'core' || line.kind !== 'transition') continue
    const parsed = KindSchema.safeParse(line.entry)
    const time = Date.parse(line.at)
    if (parsed.success && parsed.data.after.rowKind !== undefined && time >= latest) {
      kind = parsed.data.after.rowKind
      latest = time
    }
  }
  return kind
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const high = sorted[middle] ?? 0
  return sorted.length % 2 === 1 ? high : Math.floor(((sorted[middle - 1] ?? 0) + high) / 2)
}

/** The outcome of the story's latest turn: the phase after its last Working step; null when it had no turn. */
function lastOutcomeOf(path: StoryPath): string | null {
  for (let i = path.steps.length - 1; i > 0; i -= 1) if (path.steps[i - 1]?.to === 'Working') return path.steps[i]?.to ?? null
  return null
}

function loopTextOf(path: StoryPath): string {
  const { emptyRun, loops } = path.summary
  if (emptyRun >= 3) return `${emptyRun} turns ended with no outcome`
  const outcome = lastOutcomeOf(path)
  const loop = loops.find((item) => item.phase === outcome)
  if (loop === undefined) return 'looping'
  return loop.phase === 'Answer' ? `asked ${loop.count} times` : `${loop.phase} ${loop.count} times`
}

/** The flow of the subjects in `entries` (all kinds of subject, any order) at `now` (epoch ms). */
export function buildFlow(entries: readonly StoryPathEntry[], now: number, options: FlowOptions = {}): Flow {
  const kind = options.kind ?? 'story'
  const bySubject = new Map<string, StoryPathEntry[]>()
  for (const line of entries) {
    if (!isRowSubject(line.subject)) continue
    const group = bySubject.get(line.subject)
    if (group === undefined) bySubject.set(line.subject, [line])
    else group.push(line)
  }
  const edges = new Map<string, { from: string; to: string; count: number; stories: Set<string>; times: number[] }>()
  const loops = new Map<string, { stories: number; total: number; max: number }>()
  const totals: PathTotals = { owner: 0, queued: 0, working: 0, held: 0, closed: 0 }
  const loopingNow: FlowLoopingNow[] = []
  const empty = { turns: 0, stories: 0 }
  let stories = 0
  for (const [subject, group] of bySubject) {
    if (kindOf(group) !== kind) continue
    const path = buildStoryPath(group, now)
    if (path.steps.length === 0) continue
    stories += 1
    for (const step of path.steps) {
      if (step.from === null) continue
      const id = `${step.from}\u0000${step.to}`
      const edge = edges.get(id) ?? { from: step.from, to: step.to, count: 0, stories: new Set<string>(), times: [] }
      edge.count += 1
      edge.stories.add(subject)
      if (step.sincePreviousMs !== null) edge.times.push(step.sincePreviousMs)
      edges.set(id, edge)
    }
    for (const loop of path.summary.loops) {
      const known = loops.get(loop.phase) ?? { stories: 0, total: 0, max: 0 }
      loops.set(loop.phase, { stories: known.stories + 1, total: known.total + loop.count, max: Math.max(known.max, loop.count) })
    }
    for (const bucket of Object.keys(totals) as Array<keyof PathTotals>) totals[bucket] += path.summary.totals[bucket]
    if (path.summary.emptyTurns > 0) {
      empty.turns += path.summary.emptyTurns
      empty.stories += 1
    }
    if (path.summary.looping && path.current !== null) loopingNow.push({ subject, kind, current: path.current, timeInCurrentMs: path.summary.sinceMs ?? 0, loopText: loopTextOf(path) })
  }
  return {
    kind,
    stories,
    edges: [...edges.values()]
      .map((edge) => ({ from: edge.from, to: edge.to, count: edge.count, stories: edge.stories.size, medianFromMs: medianOf(edge.times) }))
      .sort((a, b) => b.count - a.count || (a.from + a.to < b.from + b.to ? -1 : 1)),
    loops: [...loops]
      .map(([outcome, loop]) => ({ outcome, stories: loop.stories, total: loop.total, maxPerStory: loop.max }))
      .sort((a, b) => b.stories - a.stories || b.total - a.total || (a.outcome < b.outcome ? -1 : 1)),
    emptyTurns: empty,
    loopingNow: loopingNow.sort((a, b) => b.timeInCurrentMs - a.timeInCurrentMs || (a.subject < b.subject ? -1 : 1)),
    totals,
  }
}
