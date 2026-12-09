// STL-9: the flow across stories, built from the path of each subject (`buildStoryPath`). Pure logic: entries of many subjects in, edges, loops and a looping-now list out.
import { describe, expect, it } from 'vitest'
import { buildFlow, type StoryPathEntry } from '../../../packages/core/src/index.ts'

const MIN = 60_000
const T0 = Date.UTC(2026, 10, 19, 0, 0, 0)
const iso = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString()
const NOW = T0 + 1000 * MIN

/** A core transition of `subject` `minutes` after T0; a null `before` is the log's first look. */
function move(subject: string, minutes: number, before: string | null, after: string, work?: string, rowKind: 'story' | 'epic' = 'story'): StoryPathEntry {
  return {
    subject,
    at: iso(minutes),
    layer: 'core',
    kind: 'transition',
    entry: { before: before === null ? null : { state: before }, after: { state: after, rowKind, ...(work === undefined ? {} : { work }) }, cause: [] },
  }
}

/** Working, then an owner state, then back to Working, `turns` times; each Working step lasts 10 minutes and each owner step 20. */
function asks(subject: string, turns: number, start = 0): StoryPathEntry[] {
  const entries: StoryPathEntry[] = [move(subject, start, null, 'Ready', 'working')]
  for (let i = 0; i < turns; i += 1) {
    entries.push(move(subject, start + 10 + i * 30, 'Ready', 'Answer', 'ended'))
    entries.push(move(subject, start + 30 + i * 30, 'Answer', 'Ready', 'working'))
  }
  return entries
}

describe('buildFlow edges', () => {
  it('counts each move once per step, the stories that made it, and the median time in the phase left', () => {
    const entries = [
      // acme/a#1: Working 10m, Answer 20m, Working, Answer.
      ...asks('acme/a#1', 2),
      // acme/b#2: Working, then Answer after 40m.
      move('acme/b#2', 0, null, 'Ready', 'working'),
      move('acme/b#2', 40, 'Ready', 'Answer', 'ended'),
    ]
    const flow = buildFlow(entries, NOW)
    const workingToAnswer = flow.edges.find((edge) => edge.from === 'Working' && edge.to === 'Answer')
    expect(workingToAnswer).toEqual({ from: 'Working', to: 'Answer', count: 3, stories: 2, medianFromMs: 10 * MIN })
    const answerToWorking = flow.edges.find((edge) => edge.from === 'Answer' && edge.to === 'Working')
    expect(answerToWorking).toEqual({ from: 'Answer', to: 'Working', count: 2, stories: 1, medianFromMs: 20 * MIN })
    expect(flow.edges.map((edge) => `${edge.from}>${edge.to}`)).toEqual(['Working>Answer', 'Answer>Working'])
    expect(flow.stories).toBe(2)
  })

  it('averages the middle two durations for an even count', () => {
    const entries = [...asks('acme/a#1', 1), move('acme/b#2', 0, null, 'Ready', 'working'), move('acme/b#2', 30, 'Ready', 'Answer', 'ended')]
    const edge = buildFlow(entries, NOW).edges.find((e) => e.from === 'Working' && e.to === 'Answer')
    expect(edge?.medianFromMs).toBe(20 * MIN)
  })
})

