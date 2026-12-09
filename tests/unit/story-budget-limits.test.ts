// docketship#2347: the story budget's launch, turn and hour limits come from the shared `settings:story-budget` pref; a story with no saved limits uses the defaults (8 launches, 50 turns, 72 hours).
import { describe, expect, it } from 'vitest'
import { createStoryBudget } from '../../src/budget/story-budget.js'
import { DEFAULT_STORY_BUDGET, STORY_BUDGET_KEY, storyBudgetFromPrefs } from '../../src/budget/story-budget-limits.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'

const NOW = new Date('2026-11-07T12:00:00.000Z')
const STORY = 'story:acme/app#7'

describe('storyBudgetFromPrefs', () => {
  it('reads the defaults when the pref is unset', () => {
    expect(storyBudgetFromPrefs({})).toEqual({ limits: DEFAULT_STORY_BUDGET, overridden: false, problems: [] })
    expect(DEFAULT_STORY_BUDGET).toEqual({ launches: 8, turns: 50, hours: 72 })
  })

  it('reads a saved limit and fills the other two from the defaults', () => {
    const read = storyBudgetFromPrefs({ [STORY_BUDGET_KEY]: JSON.stringify({ turns: 20 }) })
    expect(read.limits).toEqual({ launches: 8, turns: 20, hours: 72 })
    expect(read.overridden).toBe(true)
    expect(read.problems).toEqual([])
  })

  it('names a value it cannot use and keeps the defaults', () => {
    const notJson = storyBudgetFromPrefs({ [STORY_BUDGET_KEY]: '{' })
    expect(notJson.limits).toEqual(DEFAULT_STORY_BUDGET)
    expect(notJson.overridden).toBe(false)
    expect(notJson.problems[0]).toContain(STORY_BUDGET_KEY)
    const negative = storyBudgetFromPrefs({ [STORY_BUDGET_KEY]: JSON.stringify({ launches: 0 }) })
    expect(negative.limits).toEqual(DEFAULT_STORY_BUDGET)
    expect(negative.problems[0]).toContain(STORY_BUDGET_KEY)
  })
})

describe('createStoryBudget with a limits reader', () => {
  it('reads the limits on each check, so a saved change applies to the next launch', async () => {
    let limits = { launches: 2, turns: 50, hours: 72 }
    const parked: string[] = []
    const budget = createStoryBudget({
      store: createMemoryStateStore(),
      limits: () => limits,
      now: () => NOW,
      park: async (story) => void parked.push(story),
      holder: 'test',
      warn: () => undefined,
    })
    await budget.recordLaunch(STORY, 'thread-1')
    expect(await budget.check(STORY, 'launch')).toBeNull()
    limits = { launches: 1, turns: 50, hours: 72 }
    expect(budget.limits.launches).toBe(1)
    expect(await budget.check(STORY, 'launch')).toEqual({ limit: 'launches', spent: 1, budget: 1 })
    expect(parked).toEqual([STORY])
  })

  it('a fixed limits object still works', () => {
    const budget = createStoryBudget({ store: createMemoryStateStore(), limits: { launches: 3, turns: 4, hours: 5 }, now: () => NOW, park: async () => undefined, holder: 'test', warn: () => undefined })
    expect(budget.limits).toEqual({ launches: 3, turns: 4, hours: 5 })
  })
})
