// docketship#3321: the agent's `probe` machine op answers the reading its dep takes now, so the hub's `POST /api/machines/{id}:probe` carries it.
import { describe, expect, it } from 'vitest'
import { createMachineOps } from '../../packages/agent/src/machine-ops.js'
import type { MachineOpsDeps } from '../../packages/agent/src/machine-ops.js'

const ops = (probe: MachineOpsDeps['probe']) => createMachineOps({ probe } as unknown as MachineOpsDeps)

describe('machine op probe', () => {
  it('answers the dep\'s reading as the op body', async () => {
    expect(await ops(async () => ({ t3: 'ok', load: 1.25, freeMemMb: 4096 })).run('probe', undefined)).toEqual({ t3: 'ok', load: 1.25, freeMemMb: 4096 })
  })

  it('fails with an internal command error when the reading throws', async () => {
    await expect(ops(async () => { throw new Error('boom') }).run('probe', undefined)).rejects.toMatchObject({ code: 'internal', message: 'boom' })
  })
})
