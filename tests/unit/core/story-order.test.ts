import { describe, expect, it } from 'vitest'
import { cycles, flatten, highestAllowed, moveEpic, moveStories, nudge, reconcile, violations, type RepoOrder } from '../../../src/core/story-order.js'

const order = (...epics: Array<[string, string[]]>): RepoOrder => ({ repo: 'o/r', version: 1, epics: epics.map(([epic, stories]) => ({ epic, stories })) })
const blocks = (entries: Record<string, string[]>): ReadonlyMap<string, readonly string[]> => new Map(Object.entries(entries))

describe('flatten', () => {
  it('lists the stories across the epics in order', () => {
    expect(flatten(order(['E1', ['a', 'b']], ['E2', ['c']]))).toEqual(['a', 'b', 'c'])
  })
})

describe('highestAllowed', () => {
  it('puts a story blocked by rank 2 at 3 or lower', () => {
    const o = order(['E', ['x', 'b', 's']])
    expect(highestAllowed(o, 's', blocks({ s: ['b'] }))).toBe(3)
  })

  it('counts ranks without the story itself, so a story above its blocker is limited to the slot below it', () => {
    const o = order(['E', ['s', 'x', 'b']])
    expect(highestAllowed(o, 's', blocks({ s: ['b'] }))).toBe(3)
  })

  it('takes the lowest-ranked of several blockers', () => {
    const o = order(['E', ['b1', 'x', 'b2', 's']])
    expect(highestAllowed(o, 's', blocks({ s: ['b1', 'b2'] }))).toBe(4)
  })

  it('places no limit for a blocker the order does not hold (closed, cross-repo, unranked)', () => {
    const o = order(['E', ['a', 's']])
    expect(highestAllowed(o, 's', blocks({ s: ['other/repo#9', 'closed'] }))).toBe(1)
  })

  it('places no limit on a story with no blockers', () => {
    expect(highestAllowed(order(['E', ['a', 's']]), 's', blocks({}))).toBe(1)
  })

  it('gives an A and B cycle no limit and lists it in cycles', () => {
    const o = order(['E', ['x', 'A', 'B']])
    const edges = blocks({ A: ['B'], B: ['A'] })
    expect(highestAllowed(o, 'A', edges)).toBe(0)
    expect(highestAllowed(o, 'B', edges)).toBe(0)
    expect(cycles(edges)).toEqual([['A', 'B']])
  })

  it('lists no cycle for a chain', () => {
    expect(cycles(blocks({ A: ['B'], B: ['C'] }))).toEqual([])
  })
})

describe('violations', () => {
  it('names a story ranked at or above its blocker', () => {
    const o = order(['E', ['s', 'b']])
    expect(violations(o, blocks({ s: ['b'] }))).toEqual([{ story: 's', blocker: 'b' }])
  })

  it('names nothing for a story below its blocker, or for cycle members', () => {
    expect(violations(order(['E', ['b', 's']]), blocks({ s: ['b'] }))).toEqual([])
    expect(violations(order(['E', ['A', 'B']]), blocks({ A: ['B'], B: ['A'] }))).toEqual([])
  })
})

describe('reconcile', () => {
  it('drops a story that left its epic or closed, and appends new stories and epics last', () => {
    const o = order(['E1', ['a', 'b']], ['E2', ['c']])
    const next = reconcile(o, [
      { epic: 'E2', stories: ['c', 'd'] },
      { epic: 'E1', stories: ['b'] },
      { epic: 'E3', stories: ['e'] },
    ])
    expect(next.epics).toEqual([
      { epic: 'E1', stories: ['b'] },
      { epic: 'E2', stories: ['c', 'd'] },
      { epic: 'E3', stories: ['e'] },
    ])
  })

  it('starts from the given epics when no order is stored', () => {
    const next = reconcile(null, [{ epic: 'E1', stories: ['a'] }], 'o/r')
    expect(next).toEqual({ repo: 'o/r', version: 0, epics: [{ epic: 'E1', stories: ['a'] }] })
  })
})

describe('moveStories', () => {
  const o = order(['E1', ['a', 'b', 'c']], ['E2', ['d']])
  it('moves one story to a slot in its epic', () => {
    expect(flatten(moveStories(o, ['c'], { epic: 'E1', index: 0 }))).toEqual(['c', 'a', 'b', 'd'])
  })
  it('moves a selection together, in the order the selection holds in the list', () => {
    expect(flatten(moveStories(o, ['c', 'b'], { epic: 'E1', index: 0 }))).toEqual(['b', 'c', 'a', 'd'])
  })
  it('keeps a story in its own epic: a story from another epic is ignored', () => {
    expect(flatten(moveStories(o, ['d'], { epic: 'E1', index: 0 }))).toEqual(['a', 'b', 'c', 'd'])
  })
  it('moves an epic with its stories', () => {
    expect(flatten(moveEpic(o, 'E2', 0))).toEqual(['d', 'a', 'b', 'c'])
  })
})

describe('nudge', () => {
  const o = order(['E1', ['a', 'b', 'c', 'd']])
  it('moves a story one slot down or up', () => {
    expect(flatten(nudge(o, ['b'], 1))).toEqual(['a', 'c', 'b', 'd'])
    expect(flatten(nudge(o, ['c'], -1))).toEqual(['a', 'c', 'b', 'd'])
  })
  it('leaves a story at the edge, and keeps two adjacent selected stories together', () => {
    expect(flatten(nudge(o, ['a'], -1))).toEqual(['a', 'b', 'c', 'd'])
    expect(flatten(nudge(o, ['b', 'c'], 1))).toEqual(['a', 'd', 'b', 'c'])
  })
})
