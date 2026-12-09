// STL-6: thread hours and CI minutes per state, attributed from a story's visits. Pure logic, so these tests feed visits, runs and checks in and read numbers out.
import { describe, expect, it } from 'vitest'
import { computeAttribution, pairRuns, type CheckRun, type AttributionResult, type PathPoint, type Run, type RunEvent } from '../../../packages/core/src/index.ts'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 19, 0, 0, 0)
const iso = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString()

/** One transition entry `minutes` after T0. `from` null is the log's first look at the subject. */
const pt = (subject: string, minutes: number, from: string | null, to: string): PathPoint => ({ subject, at: iso(minutes), from, to, windowMs: null })

/** A subject's states in order, each entered at the minute listed beside it; the first is a first look. */
function visits(subject: string, steps: ReadonlyArray<readonly [string, number]>): PathPoint[] {
  return steps.map(([to, minutes], i) => pt(subject, minutes, i === 0 ? null : (steps[i - 1]?.[0] ?? null), to))
}

const run = (story: string, startMin: number, endMin: number, threadId = 't1', ordinal = 1): Run => ({ story, threadId, ordinal, startMs: T0 + startMin * MIN, endMs: T0 + endMin * MIN })
const check = (completedMin: number, durationMin: number, stories: readonly string[]): CheckRun => ({ at: iso(completedMin), durationMs: durationMin * MIN, stories })
const event = (kind: RunEvent['kind'], story: string, minutes: number, threadId = 't1', ordinal = 1): RunEvent => ({ kind, story, threadId, ordinal, at: iso(minutes) })

interface Input {
  points: PathPoint[]
  runs?: Run[]
  checks?: CheckRun[]
  horizonMin?: number
  runsKnown?: boolean
  checksKnown?: boolean
}
const compute = (input: Input): AttributionResult =>
  computeAttribution({ points: input.points, runs: input.runs ?? [], checks: input.checks ?? [], horizonMs: T0 + (input.horizonMin ?? 180) * MIN, runsKnown: input.runsKnown ?? true, checksKnown: input.checksKnown ?? true })

const stateOf = (result: AttributionResult, name: string) => result.states.find((s) => s.state === name)

// A story that is Ready for an hour, InReview for an hour, then closed; its last visit is open to the horizon.
const STORY = 'acme/app#7'
const LIFE = visits(STORY, [['Ready', 0], ['InReview', 60], ['ClosedDone', 120]])

describe('pairRuns', () => {
  it('pairs a start and the end with the same story, thread and ordinal into one run', () => {
    const paired = pairRuns([event('start', 'story:acme/app#7', 10), event('end', 'story:acme/app#7', 40)])
    expect(paired).toEqual({ runs: [{ story: 'story:acme/app#7', threadId: 't1', ordinal: 1, startMs: T0 + 10 * MIN, endMs: T0 + 40 * MIN }], open: 0, endsWithoutStart: 0 })
  })

  it('leaves a start with no end open, with no run and so no hours', () => {
    const paired = pairRuns([event('start', 'story:acme/app#7', 10), event('start', 'story:acme/app#7', 20, 't1', 2), event('end', 'story:acme/app#7', 40, 't1', 2)])
    expect(paired.open).toBe(1)
    expect(paired.runs.map((r) => r.ordinal)).toEqual([2])
  })

  it('does not pair an end with a start of another thread or ordinal, and counts the end that has no start', () => {
    const paired = pairRuns([event('start', 'story:acme/app#7', 10, 't1', 1), event('end', 'story:acme/app#7', 40, 't2', 1), event('end', 'story:acme/app#7', 50, 't1', 2)])
    expect(paired).toMatchObject({ runs: [], open: 1, endsWithoutStart: 2 })
  })

  it('keeps the first start and the first end of a run that the journal wrote twice, whatever order the events arrive in', () => {
    const paired = pairRuns([event('end', 'story:acme/app#7', 40), event('start', 'story:acme/app#7', 10), event('start', 'story:acme/app#7', 15), event('end', 'story:acme/app#7', 45)])
    expect(paired.runs).toHaveLength(1)
    expect(paired.runs[0]).toMatchObject({ startMs: T0 + 10 * MIN, endMs: T0 + 40 * MIN })
  })

  it('pairs events whose story keys differ in letter case and in the story: prefix', () => {
    const paired = pairRuns([event('start', 'story:Acme/App#7', 10), event('end', 'acme/app#7', 40)])
    expect(paired.runs).toHaveLength(1)
  })
})

