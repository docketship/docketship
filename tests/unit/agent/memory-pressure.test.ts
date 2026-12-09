// docketship#3020: the agent reads macOS memory pressure from `sysctl -n kern.memorystatus_vm_pressure_level` (1 normal, 2 warn, 4 critical) through an injected runner.
import { describe, expect, it } from 'vitest'
import { readMemoryPressure } from '../../../packages/agent/src/memory-pressure.ts'

describe('readMemoryPressure', () => {
  it.each([
    ['1\n', 'normal'],
    ['2\n', 'warn'],
    ['4\n', 'critical'],
  ])('reads sysctl output %j as %s', async (stdout, level) => {
    expect(await readMemoryPressure(async () => stdout)).toBe(level)
  })

  it('asks for the one sysctl key', async () => {
    const seen: Array<readonly string[]> = []
    await readMemoryPressure(async (args) => {
      seen.push(args)
      return '1\n'
    })
    expect(seen).toEqual([['-n', 'kern.memorystatus_vm_pressure_level']])
  })

  it('reads nothing on a host without that sysctl (the runner fails)', async () => {
    expect(await readMemoryPressure(async () => { throw new Error('sysctl: unknown oid') })).toBeUndefined()
  })

  it.each(['', '3\n', 'normal\n', '0\n'])('reads nothing from the unrecognised output %j', async (stdout) => {
    expect(await readMemoryPressure(async () => stdout)).toBeUndefined()
  })
})
