// docketship#2877: a machine admits a new thread from its live load and free memory. The pick is pure; the hub builds the candidates from what the agents reported.
import { describe, expect, it } from 'vitest'
import { ADMIT_CPU_BUSY, ADMIT_LOAD_PER_CORE, MIN_FREE_MEMORY_BYTES, PENDING_START_LOAD, admission, pickLaunchMachine, type MachineCandidate } from '../../../packages/hub/src/launch-machine.ts'

const GB = 1024 ** 3
const machine = (over: Partial<MachineCandidate> & { machine: string }): MachineCandidate => ({ load: 0, cores: 10, freeMemoryBytes: 16 * GB, pendingStarts: 0, threads: 0, maxThreads: null, maxLoad: null, ...over })

describe('admission', () => {
  it('uses 0.7 load per core and 4 GB free memory as its defaults', () => {
    expect(ADMIT_LOAD_PER_CORE).toBe(0.7)
    expect(MIN_FREE_MEMORY_BYTES).toBe(4 * GB)
  })

  it('admits a machine under the load target with enough free memory and no maxThreads', () => {
    const a = admission(machine({ machine: 'a', load: 6.9, threads: 40 }))
    expect(a).toMatchObject({ admit: true, reason: null })
    expect(a?.loadPerCore).toBeCloseTo(0.69, 10)
  })

  it('refuses a machine at or over the load target', () => {
    expect(admission(machine({ machine: 'a', load: 7 }))).toMatchObject({ admit: false, reason: 'load per core 0.70 is not under 0.70' })
    expect(admission(machine({ machine: 'a', load: 12 }))).toMatchObject({ admit: false, reason: 'load per core 1.20 is not under 0.70' })
  })

  it('refuses a machine under the free-memory floor and admits one exactly at it', () => {
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 3 * GB }))).toMatchObject({ admit: false, reason: 'free memory 3.0 GB is under 4.0 GB' })
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 4 * GB }))).toMatchObject({ admit: true })
  })

  it('does not gate a machine on memory when its agent reported none', () => {
    expect(admission(machine({ machine: 'a', freeMemoryBytes: null }))).toMatchObject({ admit: true })
  })

  it('has no decision for a machine that reported no load or no cores', () => {
    expect(admission(machine({ machine: 'a', load: null }))).toBeNull()
    expect(admission(machine({ machine: 'a', cores: null }))).toBeNull()
  })

  it('counts each pending start as PENDING_START_LOAD of load', () => {
    expect(PENDING_START_LOAD).toBe(2)
    expect(admission(machine({ machine: 'a', load: 0, pendingStarts: 3 }))).toMatchObject({ admit: true, loadPerCore: 0.6 })
    expect(admission(machine({ machine: 'a', load: 0, pendingStarts: 4 }))).toMatchObject({ admit: false, loadPerCore: 0.8 })
  })

  it('still caps a machine at an explicit maxThreads', () => {
    expect(admission(machine({ machine: 'a', threads: 3, maxThreads: 3 }))).toMatchObject({ admit: false, reason: 'threads 3 are at maxThreads 3' })
    expect(admission(machine({ machine: 'a', threads: 2, maxThreads: 3 }))).toMatchObject({ admit: true })
  })

  it('still refuses a machine above an explicit maxLoad', () => {
    expect(admission(machine({ machine: 'a', load: 5, maxLoad: 4 }))).toMatchObject({ admit: false, reason: 'load 5.0 is above maxLoad 4.0' })
  })
})

// docketship#2890: a machine's stored admit load per core and free-memory floor replace the defaults; null (or absent) keeps the default.
describe('admission with a machine\'s own admit numbers', () => {
  it('admits at a stored admit load per core above the default, and refuses at one below it', () => {
    expect(admission(machine({ machine: 'a', load: 8, admitLoadPerCore: 0.9 }))).toMatchObject({ admit: true })
    expect(admission(machine({ machine: 'a', load: 5, admitLoadPerCore: 0.4 }))).toMatchObject({ admit: false, reason: 'load per core 0.50 is not under 0.40' })
  })

  it('admits below the default free-memory floor when the machine stores a lower one, and refuses above it when it stores a higher one', () => {
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 3 * GB, minFreeMemoryBytes: 2 * GB }))).toMatchObject({ admit: true })
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 6 * GB, minFreeMemoryBytes: 8 * GB }))).toMatchObject({ admit: false, reason: 'free memory 6.0 GB is under 8.0 GB' })
  })

  it('keeps the defaults for a null value', () => {
    expect(admission(machine({ machine: 'a', load: 7, admitLoadPerCore: null, minFreeMemoryBytes: null }))).toMatchObject({ admit: false, reason: 'load per core 0.70 is not under 0.70' })
  })

  it('picks a machine the default would refuse once its stored admit load admits it', () => {
    const pick = pickLaunchMachine([machine({ machine: 'a', load: 9 }), machine({ machine: 'b', load: 9, admitLoadPerCore: 1 })], 'a')
    expect(pick?.machine).toBe('b')
  })
})

