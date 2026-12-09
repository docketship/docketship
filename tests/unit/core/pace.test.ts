import { describe, expect, it } from 'vitest'
import { ciChip, dailySeries, machineState, paceChip, paceFromEvents, slotsWithReserve } from '../../../src/core/pace.js'

const MIN = 60_000
const days = (n: number, value: number): number[] => Array.from({ length: n }, () => value)

// reqts/picker-home-redesign.md piece 2 item 3: normal is the trailing 14-day median of the daily count.
describe('paceChip', () => {
  it('reads learning with 6 days of history', () => {
    expect(paceChip(days(6, 10), 12)).toEqual({ state: 'learning', deltaPct: null })
  })

  it('reads learning when the normal is 0', () => {
    expect(paceChip(days(14, 0), 3)).toEqual({ state: 'learning', deltaPct: null })
  })

  it('reads off with deltaPct 20 for normal 10 and today 12', () => {
    expect(paceChip(days(14, 10), 12)).toEqual({ state: 'off', deltaPct: 20 })
  })

  it('reads ok for 10.5 against a normal of 10', () => {
    expect(paceChip(days(14, 10), 10.5)).toEqual({ state: 'ok', deltaPct: 5 })
  })

  it('reads ok at exactly 10% either side and off just past it', () => {
    expect(paceChip(days(14, 10), 11).state).toBe('ok')
    expect(paceChip(days(14, 10), 9).state).toBe('ok')
    expect(paceChip(days(14, 10), 11.2).state).toBe('off')
    expect(paceChip(days(14, 10), 7).deltaPct).toBe(-30)
  })

  it('takes the median of only the last 14 entries', () => {
    expect(paceChip([...days(10, 100), ...days(14, 10)], 10)).toEqual({ state: 'ok', deltaPct: 0 })
  })
})

describe('ciChip', () => {
  it('shows +3.1 min for a weekly median of 14 to 17.1 minutes', () => {
    expect(ciChip([14 * MIN], [17.1 * MIN])).toEqual({ show: true, deltaMin: 3.1 })
  })

  it('hides a 12 to 12.5 minute change', () => {
    expect(ciChip([12 * MIN], [12.5 * MIN])).toMatchObject({ show: false })
  })

  it('hides a change of 10% or more that is under a minute', () => {
    expect(ciChip([5 * MIN], [5.8 * MIN])).toMatchObject({ show: false })
  })

  it('hides a change over a minute that is under 10%', () => {
    expect(ciChip([30 * MIN], [31.5 * MIN])).toMatchObject({ show: false })
  })

  it('uses the median of each week and shows a speed-up as a negative change', () => {
    expect(ciChip([20 * MIN, 20 * MIN, 90 * MIN], [10 * MIN, 12 * MIN, 12 * MIN])).toEqual({ show: true, deltaMin: -8 })
  })

  it('hides the chip when either week has no runs', () => {
    expect(ciChip([], [10 * MIN])).toEqual({ show: false, deltaMin: 0 })
    expect(ciChip([10 * MIN], [])).toEqual({ show: false, deltaMin: 0 })
  })
})

describe('machineState', () => {
  it('is hot when loadOne exceeds maxLoad and ok at or under it', () => {
    expect(machineState(9.1, 8)).toBe('hot')
    expect(machineState(8, 8)).toBe('ok')
    expect(machineState(2, 8)).toBe('ok')
  })

  it('is ok when the machine has no maxLoad to compare with', () => {
    expect(machineState(50, null)).toBe('ok')
  })
})

// piece 2 item 2: dashed squares are the reserve for James's own threads, taken from open slots.
describe('slotsWithReserve', () => {
  it('takes the reserve from open slots, in machine order, never from a busy slot', () => {
    expect(slotsWithReserve([{ total: 4, busy: 3 }, { total: 4, busy: 0 }], 2)).toEqual([
      { total: 4, busy: 3, reserved: 1 },
      { total: 4, busy: 0, reserved: 1 },
    ])
  })

  it('leaves a reserve larger than the open slots partly unplaced', () => {
    expect(slotsWithReserve([{ total: 2, busy: 2 }], 2)).toEqual([{ total: 2, busy: 2, reserved: 0 }])
  })

  it('reserves nothing at 0', () => {
    expect(slotsWithReserve([{ total: 3, busy: 1 }], 0)).toEqual([{ total: 3, busy: 1, reserved: 0 }])
  })
})

const NOW = new Date('2026-11-10T15:00:00.000Z')
const at = (daysAgo: number, hour = 9): string => new Date(Date.UTC(2026, 10, 10 - daysAgo, hour)).toISOString()

// The chip judges the last complete UTC day against the 14 days before it, so a morning's partial day never reads orange.
describe('dailySeries', () => {
  it('counts events per UTC day from the earliest event through yesterday, oldest first, and leaves today out', () => {
    expect(dailySeries([at(3), at(3, 11), at(1), at(0)], NOW)).toEqual([2, 0, 1])
  })

  it('is empty without events or when every event is today', () => {
    expect(dailySeries([], NOW)).toEqual([])
    expect(dailySeries([at(0)], NOW)).toEqual([])
  })

  it('keeps at most the last 15 complete days', () => {
    expect(dailySeries([at(40), at(1)], NOW)).toHaveLength(15)
  })
})

// docketship#5327: the chip judges today so far (UTC) against the 14 days before it, each cut at the same time of day, so a story closed this morning shows at once.
describe('paceFromEvents', () => {
  it('reads learning with 6 days of history and names today as the day judged', () => {
    const events = [at(6), at(5), at(4), at(3), at(2), at(1), at(0)]
    expect(paceFromEvents(events, NOW)).toMatchObject({ state: 'learning', deltaPct: null, today: 1, normal: 1, day: '2026-11-10' })
  })

  it('counts an event earlier today and reads zero when the day has none yet', () => {
    expect(paceFromEvents([at(0, 14)], NOW)).toMatchObject({ today: 1, day: '2026-11-10' })
    expect(paceFromEvents([at(1)], NOW)).toMatchObject({ today: 0 })
  })

  it('reads off when today is 20% over a normal of 10', () => {
    const events = Array.from({ length: 15 }, (_, i) => (i === 0 ? Array.from({ length: 12 }, () => at(0)) : Array.from({ length: 10 }, () => at(i)))).flat()
    expect(paceFromEvents(events, NOW)).toMatchObject({ state: 'off', deltaPct: 20, today: 12, normal: 10 })
  })

  it('cuts each earlier day at the time of day now is, so a morning is not judged against full days', () => {
    // 10 events at 09:00 and 10 at 20:00 on each of the 14 earlier days, and 10 events at 09:00 today. A full-day normal of 20 would read -50%.
    const events = [...Array.from({ length: 10 }, () => at(0)), ...Array.from({ length: 14 }, (_, i) => [...Array.from({ length: 10 }, () => at(i + 1)), ...Array.from({ length: 10 }, () => at(i + 1, 20))]).flat()]
    expect(paceFromEvents(events, NOW)).toMatchObject({ state: 'ok', deltaPct: 0, today: 10, normal: 10 })
  })

  it('counts an earlier day\'s event at exactly the current time of day', () => {
    expect(paceFromEvents([at(1, 15)], NOW)).toMatchObject({ normal: 1 })
  })
})
