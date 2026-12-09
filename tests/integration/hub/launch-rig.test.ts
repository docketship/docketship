// docketship#5552: the hub rig (tests/helpers/hub-rig.ts) is ready when its fake agents are. A machine that lists no threads has nothing for the rig to find in
// `/api/threads`; the rig waited for one anyway, 100 polls 20 ms apart per machine, about 4.7 s for every test that gave both machines an empty thread list.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rig, stopRigs } from '../../helpers/hub-rig.js'

vi.setConfig({ testTimeout: 30_000 })
afterEach(() => {
  vi.restoreAllMocks()
  return stopRigs()
})

describe('the launch rig', () => {
  it('asks the hub a handful of times, not once per poll, for machines that list no threads', async () => {
    const asked = vi.spyOn(globalThis, 'fetch')
    const r = await rig({ betaThreads: [], venusThreads: [] })
    expect(asked.mock.calls.length).toBeLessThan(20)
    expect(r.machines.beta?.id).toBe('beta')
    expect(r.machines.venus?.id).toBe('venus')
  })

  it('still waits for the hub to list a thread a machine reports', async () => {
    const r = await rig()
    const page = (await (await fetch(`${r.hub.url}/api/threads?$limit=100`, { headers: { Authorization: 'Bearer test-token' } })).json()) as { data?: Array<{ machineId: string }> }
    expect(new Set((page.data ?? []).map((thread) => thread.machineId))).toEqual(new Set(['beta', 'venus']))
  })
})
