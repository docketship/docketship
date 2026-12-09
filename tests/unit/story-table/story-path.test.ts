// STL-7, STL-8: a story's path through the state machine, built from the subject's core transition entries, and the layout the page draws the states with. Pure logic: entries in, turns out.
// STL-8: Ready is a queue, not a state. A step is a phase: Queued, Working, Waiting or Stalled while the state is Ready, the state itself otherwise.
import { describe, expect, it } from 'vitest'
import { STORY_STATES, buildStoryPath, layoutStateCircle, phaseOf, STORY_ROWS, EPIC_ROWS, type StoryPathEntry } from '../../../packages/core/src/index.ts'
import type { Work } from '../../../src/core/model.ts'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 19, 0, 0, 0)
const iso = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString()
/** The `now` the summary measures the last step against. */
const NOW = T0 + 1000 * MIN

interface EntryOptions {
  decidedBy?: string
  /** The observation window as minutes before the entry; null is a window with no start (the log's first call). */
  windowMinutes?: number | null
  cause?: unknown
  subject?: string
  /** The work kind of the snapshot after the move (`after.work`). */
  work?: string
  /** The work kind of the snapshot before the move. */
  beforeWork?: string
  rowKind?: 'story' | 'epic'
}

/** A core transition entry `minutes` after T0: the subject's state went `before` to `after`. A null `before` is the log's first look. */
function transition(minutes: number, before: string | null, after: string, options: EntryOptions = {}): StoryPathEntry {
  const window = options.windowMinutes === undefined ? {} : { window: { since: options.windowMinutes === null ? null : iso(minutes - options.windowMinutes), until: iso(minutes) } }
  return {
    subject: options.subject ?? 'acme/app#7',
    at: iso(minutes),
    layer: 'core',
    kind: 'transition',
    entry: {
      before: before === null ? null : { state: before, ...(options.beforeWork === undefined ? {} : { work: options.beforeWork }) },
      after: { state: after, ...(options.decidedBy === undefined ? {} : { decidedBy: options.decidedBy }), ...(options.work === undefined ? {} : { work: options.work }), ...(options.rowKind === undefined ? {} : { rowKind: options.rowKind }) },
      ...window,
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    },
  }
}

/** One work kind of src/core/model.ts for each member of the union, so a new kind fails the table below until it is mapped. */
const WORK_KINDS: Record<Work['kind'], string> = { none: 'Queued', starting: 'Working', working: 'Working', delegating: 'Working', asking: 'Waiting', ended: 'Queued', stalled: 'Stalled', failed: 'Stalled', unknown: 'Queued' }

describe('phaseOf', () => {
  it('maps every work kind of a Ready story to its phase', () => {
    for (const [kind, phase] of Object.entries(WORK_KINDS)) expect([kind, phaseOf('Ready', kind)]).toEqual([kind, phase])
  })

  it('maps the ending and wait kinds the design names, and an absent work kind, to their phases', () => {
    expect(['question', 'waiting-on'].map((kind) => phaseOf('Ready', kind))).toEqual(['Waiting', 'Waiting'])
    expect(['silent', 'errored', 'missing', 'worktree-missing'].map((kind) => phaseOf('Ready', kind))).toEqual(['Stalled', 'Stalled', 'Stalled', 'Stalled'])
    expect(['claims-done', 'question-cancelled', 'something-new'].map((kind) => phaseOf('Ready', kind))).toEqual(['Queued', 'Queued', 'Queued'])
    expect(phaseOf('Ready', undefined)).toBe('Queued')
  })

  it('gives every other state its own phase whatever the work kind', () => {
    expect(phaseOf('Answer', 'working')).toBe('Answer')
    expect(phaseOf('HeldOnHold', 'stalled')).toBe('HeldOnHold')
    expect(phaseOf('InReview', undefined)).toBe('InReview')
  })
})