describe('pickLaunchMachine', () => {
  it('picks the admitting machine with the lowest load per core', () => {
    const pick = pickLaunchMachine([machine({ machine: 'a', load: 5 }), machine({ machine: 'b', load: 2 })], 'a')
    expect(pick).toMatchObject({ machine: 'b', loadPerCore: 0.2, freeMemoryBytes: 16 * GB })
  })

  it('skips a machine that does not admit even when its load is the lowest', () => {
    const pick = pickLaunchMachine([machine({ machine: 'a', load: 1, freeMemoryBytes: 2 * GB }), machine({ machine: 'b', load: 5 })], 'a')
    expect(pick?.machine).toBe('b')
  })

  it('returns undefined when no machine admits', () => {
    expect(pickLaunchMachine([machine({ machine: 'a', load: 9 }), machine({ machine: 'b', load: 8 })], 'a')).toBeUndefined()
  })

  it('breaks a tie toward the default machine', () => {
    expect(pickLaunchMachine([machine({ machine: 'a', load: 2 }), machine({ machine: 'b', load: 2 })], 'b')?.machine).toBe('b')
  })
})

// docketship#3005: with a CPU busy reading the machine admits on it; the macOS load average counts threads waiting on I/O and overstates the work.
describe('admission by measured CPU busy time', () => {
  it('admits at 0.75 busy by default', () => {
    expect(ADMIT_CPU_BUSY).toBe(0.75)
  })

  it('admits at cpu busy 0.18 although load per core is 0.97', () => {
    const a = admission(machine({ machine: 'beta', load: 17.46, cores: 18, cpuBusy: 0.18 }))
    expect(a).toMatchObject({ admit: true, reason: null })
    expect(a?.loadPerCore).toBeCloseTo(0.97, 2)
  })

  it('refuses at cpu busy 0.80 and names the reading it used', () => {
    expect(admission(machine({ machine: 'alpha', load: 1, cores: 12, cpuBusy: 0.8 }))).toMatchObject({ admit: false, reason: 'cpu busy 0.80 is not under 0.75' })
  })

  it('adds each pending start as PENDING_START_LOAD cores of busy time', () => {
    // 10 cores: one pending start adds 2/10 = 0.2 busy.
    expect(admission(machine({ machine: 'a', cpuBusy: 0.5, pendingStarts: 1 }))).toMatchObject({ admit: true })
    expect(admission(machine({ machine: 'a', cpuBusy: 0.5, pendingStarts: 2 }))).toMatchObject({ admit: false, reason: 'cpu busy 0.90 is not under 0.75' })
  })

  it('uses the machine\'s stored admitCpuBusy over the default', () => {
    expect(admission(machine({ machine: 'a', cpuBusy: 0.8, admitCpuBusy: 0.9 }))).toMatchObject({ admit: true })
    expect(admission(machine({ machine: 'a', cpuBusy: 0.5, admitCpuBusy: 0.4 }))).toMatchObject({ admit: false, reason: 'cpu busy 0.50 is not under 0.40' })
  })

  it('falls back to load per core when the sample has no cpuBusy', () => {
    expect(admission(machine({ machine: 'a', load: 12, cpuBusy: null }))).toMatchObject({ admit: false, reason: 'load per core 1.20 is not under 0.70' })
    expect(admission(machine({ machine: 'a', load: 12 }))).toMatchObject({ admit: false, reason: 'load per core 1.20 is not under 0.70' })
  })

  it('still refuses above maxLoad and under the memory floor when cpu busy is low', () => {
    expect(admission(machine({ machine: 'a', load: 30, maxLoad: 20, cpuBusy: 0.1 }))).toMatchObject({ admit: false, reason: 'load 30.0 is above maxLoad 20.0' })
    expect(admission(machine({ machine: 'a', cpuBusy: 0.1, freeMemoryBytes: 1 * GB }))).toMatchObject({ admit: false, reason: 'free memory 1.0 GB is under 4.0 GB' })
  })
})

// docketship#3020: macOS memory pressure (`normal`, `warn`, `critical`) replaces the free-byte floor, which leaves out inactive and purgeable memory.
describe('admission by macOS memory pressure', () => {
  it('admits at normal pressure even when free bytes sit under the floor', () => {
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 1 * GB, memoryPressure: 'normal' }))).toMatchObject({ admit: true, reason: null })
  })

  it.each(['warn', 'critical'] as const)('refuses at %s pressure with 16 GB free', (memoryPressure) => {
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 16 * GB, memoryPressure }))).toMatchObject({ admit: false, reason: 'memory pressure is warn'.replace('warn', memoryPressure) })
  })

  it('keeps the free-byte floor when the sample has no memoryPressure', () => {
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 3 * GB }))).toMatchObject({ admit: false, reason: 'free memory 3.0 GB is under 4.0 GB' })
    expect(admission(machine({ machine: 'a', freeMemoryBytes: 3 * GB, memoryPressure: null }))).toMatchObject({ admit: false, reason: 'free memory 3.0 GB is under 4.0 GB' })
  })

  it('reports the CPU reason first when both CPU and memory refuse', () => {
    expect(admission(machine({ machine: 'a', cpuBusy: 0.9, memoryPressure: 'warn' }))).toMatchObject({ admit: false, reason: 'cpu busy 0.90 is not under 0.75' })
  })

  it('skips a machine under warn pressure when another admits', () => {
    const pick = pickLaunchMachine([machine({ machine: 'a', load: 1, memoryPressure: 'warn' }), machine({ machine: 'b', load: 5 })], 'a')
    expect(pick?.machine).toBe('b')
  })

  it('keeps the maxLoad ceiling at normal pressure', () => {
    expect(admission(machine({ machine: 'a', load: 5, maxLoad: 4, memoryPressure: 'normal' }))).toMatchObject({ admit: false, reason: 'load 5.0 is above maxLoad 4.0' })
  })
})
