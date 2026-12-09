// STL-5: paths, loops and time in state from the row log's transition points. Pure logic, so these tests feed points in and read numbers out.
import { describe, expect, it } from 'vitest'
import { STORY_STATES, WAIT_CLASS, WAIT_CLASSES, computePathMetrics, kindOfStates, kindOfSubject, type PathPoint } from '../../../packages/core/src/index.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 19, 0, 0, 0)

/** One transition entry `minutes` after T0. `from` null is the log's first look at the subject. */
const pt = (subject: string, minutes: number, from: string | null, to: string, windowMs: number | null = null): PathPoint => ({ subject, at: new Date(T0 + minutes * MIN).toISOString(), from, to, windowMs })

/** A subject's states in order, one transition `step` minutes after the one before; the first is a first look. */
function walk(subject: string, states: readonly string[], step = 10, start = 0): PathPoint[] {
  return states.map((to, i) => pt(subject, start + i * step, i === 0 ? null : (states[i - 1] ?? null), to))
}

const stateOf = (metrics: ReturnType<typeof computePathMetrics>, name: string) => metrics.states.find((s) => s.state === name)
const bucket = (metrics: ReturnType<typeof computePathMetrics>, name: string) => metrics.waitClasses.find((c) => c.waitClass === name)

describe('WAIT_CLASS', () => {
  it('puts each story state in exactly one wait class', () => {
    const listed = WAIT_CLASSES.flatMap((name) => [...WAIT_CLASS[name]])
    expect(listed.length).toBe(STORY_STATES.length)
    expect([...listed].sort()).toEqual([...STORY_STATES].sort())
  })

  it('groups the states the way the design lists them', () => {
    const sorted = (names: readonly string[]) => [...names].sort()
    expect(sorted(WAIT_CLASS.owner)).toEqual(sorted(['Approve', 'Answer', 'Review', 'Repro', 'Define', 'Stopped', 'DoneClaimed']))
    expect(sorted(WAIT_CLASS.machine)).toEqual(sorted(['Ready', 'InReview']))
    expect(sorted(WAIT_CLASS.held)).toEqual(sorted(['HeldOnHold', 'HeldMarker', 'HeldData', 'HeldExternal', 'HeldUntrusted']))
    expect(sorted(WAIT_CLASS.waiting)).toEqual(sorted(['Blocked', 'Deferred']))
    expect(sorted(WAIT_CLASS.closed)).toEqual(sorted(['ClosedDone', 'ClosedDropped', 'ClosedItems']))
  })
})

describe('kindOfStates', () => {
  it('reads a subject whose states all belong to the story machine as a story, shared names included', () => {
    expect(kindOfStates(['Ready', 'Answer', 'ClosedDone'])).toBe('story')
    expect(kindOfStates(['Define', 'Ready'])).toBe('story')
  })

  it('reads a subject with a state only the epic machine has as an epic', () => {
    expect(kindOfStates(['Ready', 'Proposed'])).toBe('epic')
    expect(kindOfStates(['Verify', 'ClosedDone'])).toBe('epic')
  })

  it('reads a subject that mixes story-only and epic-only states, or has an unknown one, as neither', () => {
    expect(kindOfStates(['Define', 'Verify'])).toBeNull()
    expect(kindOfStates(['Ready', 'NotAState'])).toBeNull()
  })
})