describe('buildStoryPath', () => {
  it('lists each turn of the subject with its number, time, phases, table row, reason, cause, window, time in phase and time since the previous step', () => {
    const path = buildStoryPath(
      [
        transition(0, null, 'Ready', { decidedBy: 'ready', windowMinutes: null, cause: [], work: 'none' }),
        transition(30, 'Ready', 'Answer', { decidedBy: 'answer', windowMinutes: 5, work: 'ended', cause: [{ kind: 'webhook', ref: 'delivery-1', at: iso(29), detail: 'issue_comment' }] }),
        transition(90, 'Answer', 'Ready', { decidedBy: 'ready', windowMinutes: 10, work: 'none', cause: [{ kind: 'op', ref: 'req-9', at: iso(88), detail: 'answer' }] }),
      ],
      NOW,
    )
    const reasonOf = (id: string): string | null => STORY_ROWS.find((row) => row.id === id)?.guard ?? null
    expect(reasonOf('ready')).not.toBeNull()
    expect(path).toMatchObject({
      subject: 'acme/app#7',
      current: 'Queued',
      steps: [
        { n: 1, at: iso(0), from: null, to: 'Queued', decidedBy: 'ready', reason: reasonOf('ready'), cause: [], windowMs: null, dwellMs: 30 * MIN, sincePreviousMs: null },
        { n: 2, at: iso(30), from: 'Queued', to: 'Answer', decidedBy: 'answer', reason: reasonOf('answer'), cause: [{ kind: 'webhook', ref: 'delivery-1', at: iso(29), detail: 'issue_comment' }], windowMs: 5 * MIN, dwellMs: 60 * MIN, sincePreviousMs: 30 * MIN },
        { n: 3, at: iso(90), from: 'Answer', to: 'Queued', decidedBy: 'ready', reason: reasonOf('ready'), cause: [{ kind: 'op', ref: 'req-9', at: iso(88), detail: 'answer' }], windowMs: 10 * MIN, dwellMs: null, sincePreviousMs: 60 * MIN },
      ],
    })
  })

  it('orders the steps by time whatever order the entries arrive in', () => {
    const path = buildStoryPath([transition(60, 'Answer', 'Ready'), transition(0, null, 'Ready'), transition(30, 'Ready', 'Answer')], NOW)
    expect(path.steps.map((step) => `${step.n} ${step.from} ${step.to}`)).toEqual(['1 null Queued', '2 Queued Answer', '3 Answer Queued'])
    expect(path.steps.map((step) => step.dwellMs)).toEqual([30 * MIN, 30 * MIN, null])
  })

  it('merges consecutive entries of one phase into one step, and numbers the steps that remain', () => {
    const path = buildStoryPath(
      [
        transition(0, null, 'Ready'),
        // The label changed, the state did not: `before` and `after` name one phase.
        transition(10, 'Ready', 'Ready'),
        transition(20, 'Ready', 'Answer'),
        // A second entry into the phase the subject is already in, as when an entry between them was lost.
        transition(25, 'Ready', 'Answer'),
        transition(40, 'Answer', 'Ready'),
      ],
      NOW,
    )
    expect(path.steps.map((step) => `${step.n} ${step.from} ${step.to} ${step.dwellMs}`)).toEqual([`1 null Queued ${20 * MIN}`, `2 Queued Answer ${20 * MIN}`, '3 Answer Queued null'])
    expect(path.current).toBe('Queued')
  })

  it('counts a change of work alone as a step when it changes the phase, and merges it when it does not', () => {
    const path = buildStoryPath(
      [
        transition(0, null, 'Ready', { work: 'none' }),
        transition(10, 'Ready', 'Ready', { beforeWork: 'none', work: 'working' }),
        // Working to delegating: one phase.
        transition(20, 'Ready', 'Ready', { beforeWork: 'working', work: 'delegating' }),
        transition(30, 'Ready', 'Ready', { beforeWork: 'delegating', work: 'asking' }),
        transition(40, 'Ready', 'Ready', { beforeWork: 'asking', work: 'stalled' }),
        transition(50, 'Ready', 'Ready', { beforeWork: 'stalled', work: 'ended' }),
      ],
      NOW,
    )
    expect(path.steps.map((step) => `${step.from} ${step.to}`)).toEqual(['null Queued', 'Queued Working', 'Working Waiting', 'Waiting Stalled', 'Stalled Queued'])
    expect(path.steps[1]?.dwellMs).toBe(20 * MIN)
  })

  it('names the phase of the entry\'s own `before` on step 1, and the previous step on a later one', () => {
    const path = buildStoryPath([transition(0, 'Ready', 'Ready', { beforeWork: 'none', work: 'working' }), transition(10, 'Answer', 'Review')], NOW)
    expect(path.steps.map((step) => `${step.from} ${step.to}`)).toEqual(['Queued Working', 'Working Review'])
  })

  it('counts a return to an earlier phase as a new step', () => {
    const path = buildStoryPath([transition(0, null, 'Ready'), transition(10, 'Ready', 'Blocked'), transition(20, 'Blocked', 'Ready'), transition(30, 'Ready', 'Blocked')], NOW)
    expect(path.steps.map((step) => step.to)).toEqual(['Queued', 'Blocked', 'Queued', 'Blocked'])
  })

  it('reads only core transition entries that name a state', () => {
    const attempt: StoryPathEntry = { subject: 'acme/app#7', at: iso(5), layer: 'action', kind: 'attempt', entry: { op: 'start', outcome: 'accepted' } }
    const check: StoryPathEntry = { subject: 'acme/app#7', at: iso(6), layer: 'ci', kind: 'check', entry: { durationMs: 1000 } }
    const unnamed: StoryPathEntry = { subject: 'acme/app#7', at: iso(7), layer: 'core', kind: 'transition', entry: { before: { label: 'a' }, after: { label: 'b' } } }
    // An entry of another layer or kind is ignored even when its content looks like a transition.
    const lookalike: StoryPathEntry = { ...transition(8, 'Answer', 'Review'), layer: 'action', kind: 'attempt' }
    const path = buildStoryPath([transition(0, null, 'Ready'), attempt, check, unnamed, lookalike, transition(10, 'Ready', 'Answer')], NOW)
    expect(path.steps.map((step) => step.to)).toEqual(['Queued', 'Answer'])
  })

  it('gives a step with no `decidedBy`, no `cause` or no window null, [] and null, and no reason', () => {
    const path = buildStoryPath([transition(0, null, 'Ready'), transition(10, 'Ready', 'Answer', { cause: 'not a list' })], NOW)
    expect(path.steps.map((step) => [step.decidedBy, step.reason, step.cause, step.windowMs])).toEqual([
      [null, null, [], null],
      [null, null, [], null],
    ])
  })

  it('keeps a step whose `window`, `decidedBy`, `work` or `before` the entry holds in a form it cannot read', () => {
    const garbled: StoryPathEntry = { subject: 'acme/app#7', at: iso(10), layer: 'core', kind: 'transition', entry: { before: 'Ready', after: { state: 'Answer', decidedBy: 5, work: 3 }, window: 'yesterday', cause: [{ kind: 3 }] } }
    const path = buildStoryPath([transition(0, null, 'Ready'), garbled], NOW)
    expect(path.steps[1]).toEqual({ n: 2, at: iso(10), from: 'Queued', to: 'Answer', decidedBy: null, reason: null, cause: [], windowMs: null, dwellMs: null, sincePreviousMs: 10 * MIN })
  })

  it('answers no subject, no current phase, no steps and an empty summary for no entries', () => {
    expect(buildStoryPath([], NOW)).toEqual({
      subject: null,
      current: null,
      steps: [],
      summary: { phase: null, sinceMs: null, totals: { owner: 0, queued: 0, working: 0, held: 0, closed: 0 }, loops: [], emptyTurns: 0, emptyRun: 0, looping: false },
    })
  })
})

