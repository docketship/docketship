// docketship#2867: a hub that starts while its state store does not answer opens its port, serves rows from SQLite, and claims its automation leases once the store answers. A fake clock stands in for the 30 s the store is down.
// The store hangs every call (a sqlite file another process holds locked until the busy timeout ends), so any await on a store read before the listener fails this test by never returning.
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { MirrorIssue } from '../../../src/github-mirror/types.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { createStateThreadStore } from '../../../packages/hub/src/thread-store.ts'
import { startOwnerLeaseLoop } from '../../../packages/hub/src/owner-lease-loop.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createHubOwnerLeases, type AutomationClass } from '../../../packages/core/src/automation-owner.ts'
import type { LoopTimers } from '../../../packages/hub/src/jittered-loop.ts'
import { linkThread } from '../../helpers/link-threads.ts'
import { sqliteFaultStore } from '../../helpers/sqlite-fault-store.ts'
import { tmpDir } from '../../helpers/tmp.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const STORE_DOWN_MS = 30_000

const issue = (number: number): MirrorIssue => ({
  number,
  title: `Story ${number}`,
  state: 'open',
  stateReason: null,
  body: `## Done when\n- [ ] it works (${number})\n`,
  url: `https://github.com/acme/app/issues/${number}`,
  updatedAt: '2026-11-04T08:00:00Z',
  createdAt: '2026-11-01T08:00:00Z',
  labels: [{ name: 'story', color: '0e8a16' }, { name: 'approved', color: '0e8a16' }],
  comments: [],
})

interface FakeTimers extends LoopTimers {
  now(): number
  /** Moves the clock forward and runs each timer that came due, with the microtasks each one starts settled in between. */
  advance(ms: number): Promise<void>
}

function fakeTimers(): FakeTimers {
  let now = Date.parse('2026-11-10T15:48:00Z')
  let nextId = 0
  const pending = new Map<number, { at: number; run: () => void }>()
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  return {
    random: () => 0.5,
    now: () => now,
    schedule: (run, delayMs) => {
      const id = nextId++
      pending.set(id, { at: now + delayMs, run })
      return () => void pending.delete(id)
    },
    async advance(ms) {
      const end = now + ms
      for (;;) {
        await settle()
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (due === undefined) break
        pending.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].run()
      }
      now = end
      await settle()
    },
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const rowsOf = async (hub: RunningHub): Promise<Array<{ key: string }>> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  if (res.status !== 200) throw new Error(`GET /api/rows answered ${res.status}: ${(await res.text()).slice(0, 300)}`)
  return ((await res.json()) as { data: Array<{ key: string }> }).data
}

/** Steps the fake clock until `work` settles; a request that waits on the dead store settles when the clock reaches its read deadline. */
const pumped = async <T>(timers: FakeTimers, work: Promise<T>): Promise<T> => {
  let done = false
  const outcome = work.finally(() => { done = true })
  for (let step = 0; step < 60 && !done; step++) {
    await new Promise((resolve) => setImmediate(resolve))
    if (!done) await timers.advance(1_000)
  }
  return outcome
}

const waitFor = async (timers: FakeTimers, ready: () => Promise<boolean>): Promise<void> => {
  for (let step = 0; step < 60; step++) {
    if (await ready()) return
    await timers.advance(1_000)
  }
  throw new Error('the condition did not hold within 60 fake seconds')
}

/** A hub that ran once over a healthy store and stopped, so its SQLite file holds the rows, as a restarted hub's does. */
async function prefillHubStore(path: string, healthy: ReturnType<typeof createMemoryStateStore>): Promise<void> {
  const timers = fakeTimers()
  const hubStore = openHubStore({ path })
  const mirror = createHubMirrorStore(hubStore, () => undefined)
  await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: healthy, repos: () => [REPO], log: () => undefined, ledgerPollMs: 5_000, hubStore, incrementalDerive: true, timers, now: timers.now })
  await waitFor(timers, async () => (await rowsOf(hub)).length === 2)
  await hub.stop()
}

