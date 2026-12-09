// STL-10: the lifecycle of a story from its row log entries, and the summary over many stories. Entries are shaped as the row log writes them (`packages/hub/src/rows/row-log.ts`).
import { describe, expect, it } from 'vitest'
import { STORY_TRANSITIONS } from '../../packages/core/src/story-transitions.ts'
import {
  DEAD_END_LIMITS_MS,
  EXPECTED_MOVES,
  actorOf,
  buildLifecycleSummary,
  buildStoryLifecycle,
  labelOf,
  stageOf,
  verbOf,
  type Stage,
} from '../../packages/core/src/story-lifecycle.ts'
import type { StoryPathEntry } from '../../packages/core/src/story-path.ts'

const T0 = Date.parse('2026-11-19T00:00:00.000Z')
const MIN = 60_000
const iso = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString()

interface Snap {
  state: string
  work?: string
  prStatus?: string
}

function move(minutes: number, before: Snap | null, after: Snap, extra: { cause?: unknown[]; since?: number | null; subject?: string } = {}): StoryPathEntry {
  return {
    subject: extra.subject ?? 'acme/app#1',
    at: iso(minutes),
    layer: 'core',
    kind: 'transition',
    entry: {
      before,
      after: { rowKind: 'story', ...after },
      window: { since: extra.since === undefined ? iso(minutes - 1) : extra.since === null ? null : iso(extra.since), until: iso(minutes) },
      cause: extra.cause ?? [],
    },
  }
}

describe('stageOf and labelOf', () => {
  it('maps each state to its stage and reads the PR status for InReview', () => {
    expect(['Define', 'Repro', 'Approve'].map((s) => stageOf(s))).toEqual(['Shaping', 'Shaping', 'Shaping'])
    expect(stageOf('Ready')).toBe('Building')
    expect(['Draft', 'Checking', 'Red', undefined].map((p) => stageOf('InReview', p))).toEqual(['PR & CI', 'PR & CI', 'PR & CI', 'PR & CI'])
    expect(['Mergeable', 'Auto'].map((p) => stageOf('InReview', p))).toEqual(['Merge', 'Merge'])
    expect(stageOf('InReview', 'NeedsReview')).toBe('Needs you')
    expect(['Answer', 'Review', 'Stopped', 'DoneClaimed'].map((s) => stageOf(s))).toEqual(Array(4).fill('Needs you'))
    expect(['HeldOnHold', 'HeldMarker', 'HeldData', 'HeldExternal', 'HeldUntrusted', 'Blocked', 'Deferred'].map((s) => stageOf(s))).toEqual(Array(7).fill('Held'))
    expect(['ClosedDone', 'ClosedDropped', 'ClosedItems'].map((s) => stageOf(s))).toEqual(Array(3).fill('Done'))
    expect(stageOf('Proposed')).toBeNull()
  })

  it('maps work kinds to the four labels', () => {
    expect(['starting', 'working', 'delegating'].map(labelOf)).toEqual(Array(3).fill('working'))
    expect(['asking', 'question', 'waiting-on'].map(labelOf)).toEqual(Array(3).fill('waiting'))
    expect(['stalled', 'silent', 'errored', 'failed', 'missing', 'worktree-missing'].map(labelOf)).toEqual(Array(6).fill('stalled'))
    expect([undefined, 'none', 'ended', 'unknown'].map(labelOf)).toEqual(Array(4).fill('queued'))
  })
})

describe('EXPECTED_MOVES', () => {
  it('lists every STORY_TRANSITIONS edge, mapped to stages, unless it stays in one stage', () => {
    const missing = STORY_TRANSITIONS.flatMap((edge) => {
      const from = stageOf(edge.from)
      const to = stageOf(edge.to)
      if (from === null || to === null || from === to) return []
      return EXPECTED_MOVES.some(([, f, t]) => f === from && t === to) ? [] : [`${edge.from} -> ${edge.to}`]
    })
    expect(missing).toEqual([])
  })

  it('names accept done for a move from DoneClaimed and close for other moves from Needs you to Done', () => {
    expect(verbOf('Needs you', 'Done', 'DoneClaimed')).toBe('accept done')
    expect(verbOf('Needs you', 'Done', 'Answer')).toBe('close')
    expect(verbOf('Done', 'Building')).toBe('unusual')
  })

  it('names force merge only when the last PR status was Red, Checking or Draft, and merge when it is unknown', () => {
    expect(['Red', 'Checking', 'Draft'].map((p) => verbOf('PR & CI', 'Done', 'InReview', p))).toEqual(Array(3).fill('force merge'))
    expect(verbOf('PR & CI', 'Done', 'InReview')).toBe('merge')
    expect(verbOf('PR & CI', 'Done', 'InReview', 'Mergeable')).toBe('merge')
  })
})