describe('buildStoryPath reasons', () => {
  it('looks the guard text up in the story table, or in the epic table when the entry records an epic', () => {
    const story = buildStoryPath([transition(0, null, 'ClosedItems', { decidedBy: 'closed-items', rowKind: 'story' })], NOW)
    const epic = buildStoryPath([transition(0, null, 'ClosedItems', { decidedBy: 'closed-items', rowKind: 'epic' })], NOW)
    expect(story.steps[0]?.reason).toBe(STORY_ROWS.find((row) => row.id === 'closed-items')?.guard)
    expect(epic.steps[0]?.reason).toBe(EPIC_ROWS.find((row) => row.id === 'closed-items')?.guard)
  })

  it('looks an epic-only row up when the entry names no kind, and gives the id itself for an id no table holds', () => {
    const epicOnly = EPIC_ROWS.find((epicRow) => !STORY_ROWS.some((storyRow) => storyRow.id === epicRow.id))
    expect(epicOnly).toBeDefined()
    const path = buildStoryPath([transition(0, null, 'Ready', { decidedBy: epicOnly?.id }), transition(10, 'Ready', 'Answer', { decidedBy: 'no-such-row' })], NOW)
    expect(path.steps.map((step) => step.reason)).toEqual([epicOnly?.guard, 'no-such-row'])
  })
})