describe('buildFlow loops', () => {
  it('ranks outcomes by the stories they affect, then by the total count, with the most any one story reached', () => {
    const entries = [
      ...asks('acme/a#1', 3),
      ...asks('acme/b#2', 2),
      ...asks('acme/c#3', 1),
      // acme/d#4 reaches HeldOnHold twice from Working.
      move('acme/d#4', 0, null, 'Ready', 'working'),
      move('acme/d#4', 10, 'Ready', 'HeldOnHold'),
      move('acme/d#4', 20, 'HeldOnHold', 'Ready', 'working'),
      move('acme/d#4', 30, 'Ready', 'HeldOnHold'),
    ]
    expect(buildFlow(entries, NOW).loops).toEqual([
      { outcome: 'Answer', stories: 2, total: 5, maxPerStory: 3 },
      { outcome: 'HeldOnHold', stories: 1, total: 2, maxPerStory: 2 },
    ])
  })

  it('totals the turns that ended with no outcome and the stories that had one', () => {
    const entries = [
      move('acme/a#1', 0, null, 'Ready', 'working'),
      move('acme/a#1', 10, 'Ready', 'Ready', 'ended'),
      move('acme/a#1', 20, 'Ready', 'Ready', 'working'),
      move('acme/a#1', 30, 'Ready', 'Ready', 'ended'),
      ...asks('acme/b#2', 1),
    ]
    expect(buildFlow(entries, NOW).emptyTurns).toEqual({ turns: 2, stories: 1 })
  })
})

describe('buildFlow looping now', () => {
  it('lists the stories whose last 3 turns ended alike, longest in their phase first, with the loop text', () => {
    const entries = [
      ...asks('acme/a#1', 3, 0), // Working at 90
      ...asks('acme/b#2', 3, 400), // Working at 490
      ...asks('acme/c#3', 1, 0),
    ]
    const flow = buildFlow(entries, NOW)
    expect(flow.loopingNow).toEqual([
      { subject: 'acme/a#1', kind: 'story', current: 'Working', timeInCurrentMs: NOW - (T0 + 90 * MIN), loopText: 'asked 3 times' },
      { subject: 'acme/b#2', kind: 'story', current: 'Working', timeInCurrentMs: NOW - (T0 + 490 * MIN), loopText: 'asked 3 times' },
    ])
  })

  it('words a run of empty turns as turns that ended with no outcome', () => {
    const entries = [move('acme/a#1', 0, null, 'Ready', 'working')]
    for (let i = 0; i < 3; i += 1) entries.push(move('acme/a#1', 10 + i * 20, 'Ready', 'Ready', 'ended'), move('acme/a#1', 20 + i * 20, 'Ready', 'Ready', 'working'))
    expect(buildFlow(entries, NOW).loopingNow.map((item) => item.loopText)).toEqual(['3 turns ended with no outcome'])
  })
})

describe('buildFlow totals and kinds', () => {
  it('sums the time in each bucket over the stories, and counts them', () => {
    const entries = [...asks('acme/a#1', 1), ...asks('acme/b#2', 1)]
    const flow = buildFlow(entries, NOW)
    expect(flow.stories).toBe(2)
    expect(flow.totals.queued).toBe(0)
    // Each story: Working 10m, Answer 20m (owner), then Working to now (1000 - 30 minutes).
    expect(flow.totals.owner).toBe(2 * 20 * MIN)
    expect(flow.totals.working).toBe(2 * (10 * MIN + (1000 - 30) * MIN))
  })

  it('keeps stories by default and epics when asked, and leaves other subjects out', () => {
    const entries = [
      ...asks('acme/a#1', 1),
      move('acme/e#9', 0, null, 'Proposed', undefined, 'epic'),
      move('acme/e#9', 60, 'Proposed', 'Verify', undefined, 'epic'),
      move('pr:acme/a#5', 0, null, 'Ready', 'working'),
      move('pr:acme/a#5', 10, 'Ready', 'Answer'),
    ]
    const stories = buildFlow(entries, NOW)
    expect(stories.kind).toBe('story')
    expect(stories.stories).toBe(1)
    // Equal counts sort by name.
    expect(stories.edges.map((edge) => `${edge.from}>${edge.to}`)).toEqual(['Answer>Working', 'Working>Answer'])
    const epics = buildFlow(entries, NOW, { kind: 'epic' })
    expect(epics.kind).toBe('epic')
    expect(epics.stories).toBe(1)
    expect(epics.edges).toEqual([{ from: 'Proposed', to: 'Verify', count: 1, stories: 1, medianFromMs: 60 * MIN }])
  })
})
