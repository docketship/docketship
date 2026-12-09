import { describe, expect, it } from 'vitest'
import { defaultMaxLoad, loadHoldReason, loadHoldOf } from '../../src/limits/load-gate.js'
import { autostartBudget, effectiveLimits, localThreadCap } from '../../src/limits/effective.js'
import { limitsFromPrefs, machineLimitsKey, ThreadLimitsSchema } from '../../src/limits/store.js'

// docketship#2500: starts wait while the machine's 1-minute load average is above its load limit.
describe('loadHoldOf (#2500)', () => {
  it('the load limit defaults to twice the machine\'s core count', () => {
    expect(defaultMaxLoad(12)).toBe(24)
    expect(loadHoldOf({ one: 188, cores: 12 }, undefined)).toEqual({ maxLoad: 24, hold: 'Starts wait: load 188 is above 24' })
  })

  it('holds only while the load is strictly above the limit, and releases once it drops to the limit or below', () => {
    expect(loadHoldOf({ one: 24.1, cores: 12 }, undefined)?.hold).toBe('Starts wait: load 24.1 is above 24')
    expect(loadHoldOf({ one: 24, cores: 12 }, undefined)?.hold).toBeNull()
    expect(loadHoldOf({ one: 3.5, cores: 12 }, undefined)?.hold).toBeNull()
  })

  it('a stored limit replaces the default', () => {
    expect(loadHoldOf({ one: 10, cores: 12 }, 8)).toEqual({ maxLoad: 8, hold: 'Starts wait: load 10 is above 8' })
    expect(loadHoldOf({ one: 30, cores: 12 }, 40)?.hold).toBeNull()
  })

  it('a machine with no reading is not held, and the reason rounds the load to one decimal', () => {
    expect(loadHoldOf(null, undefined)).toBeNull()
    expect(loadHoldOf(undefined, 8)).toBeNull()
    expect(loadHoldReason(9.4567, 8)).toBe('Starts wait: load 9.5 is above 8')
  })
})

describe('the load limit in the thread limits (#2500)', () => {
  it('maxLoad is a field of the machine block, a positive number that may have a fraction', () => {
    expect(ThreadLimitsSchema.parse({ machine: { maxLoad: 7.5 } })).toEqual({ machine: { maxLoad: 7.5 } })
    expect(ThreadLimitsSchema.safeParse({ machine: { maxLoad: 0 } }).success).toBe(false)
    expect(ThreadLimitsSchema.safeParse({ machine: { maxLoad: -1 } }).success).toBe(false)
  })

  it('limitsFromPrefs reads maxLoad from settings:thread-limits:<host>', () => {
    const held = { [machineLimitsKey('Beta')]: JSON.stringify({ maxLoad: 9 }) }
    expect(limitsFromPrefs(held, 'beta')).toEqual({ limits: { machine: { maxLoad: 9 } }, problems: [] })
  })

  it('effectiveLimits carries the limit and the hold reason when a reading is given', () => {
    const limits = effectiveLimits({ stored: { machine: { maxLoad: 8 } }, load: { one: 12, cores: 4 } })
    expect(limits).toMatchObject({ maxLoad: 8, loadHold: 'Starts wait: load 12 is above 8' })
  })

  it('effectiveLimits without a reading adds no load fields', () => {
    const limits = effectiveLimits({})
    expect('maxLoad' in limits).toBe(false)
    expect('loadHold' in limits).toBe(false)
  })

  it('localThreadCap is 0 while the hold is set, and the thread cap once it clears', () => {
    expect(localThreadCap(effectiveLimits({ stored: { machine: { maxThreads: 6 } }, load: { one: 99, cores: 4 } }), 0)).toBe(0)
    expect(localThreadCap(effectiveLimits({ stored: { machine: { maxThreads: 6 } }, load: { one: 2, cores: 4 } }), 0)).toBe(6)
  })

  it('autostartBudget is 0 while the hold is set, even with no hourly rate, so retry, Fix and cleanup picks wait too', () => {
    const held = effectiveLimits({ load: { one: 99, cores: 4 }, defaultAutostartsPerHour: null })
    expect(autostartBudget(held, 0, 0)).toBe(0)
    const calm = effectiveLimits({ load: { one: 1, cores: 4 }, defaultAutostartsPerHour: null })
    expect(autostartBudget(calm, 0, 0)).toBeNull()
  })
})