describe('buildStoryPath reasons for a change of work alone', () => {
  const reasonsOf = (entries: StoryPathEntry[]): Array<string | null> => buildStoryPath(entries, NOW).steps.map((step) => step.reason)
  const READY_GUARD = STORY_ROWS.find((row) => row.id === 'ready')?.guard ?? null

  it('describes the work change when the state stayed Ready, and keeps the guard text for the first look and for a state change', () => {
    expect(READY_GUARD).not.toBeNull()
    expect(
      reasonsOf([
        transition(0, null, 'Ready', { decidedBy: 'ready', work: 'none' }),
        transition(10, 'Ready', 'Ready', { decidedBy: 'ready', beforeWork: 'none', work: 'working' }),
        transition(20, 'Ready', 'Ready', { decidedBy: 'ready', beforeWork: 'working', work: 'ended' }),
        transition(30, 'Ready', 'Answer', { decidedBy: 'answer', beforeWork: 'ended', work: 'ended' }),
        transition(40, 'Answer', 'Ready', { decidedBy: 'ready', beforeWork: 'ended', work: 'none' }),
      ]),
    ).toEqual([READY_GUARD, 'a thread started', 'the thread ended with no outcome', STORY_ROWS.find((row) => row.id === 'answer')?.guard, READY_GUARD])
  })

  it('names the work kind of a thread that started', () => {
    const start = (work: string) => reasonsOf([transition(0, 'Ready', 'Ready', { decidedBy: 'ready', beforeWork: 'none', work })])[0]
    expect([start('working'), start('starting'), start('delegating')]).toEqual(['a thread started', 'a thread started (starting)', 'a thread started (delegating)'])
  })

  it('names the work kind of a thread that ended, unless it is none or ended', () => {
    const end = (work: string | undefined) => reasonsOf([transition(0, 'Ready', 'Ready', { decidedBy: 'ready', beforeWork: 'working', ...(work === undefined ? {} : { work }) })])[0]
    expect([end('none'), end('ended'), end('claims-done'), end('unknown'), end(undefined)]).toEqual([
      'the thread ended with no outcome',
      'the thread ended with no outcome',
      'the thread ended: claims-done',
      'the thread ended: unknown',
      'the thread ended with no outcome',
    ])
  })

  it('describes a thread that waits on a person and one that stalled', () => {
    expect(reasonsOf([transition(0, 'Ready', 'Ready', { decidedBy: 'ready', beforeWork: 'working', work: 'asking' })])).toEqual(['the thread is waiting on a person (asking)'])
    expect(reasonsOf([transition(0, 'Ready', 'Ready', { decidedBy: 'ready', beforeWork: 'working', work: 'stalled' })])).toEqual(['the thread is stalled'])
    expect(reasonsOf([transition(0, 'Ready', 'Ready', { decidedBy: 'ready', beforeWork: 'working', work: 'failed' })])).toEqual(['the thread is failed'])
  })
})

