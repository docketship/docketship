// docketship#3186: a story's hour budget counts the hours its threads run, not the days the story sits blocked between runs.
import { describe, expect, it, vi } from 'vitest'
import { createStoryBudget } from '../../src/budget/story-budget.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'

const STORY = 'story:acme/app#7'
const T0 = Date.parse('2026-11-07T00:00:00.000Z')
const HOUR = 3_600_000
const at = (hours: number): string => new Date(T0 + hours * HOUR).toISOString()

function rig() {
  const clock = { at: T0 }
  const park = vi.fn(async (_story: string, _comment: string) => {})
  const budget = createStoryBudget({
    store: createMemoryStateStore(),
    limits: { launches: 8, turns: 50, hours: 72 },
    now: () => new Date(clock.at),
    park,
    holder: 'bridge-a',
    warn: () => {},
  })
  return { budget, clock, park }
}

describe('story budget hours (#3186)', () => {
  it('counts the 2 hours a thread ran, not the 100 hours the story then sat with no running thread, and refuses no start', async () => {
    const { budget, clock, park } = rig()
    await budget.recordLaunch(STORY, 't1')
    await budget.recordRuns(STORY, [{ threadId: 't1', ordinal: 1, since: at(0) }])
    clock.at = T0 + 2 * HOUR
    await budget.recordRuns(STORY, [])
    clock.at = T0 + 102 * HOUR
    expect((await budget.spend(STORY)).hours).toBeCloseTo(2, 5)
    expect(await budget.check(STORY, 'launch')).toBeNull()
    expect(park).not.toHaveBeenCalled()
  })

  it('counts a running thread up to now, so a run past the hour limit hits it', async () => {
    const { budget, clock, park } = rig()
    await budget.recordLaunch(STORY, 't1')
    await budget.recordRuns(STORY, [{ threadId: 't1', ordinal: 1, since: at(0) }])
    clock.at = T0 + 80 * HOUR
    await budget.recordRuns(STORY, [{ threadId: 't1', ordinal: 1, since: at(0) }])
    expect((await budget.spend(STORY)).hours).toBeCloseTo(80, 5)
    expect(await budget.check(STORY, 'send')).toEqual({ limit: 'hours', spent: expect.closeTo(80, 5), budget: 72 })
    expect(park).toHaveBeenCalledTimes(1)
  })

  it('reports the running hours in the parked text', async () => {
    const { budget, clock, park } = rig()
    await budget.recordLaunch(STORY, 't1')
    await budget.recordRuns(STORY, [{ threadId: 't1', ordinal: 1, since: at(0) }])
    clock.at = T0 + 80 * HOUR
    await budget.check(STORY, 'send')
    const comment = park.mock.calls[0]?.[1] ?? ''
    expect(comment).toContain('its hour budget ran out (80.0 of 72 hours)')
    expect(comment).toContain('Spend since the last budget grant: 1 launches, 0 turns, 80.0 hours.')
  })

  it('records one start and one end for a run that two bridges both report', async () => {
    const { budget, clock } = rig()
    const running = [{ threadId: 't1', ordinal: 1, since: at(0) }]
    await budget.recordRuns(STORY, running)
    await budget.recordRuns(STORY, running)
    clock.at = T0 + 3 * HOUR
    await budget.recordRuns(STORY, [])
    await budget.recordRuns(STORY, [])
    clock.at = T0 + 50 * HOUR
    expect((await budget.spend(STORY)).hours).toBeCloseTo(3, 5)
  })

  it('counts two threads that ran at once as one stretch of hours', async () => {
    const { budget, clock } = rig()
    await budget.recordRuns(STORY, [
      { threadId: 't1', ordinal: 1, since: at(0) },
      { threadId: 't2', ordinal: 1, since: at(1) },
    ])
    clock.at = T0 + 4 * HOUR
    await budget.recordRuns(STORY, [])
    expect((await budget.spend(STORY)).hours).toBeCloseTo(4, 5)
  })

  it('counts a run that began before a grant only from the grant', async () => {
    const { budget, clock } = rig()
    const running = [{ threadId: 't1', ordinal: 1, since: at(0) }]
    await budget.recordRuns(STORY, running)
    clock.at = T0 + 60 * HOUR
    await budget.grant(STORY)
    await budget.recordRuns(STORY, running)
    clock.at = T0 + 70 * HOUR
    expect((await budget.spend(STORY)).hours).toBeCloseTo(10, 5)
  })

  it('ends a run the thread facts no longer show as running at the time the bridge saw it end', async () => {
    const { budget, clock } = rig()
    await budget.recordRuns(STORY, [{ threadId: 't1', ordinal: 1, since: at(0) }])
    clock.at = T0 + 1 * HOUR
    await budget.recordRuns(STORY, [{ threadId: 't1', ordinal: 2, since: at(1) }])
    clock.at = T0 + 2 * HOUR
    await budget.recordRuns(STORY, [])
    clock.at = T0 + 90 * HOUR
    expect((await budget.spend(STORY)).hours).toBeCloseTo(2, 5)
  })
})
