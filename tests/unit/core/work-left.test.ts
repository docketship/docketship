// docketship#2955, reqts/picker-home-redesign.md piece 2 item 4: days of work left at the current pace, with the growth Claude adds to epics while they run.
import { describe, expect, it } from 'vitest'
import { addEpicBy, donePerDay, epicDaysLeft, growthFactor, isJamesEpic, workLeft } from '../../../src/core/work-left.ts'
import type { RepoOrder } from '../../../src/core/story-order.ts'

describe('workLeft', () => {
  it('41 open stories × growth 1.6 ÷ 7.3 done per day gives 9 days', () => {
    expect(workLeft(41, 1.6, 7.3)).toBe(9)
  })

  it('0 stories done per day gives no number and does not throw', () => {
    expect(workLeft(41, 1.6, 0)).toBeNull()
    expect(workLeft(0, 1.6, 0)).toBeNull()
  })

  it('no open stories gives 0 days', () => {
    expect(workLeft(0, 1.6, 7.3)).toBe(0)
  })
})

describe('growthFactor', () => {
  it('fewer than 3 closed epics with a Build record gives factor 1 and the label estimate', () => {
    expect(growthFactor([])).toEqual({ factor: 1, estimate: true })
    expect(growthFactor([{ atBuild: 5, final: 10 }, { atBuild: 4, final: 8 }])).toEqual({ factor: 1, estimate: true })
  })

  it('3 closed epics give the median of final ÷ atBuild, and no estimate label', () => {
    expect(growthFactor([{ atBuild: 10, final: 16 }, { atBuild: 10, final: 12 }, { atBuild: 5, final: 10 }])).toEqual({ factor: 1.6, estimate: false })
  })

  it('a record with no stories at Build start is not counted', () => {
    expect(growthFactor([{ atBuild: 0, final: 4 }, { atBuild: 10, final: 16 }, { atBuild: 10, final: 12 }])).toEqual({ factor: 1, estimate: true })
  })
})

describe('epicDaysLeft', () => {
  const order: RepoOrder = { repo: 'a/b', version: 1, epics: [{ epic: 'a/b#2', stories: [] }, { epic: 'a/b#1', stories: [] }] }

  it('follows priority order: epic 1 finishes before the count for epic 2 starts', () => {
    const open = new Map([['a/b#1', 20], ['a/b#2', 10]])
    // Order is #2 then #1. At 10 per day: #2 finishes on day 1; #1 starts after it and finishes on day 3.
    expect([...epicDaysLeft(order, open, 10)]).toEqual([['a/b#2', 1], ['a/b#1', 3]])
  })

  it('applies the growth factor, and leaves an epic with no open stories at 0', () => {
    const open = new Map([['a/b#1', 0], ['a/b#2', 10]])
    expect([...epicDaysLeft(order, open, 10, 2)]).toEqual([['a/b#2', 2], ['a/b#1', 2]])
  })

  it('places an epic the order does not hold after the ordered ones, by number', () => {
    const open = new Map([['a/b#1', 10], ['a/b#9', 10], ['a/b#7', 10]])
    expect([...epicDaysLeft({ ...order, epics: [{ epic: 'a/b#1', stories: [] }] }, open, 10)].map(([epic]) => epic)).toEqual(['a/b#1', 'a/b#7', 'a/b#9'])
  })

  it('gives no days when 0 stories are done per day', () => {
    expect(epicDaysLeft(order, new Map([['a/b#1', 5]]), 0).size).toBe(0)
  })
})

describe('donePerDay', () => {
  it('is the mean of the last 14 complete days', () => {
    expect(donePerDay([...Array.from({ length: 3 }, () => 100), ...Array.from({ length: 14 }, (_, i) => (i % 2 === 0 ? 8 : 6))])).toBe(7)
  })

  it('is 0 with no history', () => {
    expect(donePerDay([])).toBe(0)
  })
})

describe('isJamesEpic', () => {
  it('counts an epic unless its labels mark it as filed by automation', () => {
    expect(isJamesEpic({ labels: ['epic'] })).toBe(true)
    expect(isJamesEpic({ labels: ['epic', 'self-heal'] })).toBe(false)
    expect(isJamesEpic({ labels: ['epic', 'mechanical/refactor'] })).toBe(false)
  })

  // docketship#3025: a thread files an epic with only the `epic` label, so the issue author tells it from James's.
  it('an epic whose issue author is a bot does not count, whatever its labels', () => {
    expect(isJamesEpic({ labels: ['epic'], author: { login: 'docketship[bot]', isBot: true } })).toBe(false)
    expect(isJamesEpic({ labels: [], author: { login: null, isBot: true } })).toBe(false)
  })

  // docketship#3103: a thread that runs `gh issue create` under James's login files an epic whose author is `example-owner` (a `User`), so the author test
  // alone counts it. The thread adds the `thread-filed` label (`src/templates/_work-rules.md`, Follow-ups).
  it('an epic carrying the thread-filed label does not count, even with a person as its author', () => {
    expect(isJamesEpic({ labels: ['epic', 'thread-filed'], author: { login: 'example-owner', isBot: false } })).toBe(false)
    expect(isJamesEpic({ labels: ['epic', 'thread-filed'] })).toBe(false)
    expect(isJamesEpic({ labels: ['epic', 'rebuild'], author: { login: 'example-owner', isBot: false } })).toBe(true)
  })

  it('an epic whose author is a person counts, and so does one with no author read', () => {
    expect(isJamesEpic({ labels: ['epic'], author: { login: 'example-owner', isBot: false } })).toBe(true)
    expect(isJamesEpic({ labels: ['epic'] })).toBe(true)
  })
})

describe('addEpicBy', () => {
  it('is the date `days` after now, UTC', () => {
    expect(addEpicBy(new Date('2026-11-10T15:00:00Z'), 9)).toBe('2026-11-19')
  })
})