describe('buildStoryPath summary', () => {
  it('names the current phase and the time in it to `now`, and totals the time of each bucket', () => {
    const path = buildStoryPath(
      [
        transition(0, null, 'Ready', { work: 'none' }),
        transition(10, 'Ready', 'Ready', { work: 'working' }),
        transition(40, 'Ready', 'Answer', { work: 'ended' }),
        transition(100, 'Answer', 'Ready', { work: 'none' }),
        transition(110, 'Ready', 'Ready', { work: 'working' }),
      ],
      T0 + 200 * MIN,
    )
    expect(path.summary).toMatchObject({ phase: 'Working', sinceMs: 90 * MIN, totals: { owner: 60 * MIN, queued: 20 * MIN, working: 120 * MIN, held: 0, closed: 0 } })
  })

  it('puts each phase in its bucket: owner waits, queued, working, held and closed', () => {
    const order = ['Answer', 'Approve', 'Review', 'Repro', 'Define', 'Stopped', 'DoneClaimed', 'Waiting', 'Queued', 'Working', 'InReview', 'HeldMarker', 'HeldOnHold', 'Blocked', 'Deferred', 'Stalled', 'ClosedDone']
    const entries = order.map((phase, i) => {
      if (phase === 'Queued') return transition(i, null, 'Ready', { work: 'none' })
      if (phase === 'Working') return transition(i, null, 'Ready', { work: 'working' })
      if (phase === 'Waiting') return transition(i, null, 'Ready', { work: 'asking' })
      if (phase === 'Stalled') return transition(i, null, 'Ready', { work: 'stalled' })
      return transition(i, null, phase)
    })
    // One minute in each phase; the last runs to `now`.
    const path = buildStoryPath(entries, T0 + order.length * MIN)
    expect(path.steps.map((step) => step.to)).toEqual(order)
    expect(path.summary.totals).toEqual({ owner: 8 * MIN, queued: 1 * MIN, working: 2 * MIN, held: 5 * MIN, closed: 1 * MIN })
  })

  it('counts an outcome reached more than once from Working, and flags a loop when the last 3 turns ended alike', () => {
    // Working, Answer, Queued, Working, Answer, Queued, Working, Answer.
    const path = buildStoryPath(
      [
        transition(0, null, 'Ready', { work: 'working' }),
        transition(10, 'Ready', 'Answer', { work: 'ended' }),
        transition(20, 'Answer', 'Ready', { work: 'none' }),
        transition(30, 'Ready', 'Ready', { work: 'working' }),
        transition(40, 'Ready', 'Answer', { work: 'ended' }),
        transition(50, 'Answer', 'Ready', { work: 'none' }),
        transition(60, 'Ready', 'Ready', { work: 'working' }),
        transition(70, 'Ready', 'Answer', { work: 'ended' }),
      ],
      NOW,
    )
    expect(path.summary.loops).toEqual([{ phase: 'Answer', count: 3 }])
    expect(path.summary.looping).toBe(true)
  })

  it('does not flag a loop when the last 3 turns ended in different outcomes, or when an outcome came once', () => {
    const turns = (outcomes: Array<'Answer' | 'Review'>) =>
      outcomes.flatMap((outcome, i) => [transition(i * 30, i === 0 ? null : outcome, 'Ready', { work: 'working' }), transition(i * 30 + 10, 'Ready', outcome, { work: 'ended' }), transition(i * 30 + 20, outcome, 'Ready', { work: 'none' })])
    const mixed = buildStoryPath(turns(['Answer', 'Answer', 'Review']), NOW)
    expect(mixed.summary.loops).toEqual([{ phase: 'Answer', count: 2 }])
    expect(mixed.summary.looping).toBe(false)
    const once = buildStoryPath(turns(['Answer']), NOW)
    expect(once.summary.loops).toEqual([])
    expect(once.summary.looping).toBe(false)
  })

  it('puts Proposed and Verify in the owner bucket', () => {
    const path = buildStoryPath([transition(0, null, 'Proposed'), transition(10, 'Proposed', 'Verify'), transition(30, 'Verify', 'Ready', { work: 'none' })], T0 + 60 * MIN)
    expect(path.summary.totals).toEqual({ owner: 30 * MIN, queued: 30 * MIN, working: 0, held: 0, closed: 0 })
  })

  it('does not list Queued in loops: a turn from Working to Queued is an empty turn, counted apart', () => {
    // Working, Queued, Working, Queued, Working, Answer.
    const path = buildStoryPath(
      [
        transition(0, null, 'Ready', { work: 'working' }),
        transition(10, 'Ready', 'Ready', { work: 'none' }),
        transition(20, 'Ready', 'Ready', { work: 'working' }),
        transition(30, 'Ready', 'Ready', { work: 'none' }),
        transition(40, 'Ready', 'Ready', { work: 'working' }),
        transition(50, 'Ready', 'Answer', { work: 'ended' }),
      ],
      NOW,
    )
    expect(path.summary.loops).toEqual([])
    expect(path.summary.emptyTurns).toBe(2)
    expect(path.summary.emptyRun).toBe(0)
    expect(path.summary.looping).toBe(false)
  })

  it('sets looping when the last 3 turns all ended with no outcome, and reports the run', () => {
    const entries = [0, 1, 2].flatMap((i) => [transition(i * 20, null, 'Ready', { work: 'working' }), transition(i * 20 + 10, 'Ready', 'Ready', { work: 'none' })])
    const path = buildStoryPath(entries, NOW)
    expect(path.summary).toMatchObject({ loops: [], emptyTurns: 3, emptyRun: 3, looping: true })
  })

  it('counts an outcome only when the step before it is Working', () => {
    const path = buildStoryPath(
      [transition(0, null, 'Answer'), transition(10, 'Answer', 'Ready', { work: 'none' }), transition(20, 'Ready', 'Answer'), transition(30, 'Answer', 'Ready', { work: 'none' }), transition(40, 'Ready', 'Answer')],
      NOW,
    )
    expect(path.summary.loops).toEqual([])
  })
})