describe('kindOfSubject', () => {
  it('reads the row kind the entries record, even for a subject that visited only states the two machines share', () => {
    expect(kindOfSubject([{ to: 'Ready', rowKind: 'epic' }, { to: 'Answer', rowKind: 'epic' }, { to: 'ClosedDone', rowKind: 'epic' }])).toEqual({ kind: 'epic', recorded: true })
    expect(kindOfSubject([{ to: 'Ready', rowKind: 'story' }, { to: 'ClosedDone', rowKind: 'story' }])).toEqual({ kind: 'story', recorded: true })
  })

  it('reads the recorded kind of the entries that carry one when earlier entries of the subject carry none', () => {
    expect(kindOfSubject([{ to: 'Ready' }, { to: 'Answer', rowKind: 'epic' }])).toEqual({ kind: 'epic', recorded: true })
  })

  it('falls back to the state names when no entry records a kind, and says so', () => {
    expect(kindOfSubject([{ to: 'Ready' }, { to: 'Answer' }])).toEqual({ kind: 'story', recorded: false })
    expect(kindOfSubject([{ to: 'Ready' }, { to: 'Proposed' }])).toEqual({ kind: 'epic', recorded: false })
    expect(kindOfSubject([{ to: 'Define' }, { to: 'Verify' }])).toEqual({ kind: null, recorded: false })
  })

  it('reads a subject whose entries record both kinds as neither', () => {
    expect(kindOfSubject([{ to: 'Ready', rowKind: 'story' }, { to: 'Answer', rowKind: 'epic' }])).toEqual({ kind: null, recorded: true })
  })
})

