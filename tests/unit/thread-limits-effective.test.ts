import { describe, expect, it } from 'vitest'
import { autostartBudget, autostartThreadCap, DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR, DEFAULT_RESERVE_SLOTS, effectiveLimits, localThreadCap, parkAfterMinutesOf } from '../../src/limits/effective.js'
import { DEFAULT_MAX_THREADS } from '../../src/launch/start-queue.js'

// #840 behaviors 1, 4, 5: the numbers a bridge enforces.
describe('effectiveLimits (#840)', () => {
  it('machineMaxThreads reads the store, then config.maxThreads, then the default', () => {
    expect(effectiveLimits({ stored: { machine: { maxThreads: 3 } }, configMaxThreads: 8 }).machineMaxThreads).toBe(3)
    expect(effectiveLimits({ stored: {}, configMaxThreads: 8 }).machineMaxThreads).toBe(8)
    expect(effectiveLimits({}).machineMaxThreads).toBe(DEFAULT_MAX_THREADS)
  })

  it('an unset total is null (no limit), and an unset machine rate is the finite default (#1073)', () => {
    expect(DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR).toBe(20)
    expect(effectiveLimits({})).toEqual({ machineMaxThreads: DEFAULT_MAX_THREADS, totalMaxThreads: null, machineAutostartsPerHour: 20, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 })
    expect(effectiveLimits({ stored: { machine: { autostartsPerHour: 0 } } }).machineAutostartsPerHour).toBe(0)
    expect(effectiveLimits({ defaultAutostartsPerHour: null }).machineAutostartsPerHour).toBeNull()
  })

  it('each total is the stored total, else null', () => {
    expect(effectiveLimits({ stored: { total: { maxThreads: 10, autostartsPerHour: 2 } } })).toMatchObject({ totalMaxThreads: 10, totalAutostartsPerHour: 2 })
    expect(effectiveLimits({ stored: { total: { maxThreads: 4 } } })).toMatchObject({ totalMaxThreads: 4, totalAutostartsPerHour: null })
    expect(effectiveLimits({})).toMatchObject({ totalMaxThreads: null, totalAutostartsPerHour: null })
  })
})

describe('localThreadCap (#840)', () => {
  const eff = (machine: number, total: number | null) => ({ machineMaxThreads: machine, totalMaxThreads: total, machineAutostartsPerHour: null, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 0 })
  it('is the machine cap when there is no total', () => expect(localThreadCap(eff(4, null), 3)).toBe(4))
  it('is the total less the peer running when that is lower', () => expect(localThreadCap(eff(8, 6), 4)).toBe(2))
  it('never goes below 0', () => expect(localThreadCap(eff(8, 6), 9)).toBe(0))
})

describe('autostartBudget (#840)', () => {
  const eff = (machine: number | null, total: number | null) => ({ machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: machine, totalAutostartsPerHour: total, autostartPausedAt: null, reserveSlots: 0 })
  it('is null when neither rate is set', () => expect(autostartBudget(eff(null, null), 5, 5)).toBeNull())
  it('is the machine rate less this hour\'s autostarts', () => expect(autostartBudget(eff(3, null), 1, 9)).toBe(2))
  it('is the total rate less own plus peer autostarts', () => expect(autostartBudget(eff(null, 5), 1, 3)).toBe(1))
  it('is the smaller of the two and never negative', () => {
    expect(autostartBudget(eff(3, 4), 1, 2)).toBe(1)
    expect(autostartBudget(eff(2, null), 5, 0)).toBe(0)
  })
  it('is 0 when this bridge could not count its autostarts and a rate is set', () => {
    expect(autostartBudget(eff(3, null), null, 0)).toBe(0)
    expect(autostartBudget(eff(null, 5), null, 0)).toBe(0)
  })
  it('stays null when no rate is set, whatever the count', () => expect(autostartBudget(eff(null, null), null, null)).toBeNull())
  it('is 0 when the peer could not count and a total rate is set, but not for a machine rate alone', () => {
    expect(autostartBudget(eff(null, 5), 1, null)).toBe(0)
    expect(autostartBudget(eff(3, null), 1, null)).toBe(2)
  })
  it('a pause leaves 0 even with no rate set (FRAME-12, #1726)', () => expect(autostartBudget({ ...eff(null, null), autostartPausedAt: '2026-10-24T12:00:00.000Z' }, 0, 0)).toBe(0))
  it('a rate of 0 pauses autostart', () => expect(autostartBudget(eff(0, null), 0, 0)).toBe(0))
})

// docketship#2951, reqts/picker-home-redesign.md piece 2 item 2: the reserve is slots for James's own threads, which automation never fills.
describe('autostartThreadCap (#2951)', () => {
  it('is 6 with maxThreads 8 and reserveSlots unset: the reserve defaults to 2', () => {
    expect(DEFAULT_RESERVE_SLOTS).toBe(2)
    const limits = effectiveLimits({ stored: { machine: { maxThreads: 8 } } })
    expect(limits.reserveSlots).toBe(2)
    expect(autostartThreadCap(limits, 0)).toBe(6)
  })

  it('subtracts the stored total.reserveSlots, and 0 keeps every slot', () => {
    expect(autostartThreadCap(effectiveLimits({ stored: { machine: { maxThreads: 8 }, total: { reserveSlots: 3 } } }), 0)).toBe(5)
    expect(autostartThreadCap(effectiveLimits({ stored: { machine: { maxThreads: 8 }, total: { reserveSlots: 0 } } }), 0)).toBe(8)
  })

  it('subtracts from the cap that counts the peer, and never goes below 0', () => {
    expect(autostartThreadCap(effectiveLimits({ stored: { machine: { maxThreads: 8 }, total: { maxThreads: 6 } } }), 1)).toBe(3)
    expect(autostartThreadCap(effectiveLimits({ stored: { machine: { maxThreads: 2 } } }), 0)).toBe(0)
  })

  it('leaves the cap a start-now press reads at the full 8', () => {
    expect(localThreadCap(effectiveLimits({ stored: { machine: { maxThreads: 8 } } }), 0)).toBe(8)
  })

  it('stays 0 while the load hold is on', () => {
    expect(autostartThreadCap({ ...effectiveLimits({ stored: { machine: { maxThreads: 8 } } }), loadHold: 'Starts wait: load 9 is above 8' }, 0)).toBe(0)
  })
})

// docketship#3446: the minutes a pending question waits before its thread is parked.
describe('parkAfterMinutesOf (#3446)', () => {
  it('reads the stored total, else 30, and keeps a stored 0 (parking off)', () => {
    expect(parkAfterMinutesOf({ total: { parkAfterMinutes: 10 } })).toBe(10)
    expect(parkAfterMinutesOf({ total: { parkAfterMinutes: 0 } })).toBe(0)
    expect(parkAfterMinutesOf({ total: {} })).toBe(30)
    expect(parkAfterMinutesOf(undefined)).toBe(30)
  })
})