describe('layoutStateCircle', () => {
  const size = { width: 640, height: 480 }

  it('gives every story state a distinct point inside the box', () => {
    const layout = layoutStateCircle(STORY_STATES, size)
    expect(Object.keys(layout).sort()).toEqual([...STORY_STATES].sort())
    const points = Object.values(layout)
    expect(new Set(points.map(({ x, y }) => `${x},${y}`)).size).toBe(STORY_STATES.length)
    for (const { x, y } of points) {
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThanOrEqual(size.width)
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y).toBeLessThanOrEqual(size.height)
    }
  })

  it('puts the states on one circle around the middle of the box, the first at the top, in the order given', () => {
    const layout = layoutStateCircle(['A', 'B', 'C', 'D'], { width: 200, height: 100 })
    // The circle fits the shorter side: radius 50 around (100, 50), clockwise from the top.
    expect(layout).toEqual({ A: { x: 100, y: 0 }, B: { x: 150, y: 50 }, C: { x: 100, y: 100 }, D: { x: 50, y: 50 } })
  })

  it('gives the same points for the same input', () => {
    expect(layoutStateCircle(STORY_STATES, size)).toEqual(layoutStateCircle([...STORY_STATES], { ...size }))
  })

  it('keeps every point inside a box whose sides have more than two decimals', () => {
    const layout = layoutStateCircle(['A', 'B', 'C', 'D'], { width: 100.006, height: 100.006 })
    for (const { x, y } of Object.values(layout)) {
      expect(x).toBeLessThanOrEqual(100.006)
      expect(y).toBeLessThanOrEqual(100.006)
    }
  })

  it('lays out no states as an empty record, and rejects a box with no area', () => {
    expect(layoutStateCircle([], size)).toEqual({})
    expect(() => layoutStateCircle(['A'], { width: 0, height: 100 })).toThrow(RangeError)
  })
})
