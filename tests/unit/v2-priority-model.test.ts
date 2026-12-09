// docketship#5082: what the /v2/priority page derives from the order view: percent and bar per epic, the story autostart takes, Starts next and Needs you.
import { describe, expect, it } from 'vitest'
import { TEST_OWNER } from '../helpers/test-owner.js'
import type { OrderView } from '../../src/page/priority-types.js'
import { listedStories, priorityV2Model, statusParts } from '../../src/page/v2/priority-v2-model.js'

const R = 'acme/app'
const ref = (n: number): string => `${R}#${n}`
const story = (n: number, epic: number, state: OrderView['stories'][string]['state'], extra: Partial<OrderView['stories'][string]> = {}): [string, OrderView['stories'][string]] => [ref(n), { number: n, title: `story ${n}`, url: `u${n}`, labels: ['story'], epic: ref(epic), blockedBy: [], state, note: null, ...extra }]

const view: OrderView = {
  order: { repo: R, version: 1, epics: [{ epic: ref(1), stories: [ref(10), ref(11)] }, { epic: ref(2), stories: [ref(20)] }, { epic: ref(3), stories: [] }] },
  epics: {
    [ref(1)]: { number: 1, title: 'EPIC: Alpha: outcome', url: 'u1', phase: 'explore', closed: Array.from({ length: 49 }, (_, i) => ({ number: 100 + i, title: 'd', url: 'd' })) },
    [ref(2)]: { number: 2, title: 'EPIC: Beta', url: 'u2', phase: null, closed: [] },
    [ref(3)]: { number: 3, title: 'EPIC: Empty', url: 'u3', phase: null, closed: [] },
  },
  stories: Object.fromEntries([story(10, 1, 'needs-you'), story(11, 1, 'blocked', { blockedBy: [ref(10)], labels: ['bug'] }), story(20, 2, 'ready')]),
  cycles: [],
}

describe('priorityV2Model (docketship#5082)', () => {
  const model = priorityV2Model(view, view.order, TEST_OWNER.name)

  it('draws only epics with an open story, ranked from 1', () => {
    expect(model.epics.map((e) => [e.rank, e.name])).toEqual([[1, 'Alpha'], [2, 'Beta']])
    expect(model.openStories).toBe(3)
  })

  it('gives percent, bar widths and the bar title from closed and open stories', () => {
    const alpha = model.epics[0]!
    // 49 closed + 2 open: 96%; the one waiting story of 51 draws at the 2.5% minimum.
    expect([alpha.percent, alpha.open, alpha.waiting, alpha.nearlyDone]).toEqual([96, 2, 1, true])
    expect(alpha.inkPct).toBe(96.1)
    expect(alpha.amberPct).toBe(2.5)
    expect(alpha.barTitle).toBe(`49 of 51 stories closed, 1 waiting on ${TEST_OWNER.name}.`)
    expect(model.epics[1]!.amberPct).toBe(0)
    expect(model.epics[1]!.barTitle).toBe('0 of 1 stories closed.')
  })

  it('kinds a story BUG, EXPLORE or BUILD and lists its blockers', () => {
    const [a, b] = model.epics[0]!.stories
    expect([a!.kind, b!.kind]).toEqual(['EXPLORE', 'BUG'])
    expect(b!.blockers).toEqual([{ ref: ref(10), number: 10 }])
  })

  it('names the story autostart takes, Starts next with its epic rank, and Needs you with the epic it closes', () => {
    expect(model.autostartNext).toBe(20)
    expect(model.startsNext).toEqual([{ ref: ref(20), number: 20, title: 'story 20', url: 'u20', epicName: 'Beta', rank: 2 }])
    expect(model.needs).toEqual([{ ref: ref(10), number: 10, title: 'story 10', closes: null, percent: 96 }])
    expect(statusParts(model)).toEqual({ epics: '2 epics', stories: '3 open stories', next: 20, waiting: '1 story needs' })
  })

  it('lists 3 or fewer stories in full and otherwise the next 2', () => {
    expect([0, 1, 3, 4, 5, 40].map(listedStories)).toEqual([0, 1, 3, 2, 2, 2])
  })
})

// docketship#5459: an epic with an open story is never drawn at 100%, and its bar never runs past the track.
describe('priorityV2Model epic progress (docketship#5459)', () => {
  /** One epic with `closed` closed stories and one open story per entry of `states`. */
  const epicOf = (closed: number, states: OrderView['stories'][string]['state'][]): OrderView => {
    const open = states.map((_, i) => 10 + i)
    return {
      order: { repo: R, version: 1, epics: [{ epic: ref(1), stories: open.map(ref) }] },
      epics: { [ref(1)]: { number: 1, title: 'EPIC: Big', url: 'u1', phase: null, closed: Array.from({ length: closed }, (_, i) => ({ number: 1000 + i, title: 'd', url: 'd' })) } },
      stories: Object.fromEntries(open.map((n, i) => story(n, 1, states[i]!))),
      cycles: [],
    }
  }

  it('caps an incomplete epic at 99% where 199 of 200 stories are closed', () => {
    const v = epicOf(199, ['ready'])
    const big = priorityV2Model(v, v.order, TEST_OWNER.name).epics[0]!
    expect([big.percent, big.open, big.nearlyDone]).toEqual([99, 1, true])
    expect(big.inkPct).toBeLessThanOrEqual(99)
  })

  it('keeps the closed and waiting segments of the bar inside 100% where the 2.5% minimum would overflow it', () => {
    // 98 closed + 2 open, one waiting on the owner: 98% ink plus the 2.5% amber minimum is 100.5%.
    const v = epicOf(98, ['needs-you', 'ready'])
    const epic = priorityV2Model(v, v.order, TEST_OWNER.name).epics[0]!
    expect(epic.amberPct).toBe(2.5)
    expect(epic.inkPct + epic.amberPct).toBeLessThanOrEqual(100)
    expect(epic.percent).toBe(98)
  })
})