describe('computeAttribution: thread hours', () => {
  it('gives each state the overlap of a run with that state\'s visit', () => {
    // The run goes 30 to 90 minutes: 30 minutes in Ready (0-60) and 30 in InReview (60-120).
    const result = compute({ points: LIFE, runs: [run('story:acme/app#7', 30, 90)] })
    expect(stateOf(result, 'Ready')?.threadHours).toBeCloseTo(0.5, 9)
    expect(stateOf(result, 'InReview')?.threadHours).toBeCloseTo(0.5, 9)
    expect(stateOf(result, 'ClosedDone')?.threadHours).toBe(0)
  })

  it('makes a story\'s per-state hours sum to the hours of its paired runs clipped to the observed range', () => {
    // The first run starts an hour before the story's first visit and the second ends an hour after the horizon (180); only 0 to 180 is observed.
    const runs = [run('story:acme/app#7', -60, 20, 't1', 1), run('story:acme/app#7', 100, 240, 't2', 1), run('story:acme/app#7', 50, 70, 't3', 1)]
    const result = compute({ points: LIFE, runs })
    const clipped = (20 - 0) + (180 - 100) + (70 - 50)
    const total = result.states.reduce((sum, s) => sum + (s.threadHours ?? 0), 0)
    expect(total).toBeCloseTo(clipped / 60, 9)
    expect(result.totals.threadHours).toBeCloseTo(clipped / 60, 9)
  })

  it('counts a story\'s last visit as open to the horizon, so a run after the last transition lands in that state', () => {
    const result = compute({ points: LIFE, runs: [run('story:acme/app#7', 130, 150)], horizonMin: 200 })
    expect(stateOf(result, 'ClosedDone')?.threadHours).toBeCloseTo(20 / 60, 9)
  })

  it('adds the hours of two runs that overlap in time, as thread hours', () => {
    const result = compute({ points: LIFE, runs: [run('story:acme/app#7', 0, 30, 't1'), run('story:acme/app#7', 0, 30, 't2')] })
    expect(stateOf(result, 'Ready')?.threadHours).toBeCloseTo(1, 9)
  })

  it('matches a run to its story by key, ignoring letter case and the story: prefix, and leaves out the runs of a story that is not in the points', () => {
    const result = compute({ points: visits('Acme/App#7', [['Ready', 0]]), runs: [run('story:acme/app#7', 0, 60), run('story:acme/app#99', 0, 600)] })
    expect(result.totals.threadHours).toBeCloseTo(1, 9)
  })

  it('reads no hours as unknown (null) when the journal held no run events, and as 0 when it held some for other stories', () => {
    expect(compute({ points: LIFE, runsKnown: false }).totals.threadHours).toBeNull()
    expect(stateOf(compute({ points: LIFE, runsKnown: false }), 'Ready')?.threadHours).toBeNull()
    expect(compute({ points: LIFE, runs: [run('story:acme/app#99', 0, 60)] }).totals.threadHours).toBe(0)
  })

  it('counts nothing for a run that ends before the story\'s first visit', () => {
    expect(compute({ points: LIFE, runs: [run('story:acme/app#7', -120, -60)] }).totals.threadHours).toBe(0)
  })
})

describe('computeAttribution: CI minutes', () => {
  it('gives a check\'s minutes to the state whose visit holds its completion time', () => {
    const result = compute({ points: LIFE, checks: [check(30, 4, ['acme/app#7']), check(90, 6, ['acme/app#7'])] })
    expect(stateOf(result, 'Ready')?.ciMinutes).toBeCloseTo(4, 9)
    expect(stateOf(result, 'InReview')?.ciMinutes).toBeCloseTo(6, 9)
    expect(result.totals.ciMinutes).toBeCloseTo(10, 9)
  })

  it('gives a check that completes at the instant a state changes to the state that started then', () => {
    const result = compute({ points: LIFE, checks: [check(60, 5, ['acme/app#7'])] })
    expect(stateOf(result, 'InReview')?.ciMinutes).toBeCloseTo(5, 9)
    expect(stateOf(result, 'Ready')?.ciMinutes).toBe(0)
  })

  it('gives a check that completes at the horizon to the story\'s last state, and a check after the horizon to no state', () => {
    const result = compute({ points: LIFE, checks: [check(180, 5, ['acme/app#7']), check(181, 2, ['acme/app#7'])] })
    expect(stateOf(result, 'ClosedDone')?.ciMinutes).toBeCloseTo(5, 9)
    expect(result.unattributed.noVisit).toMatchObject({ checks: 1, ciMinutes: 2 })
  })

  it('splits a check that closes two stories equally between them, so the total stays the check\'s own minutes', () => {
    const points = [...LIFE, ...visits('acme/app#8', [['Ready', 0], ['Answer', 60]])]
    const result = compute({ points, checks: [check(90, 10, ['acme/app#7', 'acme/app#8'])] })
    expect(stateOf(result, 'InReview')?.ciMinutes).toBeCloseTo(5, 9)
    expect(stateOf(result, 'Answer')?.ciMinutes).toBeCloseTo(5, 9)
    expect(result.totals.ciMinutes).toBeCloseTo(10, 9)
  })

  it('reports a check that names no story as unattributed, outside every state and the total', () => {
    const result = compute({ points: LIFE, checks: [check(30, 7, []), check(30, 3, ['acme/app#7'])] })
    expect(result.unattributed).toMatchObject({ ciMinutes: 7, checks: 1, noStory: { checks: 1, ciMinutes: 7 }, noVisit: { checks: 0, ciMinutes: 0 } })
    expect(result.totals.ciMinutes).toBeCloseTo(3, 9)
  })

  it('reports a check whose story shows no visit at its completion time as unattributed, with the reason', () => {
    // Story 7 is first seen at minute 0; story 99 is not in the points at all; the third check completes before the first visit.
    const points = visits('acme/app#7', [['Ready', 10]])
    const result = compute({ points, checks: [check(5, 2, ['acme/app#7']), check(30, 3, ['acme/app#99'])] })
    expect(result.unattributed).toMatchObject({ ciMinutes: 5, checks: 2, noStory: { checks: 0 }, noVisit: { checks: 2, ciMinutes: 5 } })
    expect(result.totals.ciMinutes).toBe(0)
  })

  it('keeps attributed plus unattributed minutes equal to the minutes of every check', () => {
    const checks = [check(30, 4, ['acme/app#7']), check(90, 6, ['acme/app#7']), check(95, 8, []), check(-30, 2, ['acme/app#7']), check(100, 9, ['acme/app#7', 'acme/app#404'])]
    const result = compute({ points: LIFE, checks })
    const total = (result.totals.ciMinutes ?? 0) + (result.unattributed.ciMinutes ?? 0)
    expect(total).toBeCloseTo(checks.reduce((sum, c) => sum + c.durationMs / MIN, 0), 9)
  })

  it('reads no checks as unknown (null) when the archive held none, and as 0 when it held some for other stories', () => {
    const none = compute({ points: LIFE, checksKnown: false })
    expect(none.totals.ciMinutes).toBeNull()
    expect(none.unattributed.ciMinutes).toBeNull()
    expect(stateOf(none, 'Ready')?.ciMinutes).toBeNull()
    expect(compute({ points: LIFE, checks: [check(30, 4, ['acme/app#99'])] }).totals.ciMinutes).toBe(0)
  })
})