describe('actorOf', () => {
  it('names the owner for an op, the login or event for a webhook, the hub for a sweep or tick and a thread for an ending', () => {
    const cause = (kind: string, actor?: { login: string }) => ({ kind, ref: 'r', at: iso(0), ...(actor === undefined ? {} : { actor }) })
    expect(actorOf(cause('op'))).toBe('you')
    expect(actorOf(cause('webhook', { login: 'octo' }))).toBe('octo')
    expect(actorOf(cause('webhook'))).toBe('event')
    expect(actorOf(cause('sweep'))).toBe('hub')
    expect(actorOf(cause('tick'))).toBe('hub')
    expect(actorOf(cause('ending'))).toBe('thread')
    expect(actorOf(null)).toBe('unknown')
  })
})

describe('buildStoryLifecycle', () => {
  it('builds stage segments with label sub-segments, moves with verb and actor, and the CI retry loop', () => {
    const entries = [
      move(0, { state: 'Approve' }, { state: 'Approve' }),
      move(10, { state: 'Approve' }, { state: 'Ready' }, { cause: [{ kind: 'op', ref: 'req', at: iso(9), detail: 'approve' }] }),
      move(20, { state: 'Ready' }, { state: 'Ready', work: 'working' }),
      move(60, { state: 'Ready', work: 'working' }, { state: 'InReview', prStatus: 'Checking' }, { cause: [{ kind: 'webhook', ref: 'd1', at: iso(59), actor: { login: 'octo' } }] }),
      move(70, { state: 'InReview', prStatus: 'Checking' }, { state: 'InReview', prStatus: 'Red' }),
      move(80, { state: 'InReview', prStatus: 'Red' }, { state: 'InReview', prStatus: 'Checking' }),
      move(90, { state: 'InReview', prStatus: 'Checking' }, { state: 'InReview', prStatus: 'Mergeable' }),
      move(100, { state: 'InReview', prStatus: 'Mergeable' }, { state: 'ClosedDone' }, { cause: [{ kind: 'op', ref: 'm', at: iso(99), detail: 'merge' }] }),
    ]
    const life = buildStoryLifecycle(entries, T0 + 200 * MIN)
    expect(life.subject).toBe('acme/app#1')
    expect(life.segments.map((s) => [s.stage, s.enter, s.durationMs])).toEqual([
      ['Shaping', iso(0), 10 * MIN],
      ['Building', iso(10), 50 * MIN],
      ['PR & CI', iso(60), 30 * MIN],
      ['Merge', iso(90), 10 * MIN],
      ['Done', iso(100), 100 * MIN],
    ])
    expect(life.segments[1]?.labels.map((l) => [l.label, l.durationMs])).toEqual([['queued', 10 * MIN], ['working', 40 * MIN]])
    expect(life.moves.map((m) => [m.verb, m.actor, m.causeKind, m.gapMs])).toEqual([
      ['approve', 'you', 'op', MIN],
      ['open PR', 'octo', 'webhook', MIN],
      ['pass checks', 'unknown', null, MIN],
      ['merge', 'you', 'op', MIN],
    ])
    expect(life.moves[1]?.fromDwellMs).toBe(50 * MIN)
    expect(life.loops).toContainEqual({ kind: 'ci-retry', stage: 'PR & CI', count: 1, totalMs: 10 * MIN })
    expect(life.current).toMatchObject({ stage: 'Done', label: 'queued', sinceMs: 100 * MIN })
    expect(life.flags).toEqual([])
    expect(life.stageMs['PR & CI']).toBe(30 * MIN)
  })

  it('counts a recheck, an empty turn, a stall and the queue wait of a stage', () => {
    const entries = [
      move(0, null, { state: 'Ready', work: 'working' }),
      move(30, { state: 'Ready', work: 'working' }, { state: 'Ready', work: 'ended' }),
      move(40, { state: 'Ready', work: 'ended' }, { state: 'Ready', work: 'stalled' }),
      move(55, { state: 'Ready', work: 'stalled' }, { state: 'InReview', prStatus: 'Mergeable' }),
      move(60, { state: 'InReview', prStatus: 'Mergeable' }, { state: 'InReview', prStatus: 'Checking' }),
    ]
    const life = buildStoryLifecycle(entries, T0 + 70 * MIN)
    expect(life.loops).toContainEqual({ kind: 'recheck', stage: 'Merge', count: 1, totalMs: null })
    expect(life.loops).toContainEqual({ kind: 'empty-turn', stage: 'Building', count: 1, totalMs: null })
    expect(life.loops).toContainEqual({ kind: 'stall', stage: null, count: 1, totalMs: 15 * MIN })
    expect(life.loops).toContainEqual({ kind: 'queue-wait', stage: 'Building', count: 1, totalMs: 10 * MIN })
  })

  it('flags a flip-flop inside 10 minutes, a regression from Merge to Building and a reopen from Done', () => {
    const entries = [
      move(0, { state: 'Ready' }, { state: 'Define' }),
      move(5, { state: 'Define' }, { state: 'Ready' }),
      move(60, { state: 'Ready' }, { state: 'InReview', prStatus: 'Mergeable' }),
      move(70, { state: 'InReview', prStatus: 'Mergeable' }, { state: 'Ready' }),
      move(80, { state: 'Ready' }, { state: 'ClosedDone' }),
      move(90, { state: 'ClosedDone' }, { state: 'Stopped' }),
    ]
    const kinds = buildStoryLifecycle(entries, T0 + 91 * MIN).flags.map((f) => [f.kind, f.at])
    expect(kinds).toContainEqual(['flip-flop', iso(5)])
    expect(kinds).toContainEqual(['regression', iso(70)])
    expect(kinds).toContainEqual(['regression', iso(90)])
  })

  it('flags a loop when the same move happens 3 times, and when 3 turns end alike', () => {
    const turns: StoryPathEntry[] = [move(0, null, { state: 'Ready', work: 'working' })]
    for (let i = 0; i < 3; i += 1) {
      turns.push(move(10 + i * 20, { state: 'Ready', work: 'working' }, { state: 'Ready', work: 'ended' }))
      turns.push(move(20 + i * 20, { state: 'Ready', work: 'ended' }, { state: 'Ready', work: 'working' }))
    }
    const loops = buildStoryLifecycle(turns, T0 + 100 * MIN).flags.filter((f) => f.kind === 'loop')
    expect(loops).toHaveLength(1)
    expect(loops[0]?.detail).toContain('3 turns in a row ended at Building (queued)')
    const asks = [
      move(0, { state: 'Ready' }, { state: 'Ready' }),
      move(30, { state: 'Ready' }, { state: 'Answer' }),
      move(60, { state: 'Answer' }, { state: 'Ready' }),
      move(90, { state: 'Ready' }, { state: 'Answer' }),
      move(120, { state: 'Answer' }, { state: 'Ready' }),
      move(150, { state: 'Ready' }, { state: 'Answer' }),
    ]
    expect(buildStoryLifecycle(asks, T0 + 160 * MIN).flags.filter((f) => f.kind === 'loop')).toMatchObject([{ at: iso(150), detail: 'ask you (Building to Needs you) 3 times' }])
    expect(buildStoryLifecycle(asks.slice(0, 5), T0 + 160 * MIN).flags.filter((f) => f.kind === 'loop')).toEqual([])
  })

  it('flags an off-list move seen within 2 minutes as unusual, and leaves a longer window as a missed step', () => {
    const quick = [move(0, { state: 'Define' }, { state: 'Define' }), move(30, { state: 'Define' }, { state: 'InReview', prStatus: 'Checking' }, { since: 29 })]
    expect(buildStoryLifecycle(quick, T0 + 31 * MIN).flags.map((f) => f.kind)).toEqual(['unusual'])
    const slow = [move(0, { state: 'Define' }, { state: 'Define' }), move(60, { state: 'Define' }, { state: 'InReview', prStatus: 'Checking' }, { since: 20 })]
    expect(buildStoryLifecycle(slow, T0 + 61 * MIN).flags).toEqual([])
    const unknown = [move(0, { state: 'Define' }, { state: 'Define' }), move(60, { state: 'Define' }, { state: 'InReview', prStatus: 'Checking' }, { since: null })]
    expect(buildStoryLifecycle(unknown, T0 + 61 * MIN).flags).toEqual([])
  })

  it('flags a dead end past each limit, and none inside Needs you', () => {
    const queued = [move(0, null, { state: 'Ready' })]
    expect(buildStoryLifecycle(queued, T0 + DEAD_END_LIMITS_MS.buildingQueued - 1).flags).toEqual([])
    expect(buildStoryLifecycle(queued, T0 + DEAD_END_LIMITS_MS.buildingQueued).flags).toMatchObject([{ kind: 'dead-end', stage: 'Building', ageMs: DEAD_END_LIMITS_MS.buildingQueued, limitMs: DEAD_END_LIMITS_MS.buildingQueued }])
    const stalled = [move(0, null, { state: 'Ready', work: 'stalled' })]
    expect(buildStoryLifecycle(stalled, T0 + DEAD_END_LIMITS_MS.stalled).flags.map((f) => f.detail)).toEqual(['stalled'])
    const red = [move(0, null, { state: 'InReview', prStatus: 'Red' })]
    expect(buildStoryLifecycle(red, T0 + DEAD_END_LIMITS_MS.redWithoutFix).flags.map((f) => f.detail)).toEqual(['PR Red with no fix thread'])
    const fixing = [move(0, null, { state: 'InReview', prStatus: 'Red', work: 'working' })]
    expect(buildStoryLifecycle(fixing, T0 + DEAD_END_LIMITS_MS.redWithoutFix).flags).toEqual([])
    const merge = [move(0, null, { state: 'InReview', prStatus: 'Mergeable' })]
    expect(buildStoryLifecycle(merge, T0 + DEAD_END_LIMITS_MS.mergeUnmerged).flags.map((f) => f.detail)).toEqual(['Merge unmerged'])
    const held = [move(0, null, { state: 'HeldOnHold' })]
    expect(buildStoryLifecycle(held, T0 + DEAD_END_LIMITS_MS.heldUnchanged).flags.map((f) => f.detail)).toEqual(['Held unchanged'])
    const answer = [move(0, null, { state: 'Answer' })]
    expect(buildStoryLifecycle(answer, T0 + 100 * DEAD_END_LIMITS_MS.heldUnchanged).flags).toEqual([])
  })

  it('ignores epics, non-transition entries and entries with no story state', () => {
    const epic: StoryPathEntry = { subject: 'acme/app#9', at: iso(0), layer: 'core', kind: 'transition', entry: { before: null, after: { state: 'Verify', rowKind: 'epic' }, cause: [] } }
    const attempt: StoryPathEntry = { subject: 'acme/app#1', at: iso(1), layer: 'core', kind: 'action', entry: {} }
    const proposed = move(2, null, { state: 'Proposed' })
    expect(buildStoryLifecycle([epic, attempt, proposed], T0 + 10 * MIN)).toMatchObject({ subject: null, current: null, segments: [], moves: [] })
  })
})

