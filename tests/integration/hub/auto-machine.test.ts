import { openHubStore } from '../../../src/adapters/hub-store.ts'
// The `auto` launch machine: a Start with `environmentId` `auto` (or none) runs on the connected machine with the most headroom (lowest 1-minute load per core), among the machines that
// track the repo and are under their thread cap and load limit. An explicit environment id or `local` keeps its machine. The rig is tests/helpers/hub-rig.ts: beta is the
// default machine, venus the other agent. No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { START_QUEUE_SET, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import { REPO, auth, issue, rig, stopRigs, threadOf, verb, type Rig, type RigOptions } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const BOTH = { beta: [REPO], venus: [REPO] }
const sample = (cpuCount: number, loadOne: number, freeGb = 8, cpuBusy?: number, memoryPressure?: 'normal' | 'warn' | 'critical') => ({ kind: 'samples', resources: { sampledAt: Date.parse('2026-11-06T12:00:00.000Z'), cpuUtilization: 0.5, cpuCount, availableMemoryBytes: freeGb * 1024 ** 3, totalMemoryBytes: 32 * 1024 ** 3, loadOne, ...(cpuBusy === undefined ? {} : { cpuBusy }), ...(memoryPressure === undefined ? {} : { memoryPressure }) } })
const settle = () => new Promise((resolve) => setTimeout(resolve, 80))

/** A rig whose beta (default machine) has 12 cores at load `beta` and whose venus has 18 cores at load `venus`; `prefs` are the stored limits keyed by pref name. */
async function loaded(loads: { beta?: number; venus?: number }, over: RigOptions = {}, prefs: Record<string, unknown> = {}): Promise<Rig & { lines: string[] }> {
  const store = createMemoryStateStore()
  await store.putRecords('prefs', Object.fromEntries(Object.entries(prefs).map(([key, value]) => [key, { value: JSON.stringify(value) }])))
  const lines: string[] = []
  const r = await rig({ store, registry: BOTH, ...over, hubOver: { log: (line: string) => lines.push(line), ...over.hubOver } })
  if (loads.beta !== undefined) r.machines.beta!.send(sample(12, loads.beta))
  if (loads.venus !== undefined) r.machines.venus!.send(sample(18, loads.venus))
  await settle()
  return Object.assign(r, { lines })
}
const launched = (r: Rig): { beta: number; venus: number } => ({ beta: r.machines.beta!.launches.length, venus: r.machines.venus!.launches.length })