describe('computeAttribution: per path', () => {
  const PATH = ['Ready', 'InReview', 'ClosedDone']
  const lifeOf = (subject: string): PathPoint[] => visits(subject, [['Ready', 0], ['InReview', 60], ['ClosedDone', 120]])

  it('means each path\'s thread hours and CI minutes over the stories that completed it', () => {
    const points = [...lifeOf('acme/app#1'), ...lifeOf('acme/app#2')]
    const runs = [run('story:acme/app#1', 0, 60), run('story:acme/app#2', 0, 180, 't2')]
    const checks = [check(30, 10, ['acme/app#1']), check(90, 20, ['acme/app#2'])]
    const result = compute({ points, runs, checks })
    expect(result.paths).toEqual([{ path: PATH, completed: 2, meanThreadHours: 2, meanCiMinutes: 15 }])
  })

  it('leaves a story that has not reached a closed state out of its path\'s mean, and reads a path with no completed story as null', () => {
    const points = [...lifeOf('acme/app#1'), ...visits('acme/app#2', [['Ready', 0], ['Answer', 30]])]
    const runs = [run('story:acme/app#1', 0, 60), run('story:acme/app#2', 0, 120, 't2')]
    const result = compute({ points, runs })
    const done = result.paths.find((p) => p.path.join('>') === PATH.join('>'))
    const open = result.paths.find((p) => p.path.join('>') === 'Ready>Answer')
    expect(done).toMatchObject({ completed: 1, meanThreadHours: 1 })
    expect(open).toEqual({ path: ['Ready', 'Answer'], completed: 0, meanThreadHours: null, meanCiMinutes: null })
  })

  it('reads a path\'s means as null when the journal or the archive held nothing', () => {
    const result = compute({ points: lifeOf('acme/app#1'), runsKnown: false, checksKnown: false })
    expect(result.paths).toEqual([{ path: PATH, completed: 1, meanThreadHours: null, meanCiMinutes: null }])
  })
})

describe('computeAttribution: states', () => {
  it('lists every state the points visit, once, with hours of zero where no run overlaps', () => {
    const result = compute({ points: [...LIFE, ...visits('acme/app#2', [['Ready', 0]])], runs: [run('story:acme/app#7', 0, 30)] })
    expect(result.states.map((s) => s.state).sort()).toEqual(['ClosedDone', 'InReview', 'Ready'])
    expect(result.states.every((s) => s.threadHours !== null && s.ciMinutes !== null)).toBe(true)
  })

  it('counts the hours of one visit once when the same state entry repeats, as the paths report leaves it out', () => {
    // Two entries for Ready (the second keeps the state) make one visit.
    const points = [pt(STORY, 0, null, 'Ready'), pt(STORY, 30, 'Ready', 'Ready'), pt(STORY, 60, 'Ready', 'InReview')]
    const result = compute({ points, runs: [run('story:acme/app#7', 0, 120)] })
    expect(stateOf(result, 'Ready')?.threadHours).toBeCloseTo(1, 9)
    expect(stateOf(result, 'InReview')?.threadHours).toBeCloseTo(1, 9)
  })
})