describe('a PR & CI story that closes done', () => {
  it('reads as merge when the log never recorded a PR status, and as force merge from a Checking PR', () => {
    const unknown = [move(0, null, { state: 'InReview' }), move(10, { state: 'InReview' }, { state: 'ClosedDone' })]
    expect(buildStoryLifecycle(unknown, T0 + 20 * MIN).moves.map((m) => m.verb)).toEqual(['merge'])
    const checking = [move(0, null, { state: 'InReview', prStatus: 'Checking' }), move(10, { state: 'InReview', prStatus: 'Checking' }, { state: 'ClosedDone' })]
    expect(buildStoryLifecycle(checking, T0 + 20 * MIN).moves.map((m) => m.verb)).toEqual(['force merge'])
  })
})

describe('buildLifecycleSummary', () => {
  const story = (n: number, entries: (subject: string) => StoryPathEntry[], now: number) => buildStoryLifecycle(entries(`acme/app#${n}`), now)

  it('adds up moves, paths, loops, Needs-you time, stuck stories and the board', () => {
    const now = T0 + 10_000 * MIN
    const happy = (subject: string): StoryPathEntry[] => [
      move(0, null, { state: 'Ready', work: 'working' }, { subject }),
      move(60, { state: 'Ready', work: 'working' }, { state: 'InReview', prStatus: 'Checking' }, { subject }),
      move(90, { state: 'InReview', prStatus: 'Checking' }, { state: 'InReview', prStatus: 'Mergeable' }, { subject }),
      move(100, { state: 'InReview', prStatus: 'Mergeable' }, { state: 'ClosedDone' }, { subject }),
    ]
    const asked = (subject: string): StoryPathEntry[] => [
      move(0, null, { state: 'Ready', work: 'working' }, { subject }),
      move(30, { state: 'Ready', work: 'working' }, { state: 'Answer' }, { subject, cause: [{ kind: 'ending', ref: 'e', at: iso(29) }] }),
      move(90, { state: 'Answer' }, { state: 'Ready', work: 'working' }, { subject, cause: [{ kind: 'op', ref: 'a', at: iso(89) }] }),
      move(100, { state: 'Ready', work: 'working' }, { state: 'Answer' }, { subject, cause: [{ kind: 'ending', ref: 'e2', at: iso(99) }] }),
    ]
    const stuckStory = (subject: string): StoryPathEntry[] => [move(0, null, { state: 'Ready', work: 'stalled' }, { subject })]
    const summary = buildLifecycleSummary([story(1, happy, now), story(2, happy, now), story(3, asked, now), story(4, stuckStory, now)], now)
    expect(summary.stories).toBe(4)
    expect(summary.stageMoves).toContainEqual({ from: 'Building', to: 'PR & CI', verb: 'open PR', count: 2, stories: 2, medianFromMs: 60 * MIN })
    expect(summary.stageMoves).toContainEqual({ from: 'Needs you', to: 'Building', verb: 'answer', count: 1, stories: 1, medianFromMs: 60 * MIN })
    expect(summary.topPaths[0]).toEqual({ path: ['Building', 'PR & CI', 'Merge', 'Done'] satisfies Stage[], stories: 2, medianTotalMs: 10_000 * MIN })
    expect(summary.slowestPaths).toHaveLength(3)
    expect(summary.flags).toContainEqual({ kind: 'dead-end', stories: 1, total: 1 })
    expect(summary.needsYou.entries).toBe(2)
    expect(summary.needsYou.byStatus).toEqual([{ key: 'Answer', entries: 2, totalMs: 60 * MIN + (10_000 - 100) * MIN }])
    expect(summary.needsYou.byCause).toEqual([{ key: 'ending', entries: 2, totalMs: 60 * MIN + (10_000 - 100) * MIN }])
    expect(summary.stuck).toEqual([{ subject: 'acme/app#4', stage: 'Building', label: 'stalled', reason: 'stalled', ageMs: 10_000 * MIN, limitMs: DEAD_END_LIMITS_MS.stalled }])
    expect(summary.board).toContainEqual({ stage: 'Done', label: 'queued', count: 2 })
    expect(summary.board).toContainEqual({ stage: 'Needs you', label: 'queued', count: 1 })
    expect(summary.board).toContainEqual({ stage: 'Building', label: 'stalled', count: 1 })
  })

  it('counts a story once per loop kind, however many stages it has the loop in', () => {
    const now = T0 + 600 * MIN
    // Queued in Building, then queued in Merge: two queue-wait loops of one story.
    const queuedTwice = (subject: string): StoryPathEntry[] => [move(0, null, { state: 'Ready' }, { subject }), move(30, { state: 'Ready' }, { state: 'InReview', prStatus: 'Mergeable' }, { subject })]
    const summary = buildLifecycleSummary([story(1, queuedTwice, now), story(2, queuedTwice, now)], now)
    expect(summary.loops).toEqual([{ kind: 'queue-wait', stories: 2, total: 4 }])
    for (const row of [...summary.loops, ...summary.flags]) expect(row.stories).toBeLessThanOrEqual(summary.stories)
  })

  it('counts stories now in each stage by status', () => {
    const now = T0 + 600 * MIN
    const at = (state: Snap) => (subject: string): StoryPathEntry[] => [move(0, null, state, { subject })]
    const summary = buildLifecycleSummary(
      [story(1, at({ state: 'Answer' }), now), story(2, at({ state: 'Answer' }), now), story(3, at({ state: 'InReview', prStatus: 'NeedsReview' }), now), story(4, at({ state: 'HeldData' }), now), story(5, at({ state: 'ClosedDone' }), now)],
      now,
    )
    expect(summary.boardStatuses).toContainEqual({ stage: 'Needs you', status: 'Answer', count: 2 })
    expect(summary.boardStatuses).toContainEqual({ stage: 'Needs you', status: 'NeedsReview', count: 1 })
    expect(summary.boardStatuses).toContainEqual({ stage: 'Held', status: 'HeldData', count: 1 })
    expect(summary.boardStatuses).toContainEqual({ stage: 'Done', status: 'ClosedDone', count: 1 })
  })

  it('answers zeros for no subjects', () => {
    expect(buildLifecycleSummary([], T0)).toMatchObject({ stories: 0, stageMoves: [], topPaths: [], stuck: [], board: [], needsYou: { entries: 0, totalMs: 0 } })
  })
})