describe('an auto Start picks the machine with the most headroom', () => {
  it.each([{ environmentId: 'auto' }, {}])('launches on venus (2 load over 18 cores) rather than beta (20 over 12) for %j, and logs the pick', async (body) => {
    const r = await loaded({ beta: 20, venus: 2 })
    expect((await verb(r, 7, 'start', body)).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
    expect(r.lines).toContain('launch machine: story:acme/app#7 -> venus (load/core 0.11, free memory 8.0 GB, threads 0/4: admit)')
  })

  it('launches on beta, the default machine, when both machines carry the same load per core', async () => {
    const r = await loaded({ beta: 6, venus: 9 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('skips venus while it runs as many threads as its stored maxThreads', async () => {
    const busy = threadOf(12, 'p-venus')
    const r = await loaded({ beta: 3, venus: 2 }, { venusThreads: [busy] }, { 'settings:thread-limits:venus': { maxThreads: 1 } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('counts the threads of a machine against the hub machine defaults when it has no saved limits (maxThreads 1 from config)', async () => {
    const r = await loaded({ beta: 3, venus: 2 }, { maxThreads: 1, venusThreads: [threadOf(12, 'p-venus')], betaThreads: [] })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('skips venus while its load is above its stored maxLoad', async () => {
    const r = await loaded({ beta: 3, venus: 30 }, {}, { 'settings:thread-limits:venus': { maxLoad: 25 } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('skips venus while its load is above twice its cores when it has no stored maxLoad', async () => {
    const r = await loaded({ beta: 3, venus: 40 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('skips venus when its registry does not track the repo', async () => {
    const r = await loaded({ beta: 3, venus: 2 }, { registry: { beta: [REPO], venus: ['acme/other'] } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('launches on the default machine when no agent reported a load', async () => {
    const r = await loaded({})
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('launches nothing while every machine is over its load limit: the thread cap queues the press as before', async () => {
    const r = await loaded({ beta: 40, venus: 40 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
  })

  // beta at 6 over 12 cores (0.5 per core) admits a thread; before docketship#3865 beta sat at 20 (1.67 per core, refused) and took the second Start only as the default machine's fallback.
  it('spreads two Starts over the machines: the second sees the first as a running thread on venus', async () => {
    const r = await loaded({ beta: 6, venus: 2 }, { maxThreads: 2, betaThreads: [], venusThreads: [] }, { 'settings:thread-limits:venus': { maxThreads: 1 } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect((await verb(r, 8, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 1 })
  })
})

describe('an explicit environment keeps its machine', () => {
  it('launches on beta for `local` although venus has more headroom', async () => {
    const r = await loaded({ beta: 20, venus: 2 })
    expect((await verb(r, 7, 'start', { environmentId: 'local' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('launches on beta for its T3 environment id although venus has more headroom', async () => {
    const r = await loaded({ beta: 20, venus: 2 })
    expect((await verb(r, 7, 'start', { environmentId: 'env-beta' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })
})

const supplyHold = async (r: Rig): Promise<string | undefined> => ((await (await fetch(`${r.hub.url}/api/frame/supply`, { headers: auth })).json()) as { loadHold?: string }).loadHold
const queued = async (r: Rig): Promise<string[]> => queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))

// The hold and the thread cap read the machine a launch would pick: a Start waits only when no machine has room.
describe('the start hold applies to the machine the launch would pick', () => {
  it('launches on venus, and queues nothing, while beta (the default machine) is over its maxLoad and venus is idle', async () => {
    const r = await loaded({ beta: 40, venus: 2 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
    expect(await queued(r)).toEqual([])
  })

  it('queues the Start and names both machines in the load hold while both are over their maxLoad', async () => {
    const r = await loaded({ beta: 40, venus: 50 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
    expect(await supplyHold(r)).toBe('Starts wait: load 40 is above 24 on beta; load 50 is above 36 on venus')
  })

  it('keeps the single-machine load hold text while only beta reports a load', async () => {
    const r = await loaded({ beta: 40 })
    expect(await supplyHold(r)).toBe('Starts wait: load 40 is above 24')
  })

  it('drops the load hold from the frame while venus has room', async () => {
    const r = await loaded({ beta: 40, venus: 2 })
    expect(await supplyHold(r)).toBeUndefined()
  })

  it('queues the Start while the threads across machines reach the stored total.maxThreads, though venus has room', async () => {
    const r = await loaded({ beta: 20, venus: 2 }, {}, { 'settings:thread-limits': { total: { maxThreads: 1 } } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
  })

  it('still holds an explicit environment on its own machine limits: a Start on beta waits while beta is over its maxLoad', async () => {
    const r = await loaded({ beta: 40, venus: 2 })
    expect((await verb(r, 7, 'start', { environmentId: 'env-beta' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
  })

  it('lets autostart launch on venus while beta is over its maxLoad', async () => {
    const policy = { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: ['approved'] } } }
    const r = await loaded({ beta: 40, venus: 2 }, { policy, hubOver: { automationOwner: { holds: async () => true }, automationTickMs: 3_600_000, hubStore: openHubStore({ path: ':memory:' }) } })
    const pass = (r.hub as unknown as { launchRunner: { pass(): Promise<{ launched: string[] }> } }).launchRunner.pass
    expect((await pass()).launched.length).toBeGreaterThan(0)
    expect(launched(r).beta).toBe(0)
    expect(launched(r).venus).toBeGreaterThan(0)
  })
})

// docketship#2877: a machine admits a new thread from its live load per core and free memory. `maxThreads` caps it only when set. beta has 12 cores, venus 18.
describe('a machine admits a new thread from its live load and free memory', () => {
  const NO_CAP = { configOver: { maxThreads: undefined } }
  const resample = async (r: Rig, machine: 'beta' | 'venus', load: number, freeGb: number): Promise<void> => {
    r.machines[machine]!.send(sample(machine === 'beta' ? 12 : 18, load, freeGb))
    await settle()
  }

  it('admits a launch on a machine under 0.7 load per core with more than 4 GB free and no maxThreads, however many threads it runs', async () => {
    const busy = Array.from({ length: 12 }, (_, i) => threadOf(100 + i, 'p-venus'))
    const r = await loaded({ beta: 20, venus: 8 }, { ...NO_CAP, venusThreads: busy })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
  })

  it('logs the pick with its load per core, free memory and the admit decision', async () => {
    const r = await loaded({ beta: 20, venus: 9 }, NO_CAP)
    await verb(r, 7, 'start', { environmentId: 'auto' })
    expect(r.lines).toContain('launch machine: story:acme/app#7 -> venus (load/core 0.50, free memory 8.0 GB, threads 0, no maxThreads: admit)')
  })

  it('refuses a machine over 0.7 load per core: the launch goes to the machine that admits', async () => {
    const r = await loaded({ beta: 3, venus: 14 }, NO_CAP)
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('refuses a machine under 4 GB free memory although its load per core is the lowest', async () => {
    const r = await loaded({ beta: 6, venus: 1 }, NO_CAP)
    await resample(r, 'venus', 1, 3)
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  // docketship#2890: the machine's stored admit numbers replace the defaults in the hub's pick.
  it('admits venus at 1.11 load per core when its stored admitLoadPerCore is 1.5, although the default 0.7 refuses it', async () => {
    const r = await loaded({ beta: 20, venus: 20 }, NO_CAP, { 'settings:thread-limits:venus': { admitLoadPerCore: 1.5 } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
  })

  it('refuses venus at 8 GB free when its stored minFreeMemoryGb is 12, and admits it at 3 GB free when the stored floor is 2', async () => {
    const high = await loaded({ beta: 6, venus: 1 }, NO_CAP, { 'settings:thread-limits:venus': { minFreeMemoryGb: 12 } })
    expect((await verb(high, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(high)).toEqual({ beta: 1, venus: 0 })
    const low = await loaded({ beta: 6, venus: 1 }, NO_CAP, { 'settings:thread-limits:venus': { minFreeMemoryGb: 2 } })
    await resample(low, 'venus', 1, 3)
    expect((await verb(low, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(low)).toEqual({ beta: 0, venus: 1 })
  })

  it('queues the Start, and launches nowhere, when no machine admits', async () => {
    const r = await loaded({ beta: 10, venus: 14 }, NO_CAP)
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
  })

  it('queues the Start when the only machine under the load target has under 4 GB free', async () => {
    const r = await loaded({ beta: 20, venus: 1 }, NO_CAP)
    await resample(r, 'venus', 1, 2)
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
  })

  it('counts each launch as 2 load until the machine reports: ten Starts at one idle 18-core machine launch 7 there, queue 3, and send none to the loaded machine', async () => {
    const stories = Array.from({ length: 10 }, (_, i) => 20 + i)
    const r = await loaded({ beta: 20, venus: 0 }, { ...NO_CAP, issues: stories.map((n) => issue(n)) })
    for (const story of stories) expect((await verb(r, story, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 7 })
    expect(await queued(r)).toHaveLength(3)
  })

  it('still caps a machine at its stored maxThreads when one is set', async () => {
    const busy = [threadOf(100, 'p-venus'), threadOf(101, 'p-venus')]
    const r = await loaded({ beta: 6, venus: 1 }, { ...NO_CAP, venusThreads: busy }, { 'settings:thread-limits:venus': { maxThreads: 2 } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('still caps a machine at the config maxThreads when one is set', async () => {
    const busy = [threadOf(100, 'p-venus'), threadOf(101, 'p-venus')]
    const r = await loaded({ beta: 6, venus: 1 }, { maxThreads: 2, venusThreads: busy })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })
})

// docketship#2874: the hub machine's load hold holds only the launches routed to it. The runner's pass (autostart, retry, Fix, epic verify) picks for every machine.
describe('an automatic launch is held by the machine it would run on', () => {
  const policy = { [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY, autostart: { max: 3, labels: ['approved'] } } }
  const runnerRig = (loads: { beta: number; venus: number }, over: RigOptions = {}, prefs: Record<string, unknown> = {}) =>
    loaded(loads, { policy, ...over, hubOver: { automationOwner: { holds: async () => true }, automationTickMs: 3_600_000, hubStore: openHubStore({ path: ':memory:' }) } }, prefs)
  const passOf = (r: Rig) => (r.hub as unknown as { launchRunner: { pass(): Promise<{ launched: string[] }> } }).launchRunner.pass

  it('routes the launch to venus while beta (the hub machine) is over its maxLoad and venus runs 7 of its 8 threads at a low load', async () => {
    const busy = Array.from({ length: 7 }, (_, i) => threadOf(100 + i, 'p-venus'))
    const r = await runnerRig({ beta: 33, venus: 2 }, { venusThreads: busy }, { 'settings:thread-limits:venus': { maxThreads: 8 } })
    expect((await passOf(r)()).launched.length).toBe(1)
    // Venus is full after one launch; the other approved stories wait in the start queue instead of falling back to loaded beta.
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
    expect((await queued(r)).length).toBeGreaterThan(0)
  })

  it('launches nothing while every machine is over its maxLoad', async () => {
    const r = await runnerRig({ beta: 40, venus: 50 })
    expect((await passOf(r)()).launched).toEqual([])
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
  })

  it('routes the launch to beta while beta is under its maxLoad and venus is over it', async () => {
    const r = await runnerRig({ beta: 2, venus: 50 })
    expect((await passOf(r)()).launched.length).toBeGreaterThan(0)
    expect(launched(r).venus).toBe(0)
    expect(launched(r).beta).toBeGreaterThan(0)
  })
})

// docketship#3005: a machine whose agent reports `cpuBusy` is admitted on it, not on the macOS load average, which read 0.97 per core on an 82% idle machine.
describe('an auto Start admits by measured CPU busy time', () => {
  /** beta (12 cores) and venus (18 cores) report the load and cpuBusy given; threads stay under their caps. */
  async function busy(m: { load: number; cpuBusy?: number }, v: { load: number; cpuBusy?: number } | null, over: RigOptions = {}): Promise<Rig & { lines: string[] }> {
    const lines: string[] = []
    const r = await rig({ registry: BOTH, hubOver: { log: (line: string) => lines.push(line) }, ...over })
    r.machines.beta!.send(sample(12, m.load, 8, m.cpuBusy))
    if (v !== null) r.machines.venus!.send(sample(18, v.load, 8, v.cpuBusy))
    await settle()
    return Object.assign(r, { lines })
  }

  it('starts a thread on a machine at load per core 0.97 and cpu busy 0.60 or 0.70, and holds nothing', async () => {
    const r = await busy({ load: 11.64, cpuBusy: 0.6 }, { load: 17.46, cpuBusy: 0.7 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
    expect(await queued(r)).toEqual([])
    expect(await supplyHold(r)).toBeUndefined()
  })

  it('queues the Start and names the reading when both machines are over 0.75 busy although their load per core is low', async () => {
    const r = await busy({ load: 1, cpuBusy: 0.8 }, { load: 1, cpuBusy: 0.9 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
    expect(await supplyHold(r)).toBe('Starts wait: no machine admits a thread (beta: cpu busy 0.80 is not under 0.75; venus: cpu busy 0.90 is not under 0.75)')
  })

  // docketship#3865 (2026-11-24): the thread cap read room, then both machines reported over 0.75 busy before the launch picked a machine, and the launch fell back to the default
  // machine. A `threadCap` fixed at 4 stands in for that stale cap; the last check before the launch must still queue the press.
  it('queues the Start, and launches nowhere, when the thread cap read room but every machine now reports over 0.75 busy', async () => {
    const r = await busy({ load: 1, cpuBusy: 0.77 }, { load: 1, cpuBusy: 0.87 }, { launchOver: { threadCap: async () => 4 } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
  })

  it('keeps the default machine when a machine reported no reading, though the cap read room', async () => {
    const r = await busy({ load: 1, cpuBusy: 0.8 }, null, { launchOver: { threadCap: async () => 4 } })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
  })

  it('uses a machine\'s stored admitCpuBusy', async () => {
    const lines: string[] = []
    const r = await loaded({}, { hubOver: { log: (line: string) => lines.push(line) } }, { 'settings:thread-limits:beta': { admitCpuBusy: 0.5 }, 'settings:thread-limits:venus': { admitCpuBusy: 0.5 } })
    r.machines.beta!.send(sample(12, 1, 8, 0.6))
    r.machines.venus!.send(sample(18, 1, 8, 0.4))
    await settle()
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
  })
})

// docketship#3020: a machine reporting warn or critical memory pressure does not admit, and the frame's hold names it.
describe('macOS memory pressure gates admission', () => {
  const NO_CAP = { configOver: { maxThreads: undefined } }
  const pressured = async (machines: Array<'beta' | 'venus'>, level: 'warn' | 'critical'): Promise<Rig & { lines: string[] }> => {
    const r = await loaded({ beta: 2, venus: 2 }, NO_CAP)
    for (const m of machines) r.machines[m]!.send(sample(m === 'beta' ? 12 : 18, 2, 8, 0.1, level))
    await settle()
    return r
  }

  it('launches on venus while beta reports warn pressure, though beta has more free bytes', async () => {
    const r = await pressured(['beta'], 'warn')
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
  })

  it('admits a machine under 4 GB free at normal pressure', async () => {
    const r = await loaded({ beta: 20, venus: 1 }, NO_CAP)
    r.machines.venus!.send(sample(18, 1, 2, 0.1, 'normal'))
    await settle()
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
  })

  it('queues the Start and names memory pressure in the frame hold when every machine reports critical pressure', async () => {
    const r = await pressured(['beta', 'venus'], 'critical')
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual(['story:acme/app#7'])
    expect(await supplyHold(r)).toBe('Starts wait: no machine admits a thread (beta: memory pressure is critical; venus: memory pressure is critical)')
  })
})

// A Fix press on a PR row whose earlier thread ended starts a new thread, so it takes a slot: it waits while no machine admits a thread, as a Start does.
describe('a Start new on a PR row whose Fix thread ended is held like a Start', () => {
  const prKey = `pr:${REPO}#91`
  const b64 = (text: string): string => Buffer.from(text).toString('base64url')
  const failedRun = { status: 'failed' as const, ordinal: 1, requestedAt: '2026-11-06T11:58:30.000Z', runId: 'run-fix' }
  const endedFix = threadOf(8, 'p-beta', { threadId: `dk.${b64(prKey)}.0001`, title: 'Fix the row', branch: 'feature/widgets', runs: [failedRun] })
  const redPr = {
    number: 91, title: 'feat: pr 91', state: 'open', draft: false, headSha: '91'.padStart(40, 'a'), headRef: 'feature/widgets', baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: 'failure',
    ext: { url: `https://github.com/${REPO}/pull/91`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false },
  }
  const gh = {
    async run(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
      const line = args.join(' ')
      if (/^api repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(line)) return { stdout: JSON.stringify({ head: { sha: 'prheadsha' } }), stderr: '' }
      if (line.includes('/check-runs')) return { stdout: JSON.stringify({ check_runs: [] }), stderr: '' }
      if (line.startsWith('pr list')) return { stdout: '[]', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  }

  it('queues the press and launches nothing while both machines are over 0.75 cpu busy', async () => {
    const r = await rig({ registry: BOTH, prs: [redPr] as unknown as RigOptions['prs'], gh, betaThreads: [endedFix] })
    r.machines.beta!.send(sample(12, 1, 8, 0.8))
    r.machines.venus!.send(sample(18, 1, 8, 1))
    await settle()
    const res = await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(prKey)}:start-new`, { method: 'POST', headers: auth, body: JSON.stringify({ environmentId: 'auto' }) })
    expect([res.status, res.status === 200 ? '' : await res.text()]).toEqual([200, ''])
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual([prKey])
  })
})

// A stall on 2026-11-25 (agent replies timing out, 09:11 to 10:57) logged only `no machine reported a reading` for every launch, with no way to tell which machine had no reading or since when.
describe('the default-machine fallback names each machine\'s reading', () => {
  it('names every machine as having no reading when no agent sent a sample', async () => {
    const r = await loaded({})
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(r.lines.filter((line) => line.startsWith('launch machine'))).toEqual(['launch machine: story:acme/app#7: no machine admits a thread (beta: no reading; venus: no reading); the default machine stands'])
  })

  it('names the reason beta does not admit and that venus has no reading', async () => {
    const r = await loaded({ beta: 20 })
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(launched(r)).toEqual({ beta: 1, venus: 0 })
    expect(r.lines.filter((line) => line.startsWith('launch machine'))).toEqual(['launch machine: story:acme/app#7: no machine admits a thread (beta: load per core 1.67 is not under 0.70; venus: no reading); the default machine stands'])
  })

  it('names how old a machine\'s last sample is once it is too old to count', async () => {
    let at = Date.parse('2026-11-06T12:00:00.000Z')
    const r = await loaded({ beta: 20, venus: 2 }, { hubOver: { now: () => at } })
    at += 300_000
    expect((await verb(r, 7, 'start', { environmentId: 'auto' })).status).toBe(200)
    expect(r.lines.filter((line) => line.startsWith('launch machine'))).toEqual(['launch machine: story:acme/app#7: no machine admits a thread (beta: no reading, last sample 300 s ago; venus: no reading, last sample 300 s ago); the default machine stands'])
  })
})