/** Starts the hub and steps the fake clock one second at a time until `startHubServer` returns; a hub that waits on the dead store never returns, and the test fails at STORE_DOWN_MS. */
async function startWhileStoreDown({ prefilled, withThreadsAndLedger = false }: { prefilled: boolean; withThreadsAndLedger?: boolean }) {
  const healthy = createMemoryStateStore()
  if (withThreadsAndLedger) {
    await createStateThreadStore(withKeyPrefix(healthy, 'hub:')).replace('m1', { bootId: 'b', lastSeq: 1, stale: false, threads: [linkThread(1), linkThread(2)] })
    await healthy.putRecords('automation', { 'cmd-9': { threadId: 'thr-x', rule: 'nudge', key: null, value: null, at: '2026-11-06T12:00:00.000Z', status: 'sent', commandId: 'cmd-9' } })
  }
  const down = sqliteFaultStore(healthy, 'up')
  const timers = fakeTimers()
  const path = join(tmpDir('hub-store-down-'), 'hub.sqlite')
  const mirrorStore = openHubStore({ path: prefilled ? ':memory:' : path })
  const mirror = createHubMirrorStore(mirrorStore, () => undefined)
  await mirror.saveIssues(REPO, [issue(7), issue(8)], [7, 8], [])
  await mirror.savePrs(REPO, [], [], [])
  await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
  if (prefilled) {
    mirrorStore.close()
    await prefillHubStore(path, healthy)
  } else mirrorStore.close()
  const hubStore = openHubStore({ path: prefilled ? path : join(tmpDir('hub-store-empty-'), 'hub.sqlite') })
  down.set('hang')
  const logs: string[] = []
  const built = new Set<AutomationClass>(['budget'])
  const owner = createHubOwnerLeases({ store: withKeyPrefix(down.store, 'hub:'), holder: 'hub-test', classes: ['budget'], runners: new Set<AutomationClass>(['budget']), canRun: (cls) => built.has(cls), now: timers.now, log: (line) => logs.push(line) })
  const starting = startHubServer({ port: 0, token: TOKEN, version: 'test', store: down.store, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 5_000, hubStore, incrementalDerive: true, timers, now: timers.now, automationOwner: owner, builtRunners: built })
  let hub: RunningHub | undefined
  let failure: unknown
  starting.then((value) => { hub = value }, (error: unknown) => { failure = error })
  const startedAt = timers.now()
  while (hub === undefined && failure === undefined && timers.now() - startedAt < STORE_DOWN_MS) await timers.advance(1_000)
  if (failure !== undefined) throw failure
  if (hub === undefined) throw new Error(`the hub did not listen in ${STORE_DOWN_MS / 1000} s while its store hung; log: ${logs.slice(-5).join(' | ')}`)
  const running = hub
  cleanups.push(async () => {
    down.set('up')
    await running.stop()
  })
  return { hub: running, down, timers, owner, logs, startedAt, hubStore }
}

describe('a hub that starts while its state store does not answer (#2867)', () => {
  it('opens its port inside the wait and serves the rows its SQLite file holds', async () => {
    const { hub, down, timers, startedAt } = await startWhileStoreDown({ prefilled: true })
    expect(hub.port).toBeGreaterThan(0)
    expect(timers.now() - startedAt).toBeLessThan(STORE_DOWN_MS)
    // The commands that hung at the start have timed out by now: a request meets a store that rejects.
    down.set('reject')
    const rows = await pumped(timers, rowsOf(hub)).catch((error: unknown) => { throw new Error(`${String(error)}\n${[...new Set(down.refused())].join('\n')}`) })
    expect(rows.map((row) => row.key)).toEqual(['story:Acme/App#7', 'story:Acme/App#8'])
  })

  it('opens its port when its SQLite file is empty too, and answers a rows read with an empty page', async () => {
    const { hub, down, timers } = await startWhileStoreDown({ prefilled: false })
    expect(hub.port).toBeGreaterThan(0)
    down.set('reject')
    expect(await pumped(timers, rowsOf(hub))).toEqual([])
  })

  it('leaves the empty threads table empty after the store answers, and the seed logs nothing (#3890)', async () => {
    const { hub, down, timers, logs, hubStore } = await startWhileStoreDown({ prefilled: false, withThreadsAndLedger: true })
    down.set('reject')
    expect(await pumped(timers, rowsOf(hub))).toEqual([])
    await timers.advance(STORE_DOWN_MS)
    expect([hubStore.listMachine('m1').length, hubStore.listLedger('').length]).toEqual([0, 0])
    down.set('up')
    await timers.advance(60_000)
    expect(hubStore.listMachine('m1')).toEqual([])
    // The store holds automation record cmd-9, but the hub copies no ledger record out of the state store (#3899 removed the copy), so the ledger table stays empty; no seed ran.
    expect(hubStore.listLedger('').map((row) => row.id)).toEqual([])
    expect(logs.some((line) => line.includes('seed'))).toBe(false)
    expect(logs.some((line) => line.includes('hub store: compared'))).toBe(false)
  })

  it('claims its automation leases on the first tick after the store answers', async () => {
    const { hub, down, timers, owner, logs } = await startWhileStoreDown({ prefilled: true })
    down.set('reject')
    const loop = await startOwnerLeaseLoop({ owner, classes: ['budget'], log: (line) => logs.push(line), warn: (line) => logs.push(line), every: (run, ms) => { const stop = timers.schedule(function again() { run(); timers.schedule(again, ms) }, ms); return stop } })
    cleanups.push(() => loop.stop())
    expect(owner.held()).toEqual([])
    expect(logs.some((line) => line.includes('owner lease claim of budget failed'))).toBe(true)
    await timers.advance(STORE_DOWN_MS)
    down.set('up')
    await timers.advance(10_000)
    expect(owner.held()).toEqual(['budget'])
    expect(await pumped(timers, rowsOf(hub))).toHaveLength(2)
  })
})
