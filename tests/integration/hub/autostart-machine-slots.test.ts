// docketship#3170: the hub's automated starts and its start-queue drain bound by every connected machine's open slots, not by the hub machine's own `maxThreads`.
// The rig is tests/helpers/hub-rig.ts: beta is the hub machine, venus the other agent. No test spawns `gh` or reaches T3.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.js'
import { START_QUEUE_SET, putQueuedPress, queueKeysOf } from '../../../src/launch/shared-start-queue.js'
import { REPO, issue, keyOf, rig, stopRigs, threadOf, type Rig, type RigOptions } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const settle = () => new Promise((resolve) => setTimeout(resolve, 80))
const sample = (cpuCount: number, loadOne: number) => ({ kind: 'samples', resources: { sampledAt: Date.parse('2026-11-06T12:00:00.000Z'), cpuUtilization: 0.1, cpuCount, availableMemoryBytes: 16 * 1024 ** 3, totalMemoryBytes: 32 * 1024 ** 3, loadOne, loadFive: loadOne, loadFifteen: loadOne } })
const BOTH = { beta: [REPO], venus: [REPO] }
const policy = (max: number) => ({ [REPO.toLowerCase()]: { ...DEFAULT_REPO_POLICY, autostart: { max, labels: ['approved'] } } })
const launched = (r: Rig): { beta: number; venus: number } => ({ beta: r.machines.beta!.launches.length, venus: r.machines.venus!.launches.length })
const queued = async (r: Rig): Promise<string[]> => queueKeysOf(await r.raw.getAllRecords(START_QUEUE_SET))
const passOf = (r: Rig) => (r.hub as unknown as { launchRunner: { pass(): Promise<{ launched: string[]; drained: string[] }> } }).launchRunner.pass

/** Beta (6 slots, hub machine) and venus (8 slots) under a total of 16 and the default reserve of 2; `betaRunning` and `venusRunning` threads run on each; stories 20 up are ready and approved. */
async function slots(input: { betaRunning: number; venusRunning: number; stories: number; max?: number; limits?: Record<string, unknown>; venusReports?: boolean; queue?: number[] }, over: RigOptions = {}): Promise<Rig> {
  const store = createMemoryStateStore()
  const prefs: Record<string, unknown> = { 'settings:thread-limits': { total: { maxThreads: 16 } }, 'settings:thread-limits:beta': { maxThreads: 6 }, 'settings:thread-limits:venus': { maxThreads: 8 }, ...input.limits }
  await store.putRecords('prefs', Object.fromEntries(Object.entries(prefs).map(([key, value]) => [key, { value: JSON.stringify(value) }])))
  const stories = Array.from({ length: input.stories }, (_, i) => 20 + i)
  const runningStories = [...Array.from({ length: input.betaRunning }, (_, i) => 100 + i), ...Array.from({ length: input.venusRunning }, (_, i) => 200 + i)]
  const r = await rig({
    store, registry: BOTH, policy: policy(input.max ?? 50), issues: [...stories, ...runningStories].map((n) => issue(n)), ...over,
    betaThreads: Array.from({ length: input.betaRunning }, (_, i) => threadOf(100 + i, 'p-beta')),
    venusThreads: Array.from({ length: input.venusRunning }, (_, i) => threadOf(200 + i, 'p-venus')),
    hubOver: { automationOwner: { holds: async () => true }, automationTickMs: 3_600_000, hubStore: openHubStore({ path: ':memory:' }) },
  })
  r.machines.beta!.send(sample(12, 1))
  if (input.venusReports !== false) r.machines.venus!.send(sample(18, 1))
  for (const story of input.queue ?? []) await putQueuedPress(store, keyOf(story), { op: 'start' }, 'bridge', Date.parse('2026-11-06T11:00:00.000Z'))
  await settle()
  return r
}

describe('automated starts use every connected machine\'s slots (docketship#3170)', () => {
  it('picks 7 of 8 ready stories with maxThreads 6 and 8, total 16, reserve 2, 4 threads on beta and 1 on venus, and sends none to a full machine', async () => {
    const r = await slots({ betaRunning: 4, venusRunning: 1, stories: 8 })
    const out = await passOf(r)()
    // min(16, 6 + 8) - 2 - 5 running = 7
    expect(out.launched).toHaveLength(7)
    const { beta, venus } = launched(r)
    expect(beta + venus).toBe(7)
    // beta had 2 open slots and venus 7: neither goes over its own maxThreads.
    expect(4 + beta).toBeLessThanOrEqual(6)
    expect(1 + venus).toBeLessThanOrEqual(8)
  })

  it('still bounds the picks by the repo\'s autostart.max', async () => {
    const r = await slots({ betaRunning: 4, venusRunning: 1, stories: 8, max: 7 })
    // 5 running in the repo, max 7: 2 more.
    expect((await passOf(r)()).launched).toHaveLength(2)
  })

  it('adds no slots for a machine whose agent is not connected', async () => {
    const r = await slots({ betaRunning: 4, venusRunning: 0, stories: 8 })
    r.machines.venus!.disconnect()
    await settle()
    // Only beta remains: min(6, 16) - 2 reserve - 4 running = 0.
    expect((await passOf(r)()).launched).toEqual([])
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
  })

  it('drains a queued press while a connected machine has room under its own maxThreads, in place of the hub machine\'s cap', async () => {
    const r = await slots({ betaRunning: 6, venusRunning: 1, stories: 1, queue: [20] })
    expect((await passOf(r)()).drained).toEqual([keyOf(20)])
    expect(launched(r)).toEqual({ beta: 0, venus: 1 })
    expect(await queued(r)).toEqual([])
  })

  it('holds a queued press while every machine is at its own maxThreads', async () => {
    const r = await slots({ betaRunning: 6, venusRunning: 8, stories: 1, queue: [20] })
    expect((await passOf(r)()).drained).toEqual([])
    expect(launched(r)).toEqual({ beta: 0, venus: 0 })
    expect(await queued(r)).toEqual([keyOf(20)])
  })

  it('holds a queued press at the total across machines', async () => {
    const r = await slots({ betaRunning: 6, venusRunning: 2, stories: 1, queue: [20], limits: { 'settings:thread-limits': { total: { maxThreads: 8 } } } })
    expect((await passOf(r)()).drained).toEqual([])
    expect(await queued(r)).toEqual([keyOf(20)])
  })
})
