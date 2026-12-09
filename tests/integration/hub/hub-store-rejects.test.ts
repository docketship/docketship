// docketship#3111: a hub whose state store did not answer exited twice on an unhandled store rejection, so launchd restarted it mid-outage. The store is a sqlite file now (#5127); `database is locked` stands in for the rejection.
// Here every store call rejects at once, the hub serves `GET /api/rows` once a second for 60 fake seconds, and no rejection may reach `process.on('unhandledRejection')`.
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { createHubOwnerLeases, type AutomationClass } from '../../../packages/core/src/automation-owner.ts'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import type { LoopTimers } from '../../../packages/hub/src/jittered-loop.ts'
import { sqliteFaultStore } from '../../helpers/sqlite-fault-store.ts'
import { tmpDir } from '../../helpers/tmp.ts'

const TOKEN = 'test-token'
const REPO = 'Acme/App'
const RUN_MS = 60_000

interface FakeTimers extends LoopTimers {
  now(): number
  advance(ms: number): Promise<void>
}

/**
 * The clock `hub-start-store-down.test.ts` uses: each timer that comes due runs, with the microtasks it starts settled in between.
 * `random` is 0.04, so each loop that starts at a random point in its period (the ten-minute store comparisons among them) runs its first pass inside the 60 s.
 */
function fakeTimers(): FakeTimers {
  let now = Date.parse('2026-11-12T09:00:00Z')
  let nextId = 0
  const pending = new Map<number, { at: number; run: () => void }>()
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  return {
    random: () => 0.04,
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

/** Every `unhandledRejection` the process sees until the test ends, with its stack. */
function recordUnhandled(): string[] {
  const seen: string[] = []
  const record = (reason: unknown): void => void seen.push(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason))
  process.on('unhandledRejection', record)
  cleanups.push(() => void process.off('unhandledRejection', record))
  return seen
}

const rowsStatus = async (hub: RunningHub): Promise<number> => {
  const res = await fetch(`${hub.url}/api/rows?$limit=100&$sort[key]=1`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  await res.text()
  return res.status
}

/** Steps the fake clock until `work` settles, since a request that waits on the store settles when the clock reaches its read deadline. */
const pumped = async <T>(timers: FakeTimers, work: Promise<T>): Promise<T> => {
  let done = false
  const outcome = work.finally(() => {
    done = true
  })
  for (let step = 0; step < 60 && !done; step++) {
    await new Promise((resolve) => setImmediate(resolve))
    if (!done) await timers.advance(1_000)
  }
  return outcome
}

describe('a hub whose state store rejects every call (#3111)', () => {
  // docketship#3269: the live hub passes its build id, which makes its first pass over a store with no `derive:rules` cursor a stale-rules pass; a start with no build id never ran that pass.
  it.each([
    { label: 'with no build id', buildId: undefined },
    { label: 'with a build id (#3269)', buildId: 'build-a' },
  ])('records no unhandled rejection in 60 s of a rows read each second, and still answers on its port, $label', async ({ buildId }) => {
    const unhandled = recordUnhandled()
    const down = sqliteFaultStore(createMemoryStateStore(), 'reject')
    const timers = fakeTimers()
    const hubStore = openHubStore({ path: join(tmpDir('hub-store-rejects-'), 'hub.sqlite') })
    const logs: string[] = []
    const built = new Set<AutomationClass>()
    const owner = createHubOwnerLeases({ store: withKeyPrefix(down.store, 'hub:'), holder: 'hub-test', classes: [], runners: new Set<AutomationClass>(), canRun: (cls) => built.has(cls), now: timers.now, log: (line) => logs.push(line) })
    const starting = startHubServer({ port: 0, token: TOKEN, version: 'test', ...(buildId === undefined ? {} : { buildId }), store: down.store, repos: () => [REPO], log: (line) => logs.push(line), ledgerPollMs: 5_000, hubStore, incrementalDerive: true, timers, now: timers.now, automationOwner: owner, builtRunners: built, rows: { minRecomputeMs: 1_000 } })
    const hub = await pumped(timers, starting)
    cleanups.push(() => hub.stop())
    const statuses: number[] = []
    for (let elapsed = 0; elapsed < RUN_MS; elapsed += 1_000) {
      void rowsStatus(hub).then((status) => statuses.push(status), () => statuses.push(0))
      await timers.advance(1_000)
    }
    expect(down.refused().length).toBeGreaterThan(0)
    expect(await pumped(timers, rowsStatus(hub))).toBe(200)
    // A rejection is reported a tick after it goes unhandled; settle before reading.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(unhandled).toEqual([])
    expect(statuses.filter((status) => status !== 200)).toEqual([])
  }, 60_000)
})