describe('computePathMetrics', () => {
  it('counts a story that goes Ready, Answer, Ready, Answer as one loop on each of Ready and Answer, and two on its path', () => {
    const metrics = computePathMetrics(walk('o/r#1', ['Ready', 'Answer', 'Ready', 'Answer']), { top: 10 })
    expect(stateOf(metrics, 'Ready')).toMatchObject({ visits: 2, loops: 1 })
    expect(stateOf(metrics, 'Answer')).toMatchObject({ visits: 2, loops: 1 })
    expect(metrics.paths).toEqual([expect.objectContaining({ path: ['Ready', 'Answer', 'Ready', 'Answer'], subjects: 1, loops: 2 })])
  })

  it('counts a visit per transition entry into a state, summed over subjects', () => {
    const points = [
      ...walk('o/r#1', ['Ready', 'Answer', 'Ready', 'InReview', 'ClosedDone']),
      ...walk('o/r#2', ['Define', 'Ready', 'Answer', 'Ready']),
      ...walk('o/r#3', ['Ready', 'ClosedDropped']),
    ]
    const metrics = computePathMetrics(points, { top: 10 })
    const expected: Record<string, number> = {}
    for (const p of points) expected[p.to] = (expected[p.to] ?? 0) + 1
    expect(Object.fromEntries(metrics.states.map((s) => [s.state, s.visits]))).toEqual(expected)
    expect(metrics.visits).toBe(points.length)
    expect(metrics.subjects).toBe(3)
  })

  it('does not count a loop for a subject that visits each state once, or re-entries by two subjects as one', () => {
    const metrics = computePathMetrics([...walk('o/r#1', ['Ready', 'Answer']), ...walk('o/r#2', ['Ready', 'Answer'])], { top: 10 })
    expect(stateOf(metrics, 'Ready')).toMatchObject({ visits: 2, loops: 0 })
    expect(stateOf(metrics, 'Answer')).toMatchObject({ visits: 2, loops: 0 })
    expect(metrics.paths).toEqual([expect.objectContaining({ subjects: 2, loops: 0 })])
  })

  it('skips an entry whose state did not change, so a label change in Ready is not a second visit', () => {
    const points = [pt('o/r#1', 0, null, 'Ready'), pt('o/r#1', 5, 'Ready', 'Ready'), pt('o/r#1', 10, 'Ready', 'Answer')]
    const metrics = computePathMetrics(points, { top: 10 })
    expect(stateOf(metrics, 'Ready')).toMatchObject({ visits: 1, loops: 0, finished: 1, medianMs: 10 * MIN })
    expect(metrics.sameState).toBe(1)
    expect(metrics.visits).toBe(2)
    expect(metrics.paths[0]?.path).toEqual(['Ready', 'Answer'])
  })

  it('counts a subject whose only entry kept its state as no subject and one skipped entry', () => {
    const metrics = computePathMetrics([pt('o/r#1', 0, 'Ready', 'Ready'), ...walk('o/r#2', ['Ready'])], { top: 10 })
    expect(metrics).toMatchObject({ subjects: 1, visits: 1, sameState: 1, pathCount: 1 })
  })

  it('collapses a repeated state in a path when the log skipped the entry between', () => {
    const points = [pt('o/r#1', 0, null, 'Ready'), pt('o/r#1', 10, 'Answer', 'Ready'), pt('o/r#1', 20, 'Ready', 'Answer')]
    const metrics = computePathMetrics(points, { top: 10 })
    expect(metrics.paths[0]?.path).toEqual(['Ready', 'Answer'])
    expect(stateOf(metrics, 'Ready')?.visits).toBe(1)
    expect(metrics.sameState).toBe(1)
  })

  it('sorts a subject\'s points by time before it reads them', () => {
    const ordered = walk('o/r#1', ['Ready', 'Answer', 'Ready', 'ClosedDone'])
    const metrics = computePathMetrics([...ordered].reverse(), { top: 10 })
    expect(metrics).toEqual(computePathMetrics(ordered, { top: 10 }))
    expect(metrics.paths).toEqual([expect.objectContaining({ path: ['Ready', 'Answer', 'Ready', 'ClosedDone'], completed: 1, medianMs: 30 * MIN })])
  })

  it('reports completed subjects with the median and p90 clock time from first record to last transition, and counts the rest as open', () => {
    // Ten subjects that took 1h to 10h from first look to ClosedDone, one that is still in Ready.
    const done = Array.from({ length: 10 }, (_, i) => [pt(`o/r#${i + 1}`, 0, null, 'Ready'), pt(`o/r#${i + 1}`, (i + 1) * 60, 'Ready', 'ClosedDone')]).flat()
    const metrics = computePathMetrics([...done, ...walk('o/r#99', ['Ready'])], { top: 10 })
    expect(metrics.completed).toBe(10)
    expect(metrics.open).toBe(1)
    const finished = metrics.paths.find((p) => p.path.join('>') === 'Ready>ClosedDone')
    expect(finished).toMatchObject({ subjects: 10, completed: 10, open: 0, medianMs: 5.5 * HOUR, p90Ms: 9 * HOUR })
    const stillOpen = metrics.paths.find((p) => p.path.join('>') === 'Ready')
    expect(stillOpen).toMatchObject({ subjects: 1, completed: 0, open: 1, medianMs: null, p90Ms: null })
  })

  it('counts a story that ends in ClosedDropped or ClosedItems as completed', () => {
    const metrics = computePathMetrics([...walk('o/r#1', ['Ready', 'ClosedDropped']), ...walk('o/r#2', ['Ready', 'ClosedItems']), ...walk('o/r#3', ['Ready', 'ClosedDone', 'Ready'])], { top: 10 })
    expect(metrics.completed).toBe(2)
    expect(metrics.open).toBe(1)
  })

  it('gives a state the median and p90 dwell of its finished visits, and leaves a subject\'s last visit without a dwell', () => {
    // Ten subjects in Answer for 1 to 10 minutes, then in Ready with no later transition.
    const points = Array.from({ length: 10 }, (_, i) => [pt(`o/r#${i + 1}`, 0, null, 'Answer'), pt(`o/r#${i + 1}`, i + 1, 'Answer', 'Ready')]).flat()
    const metrics = computePathMetrics(points, { top: 10 })
    expect(stateOf(metrics, 'Answer')).toMatchObject({ visits: 10, finished: 10, medianMs: 5.5 * MIN, p90Ms: 9 * MIN, totalMs: 55 * MIN, waitClass: 'owner' })
    expect(stateOf(metrics, 'Ready')).toMatchObject({ visits: 10, finished: 0, medianMs: null, p90Ms: null, totalMs: 0, waitClass: 'machine' })
  })

  it('totals dwell per wait class and gives each class its share of all dwell', () => {
    const points = [
      pt('o/r#1', 0, null, 'Ready'), // machine 50m
      pt('o/r#1', 50, 'Ready', 'Answer'), // owner 25m
      pt('o/r#1', 75, 'Answer', 'HeldData'), // held 15m
      pt('o/r#1', 90, 'HeldData', 'Blocked'), // waiting 10m
      pt('o/r#1', 100, 'Blocked', 'ClosedDone'), // closed, open
    ]
    const metrics = computePathMetrics(points, { top: 10 })
    expect(metrics.totalDwellMs).toBe(100 * MIN)
    expect(metrics.waitClasses.map((c) => c.waitClass)).toEqual(['owner', 'machine', 'held', 'waiting', 'closed'])
    expect(bucket(metrics, 'machine')).toMatchObject({ visits: 1, totalMs: 50 * MIN })
    expect(bucket(metrics, 'machine')?.share).toBeCloseTo(0.5, 10)
    expect(bucket(metrics, 'owner')?.share).toBeCloseTo(0.25, 10)
    expect(bucket(metrics, 'held')?.share).toBeCloseTo(0.15, 10)
    expect(bucket(metrics, 'waiting')?.share).toBeCloseTo(0.1, 10)
    expect(bucket(metrics, 'closed')).toMatchObject({ visits: 1, totalMs: 0, share: 0 })
  })

  it('reports an epic-only state under no wait class, and adds an unclassified bucket for it', () => {
    const metrics = computePathMetrics(walk('o/r#1', ['Ready', 'Proposed', 'Ready'], 30), { top: 10 })
    expect(stateOf(metrics, 'Proposed')).toMatchObject({ waitClass: null, totalMs: 30 * MIN })
    expect(bucket(metrics, 'unclassified')).toMatchObject({ visits: 1, totalMs: 30 * MIN })
    expect(bucket(metrics, 'machine')).toMatchObject({ visits: 2, totalMs: 30 * MIN })
  })

  it('reports the median and p90 of the log\'s observation windows over state-changing entries, leaving out unknown windows and entries that kept the state', () => {
    const points = [
      ...Array.from({ length: 10 }, (_, i) => pt(`o/r#${i + 1}`, 0, null, 'Ready', (i + 1) * MIN)),
      pt('o/r#1', 5, 'Ready', 'Ready', 99 * HOUR),
      pt('o/r#11', 0, null, 'Ready', null),
    ]
    const metrics = computePathMetrics(points, { top: 10 })
    expect(metrics.timingError).toEqual({ n: 10, medianMs: 5.5 * MIN, p90Ms: 9 * MIN })
  })

  it('lists the top paths by subject count, breaking ties by path text, and reports how many paths there were', () => {
    const points = [
      ...['1', '2', '3'].flatMap((n) => walk(`o/r#${n}`, ['Ready', 'ClosedDone'])),
      ...['4', '5'].flatMap((n) => walk(`o/r#${n}`, ['Ready', 'Answer'])),
      ...['6', '7'].flatMap((n) => walk(`o/r#${n}`, ['Define', 'Ready'])),
      ...walk('o/r#8', ['Ready']),
    ]
    const metrics = computePathMetrics(points, { top: 3 })
    expect(metrics.pathCount).toBe(4)
    expect(metrics.paths.map((p) => [p.path.join('>'), p.subjects])).toEqual([['Ready>ClosedDone', 3], ['Define>Ready', 2], ['Ready>Answer', 2]])
    expect(computePathMetrics(points, { top: 1 }).paths).toHaveLength(1)
  })

  it('returns zeros, null medians and no NaN for no points', () => {
    const metrics = computePathMetrics([], { top: 10 })
    expect(metrics).toMatchObject({ subjects: 0, visits: 0, sameState: 0, completed: 0, open: 0, pathCount: 0, paths: [], states: [], totalDwellMs: 0, timingError: { n: 0, medianMs: null, p90Ms: null } })
    expect(metrics.waitClasses.map((c) => [c.waitClass, c.visits, c.totalMs, c.share])).toEqual([['owner', 0, 0, 0], ['machine', 0, 0, 0], ['held', 0, 0, 0], ['waiting', 0, 0, 0], ['closed', 0, 0, 0]])
  })
})
