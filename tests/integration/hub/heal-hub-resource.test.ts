// docketship#2610 phase H3 (reqts/self-healing.md, `hub-resource`): the hub samples its own process every 30 s with jitter. CPU above 50% over 5 minutes, or heap above 85% of the cap, writes one CPU profile or
// heap snapshot through the heal runner (once per 24 h) and names the hottest functions in the heal record. Heap above 95% asks for an exit after the pass, so launchd restarts the hub.
// The probe is a fake that returns the samples the test feeds it; nothing here reads the real process.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readFirstRef } from '../../../src/producer/picker/git-refs.ts'
import { mergeHoldListHolds } from '../../../src/core/facts.ts'
import { createRecommendationPick } from '../../../packages/hub/src/recommendation-pick.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { HubStore } from '../../../src/ports/hub-store.ts'
import { ledgerItem } from '../../../packages/hub/src/hub-records.ts'
import { createHubLedger, readOnlyView } from '../../../packages/hub/src/ledger-sync.ts'
import { createHubResource, type HubResource, type HubResourceOptions, type ResourceProbe, type ResourceSample } from '../../../packages/hub/src/hub-resource.ts'
import { startHubServer } from '../../../packages/hub/src/serve.ts'
import { createAgentLink, createHubApp, createMemoryThreadStore } from '../../../packages/hub/src/index.ts'
import { createWakeBus } from '../../../packages/hub/src/live-events.ts'
import { LIVE_COMPUTE_REST_RATIO, LIVE_MIN_RECOMPUTE_MS } from '../../../packages/hub/src/rows-service.ts'
import type { RowLogWrites } from '../../../packages/hub/src/row-writes.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { readGithubSnapshot } from '../../../packages/hub/src/mirror-snapshot.ts'
import { healRig, type HealRig } from '../../helpers/hub-heal-rig.ts'
import { createThreadBinding } from '../../../packages/hub/src/thread-binding.ts'
import { createSettleRunner } from '../../../packages/hub/src/automation-settle.ts'
import { threadIdFor } from '../../../src/core/work.ts'
import { liveMessageActions } from '../../../packages/hub/src/automation-live.ts'
import { withApprovedCards, type ApprovedCard } from '../../../src/core/approved-cards.ts'
import { DEFAULT_REPO_POLICY, type AutomationAction, type AutomationRecord, type IssueFacts, type LaunchRecord, type LedgerSnapshot, type Presentation, type Row, type SubjectKey, type ThreadFacts } from '../../../src/core/model.ts'
import { createMessageRunner } from '../../../packages/hub/src/automation-message.ts'
import { createGithubRunner } from '../../../packages/hub/src/automation-github.ts'
import type { RowBatch, RowFeed } from '../../../packages/hub/src/row-feed.ts'
import { deriveRows } from '../../../src/core/derive.ts'
import { iso, message, MIN, pr, T0, thread, issue as issueFixture, iso as isoFixture, message as messageFixture, pr as prFixture, REPO, run as runFixture, thread as threadFixture } from '../../helpers/runtime-fixtures.ts'
import { fixEndings, fixEscalation, fixSettledNoPush, type FixRecordsOf } from '../../../src/launch/fix-ending.ts'
import { doneCheckCollaboratorLookups, pickDoneChecks } from '../../../src/launch/autostart.ts'
import { prSnapshot, threadFacts } from '../../helpers/row-feed.ts'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.ts'
import { openPrToMirror } from '../../../src/github-mirror/adapters/picker.ts'
import type { MirrorIssue, MirrorPr } from '../../../src/github-mirror/types.ts'
import type { FetchResult, IssueRead } from '../../../src/producer/issue-graph/fetch.ts'
import type { GraphIssue } from '../../../src/producer/issue-graph/schema.ts'
import type { RepoWorkHeld } from '../../../src/producer/pr-graph/fetch.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'
import type { OpenPr } from '../../../src/producer/pr-graph/fetch.ts'
import type { StateStore } from '../../../src/state/state-store.ts'

const MB = 1024 * 1024
const STEP_MS = 30_000
const CAP = 512 * MB

class FakeProbe implements ResourceProbe {
  at = 0
  cpuMicros = 0
  heapUsed = 100 * MB
  samples = 0
  profiles: number[] = []
  snapshots = 0
  failProfile = false
  readonly events: string[] = []
  sample(): ResourceSample {
    this.samples += 1
    return { at: this.at, cpuMicros: this.cpuMicros, heapUsed: this.heapUsed, heapLimit: CAP }
  }
  async profile(ms: number): Promise<{ file: string; top: Array<{ name: string; selfMs: number }> }> {
    if (this.failProfile) throw new Error('the inspector is busy')
    this.profiles.push(ms)
    this.events.push('profile')
    return { file: '/state/heal/cpu-a.cpuprofile', top: [{ name: 'hotLoop (rows.ts:10)', selfMs: 1200 }, { name: 'parse (json.ts:3)', selfMs: 800 }] }
  }
  async heapSnapshot(): Promise<{ file: string }> {
    this.snapshots += 1
    this.events.push('snapshot')
    return { file: '/state/heal/heap-a.heapsnapshot' }
  }
}

interface Rig {
  heal: HealRig
  probe: FakeProbe
  resource: HubResource
  exits: string[]
  logs: string[]
  /** Moves the probe's clock one period on, adds `cpuPct` percent of that period as CPU time and sets the heap, then runs one sampling pass. */
  step(cpuPct: number, heapRatio?: number): Promise<void>
}

async function rig(options: Partial<HubResourceOptions> = {}): Promise<Rig> {
  const heal = await healRig()
  const probe = new FakeProbe()
  const exits: string[] = []
  const logs: string[] = []
  const resource = createHubResource({
    probe,
    heal: heal.heal,
    random: () => 0.5,
    schedule: () => () => undefined,
    exit: (reason) => {
      probe.events.push('exit')
      exits.push(reason)
    },
    log: (line) => logs.push(line),
    ...options,
  })
  await resource.sampleOnce()
  return {
    heal,
    probe,
    resource,
    exits,
    logs,
    async step(cpuPct, heapRatio = 0.2) {
      probe.at += STEP_MS
      probe.cpuMicros += (STEP_MS * 1000 * cpuPct) / 100
      probe.heapUsed = Math.round(CAP * heapRatio)
      await resource.sampleOnce()
    },
  }
}

const steps = async (r: Rig, count: number, cpuPct: number, heapRatio?: number): Promise<void> => {
  for (let i = 0; i < count; i++) await r.step(cpuPct, heapRatio)
}

describe('hub-resource: CPU', () => {
  it('captures nothing before the 5 minute window is full', async () => {
    const r = await rig()
    await steps(r, 9, 90)
    expect(r.probe.profiles).toEqual([])
    expect(await r.heal.heals('hub-resource')).toEqual([])
  })

  it('captures nothing when CPU averages 50% or less over 5 minutes', async () => {
    const r = await rig()
    await steps(r, 20, 50)
    expect(r.probe.profiles).toEqual([])
  })

  it('does not trip on one busy minute inside a quiet 5 minutes', async () => {
    const r = await rig()
    await steps(r, 8, 5)
    await steps(r, 2, 100)
    expect(r.probe.profiles).toEqual([])
  })

  it('writes one 15 s profile once CPU averages above 50% for 5 minutes, and records the hottest functions', async () => {
    const r = await rig()
    await steps(r, 10, 60)
    expect(r.probe.profiles).toEqual([15_000])
    expect(r.probe.snapshots).toBe(0)
    const records = await r.heal.heals('hub-resource')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ threadId: 'hub:process', rule: 'heal:hub-resource' })
    const entry = r.heal.heal.entries()[0]
    expect(entry).toMatchObject({ invariant: 'hub-resource', subject: 'hub:process' })
    expect(entry?.key).toContain('cpu')
    expect(entry?.key).toContain('hotLoop (rows.ts:10) 1200 ms')
    expect(entry?.key).toContain('parse (json.ts:3) 800 ms')
    expect(entry?.reversal).toContain('/state/heal/cpu-a.cpuprofile')
  })

  it('takes no second capture inside 24 h for the hub process, and one after the cap passes', async () => {
    const r = await rig()
    await steps(r, 10, 60)
    await steps(r, 30, 60)
    expect(r.probe.profiles).toHaveLength(1)
    expect(await r.heal.heals('hub-resource')).toHaveLength(1)

    r.heal.clock.now = new Date(r.heal.clock.now.getTime() + 25 * 3_600_000)
    await r.step(60)
    expect(r.probe.profiles).toHaveLength(2)
    expect(await r.heal.heals('hub-resource')).toHaveLength(2)
  })

  it('reads the CPU limit and window from options', async () => {
    const r = await rig({ cpuLimitPct: 90, cpuWindowMs: 60_000 })
    await steps(r, 4, 60)
    expect(r.probe.profiles).toEqual([])
    await steps(r, 2, 95)
    expect(r.probe.profiles).toHaveLength(1)
  })

  it('logs a profile that fails, spends the repair, and keeps sampling', async () => {
    const r = await rig()
    r.probe.failProfile = true
    await steps(r, 10, 60)
    expect(r.logs.some((line) => line.includes('hub-resource') && line.includes('the inspector is busy'))).toBe(true)
    expect(await r.heal.heals('hub-resource')).toHaveLength(1)
    await r.step(60)
    expect(r.probe.profiles).toEqual([])
  })
})

describe('hub-resource: heap', () => {
  it('writes one heap snapshot at heap above 85% of the cap, and no profile', async () => {
    const r = await rig()
    await r.step(1, 0.86)
    expect(r.probe.snapshots).toBe(1)
    expect(r.probe.profiles).toEqual([])
    expect(r.exits).toEqual([])
    const entry = r.heal.heal.entries()[0]
    expect(entry?.key).toContain('heap 86%')
    expect(entry?.reversal).toContain('/state/heal/heap-a.heapsnapshot')
  })

  it('captures nothing at heap of 85% or less', async () => {
    const r = await rig()
    await steps(r, 3, 1, 0.85)
    expect(r.probe.snapshots).toBe(0)
  })

  it('takes no second snapshot inside 24 h', async () => {
    const r = await rig()
    await steps(r, 5, 1, 0.9)
    expect(r.probe.snapshots).toBe(1)
    expect(await r.heal.heals('hub-resource')).toHaveLength(1)
  })

  it('requests an exit after the pass at heap above 95%, once the snapshot is written', async () => {
    const r = await rig()
    await r.step(1, 0.96)
    expect(r.probe.events).toEqual(['snapshot', 'exit'])
    expect(r.exits).toHaveLength(1)
    expect(r.exits[0]).toContain('96%')
    expect(r.logs.some((line) => line.includes('exiting') && line.includes('96%'))).toBe(true)
  })

  it('requests the exit even when the 24 h cap blocked the snapshot', async () => {
    const r = await rig()
    await r.step(1, 0.9)
    await r.step(1, 0.97)
    expect(r.probe.snapshots).toBe(1)
    expect(r.exits).toHaveLength(1)
  })

  it('requests one exit and stops sampling after it', async () => {
    const r = await rig()
    await r.step(1, 0.96)
    const taken = r.probe.samples
    await r.step(1, 0.97)
    expect(r.exits).toHaveLength(1)
    expect(r.probe.samples).toBe(taken)
  })

  it('reads the heap thresholds from options', async () => {
    const r = await rig({ heapRepairRatio: 0.5, heapExitRatio: 0.6 })
    await r.step(1, 0.55)
    expect(r.probe.snapshots).toBe(1)
    expect(r.exits).toEqual([])
    await r.step(1, 0.65)
    expect(r.exits).toHaveLength(1)
  })
})

describe('hub-resource: the sampler schedule', () => {
  it('starts at a random phase inside one 30 s period, then jitters each period, and samples once per cycle', async () => {
    const delays: number[] = []
    let fire: (() => void) | undefined
    let random = 0.5
    const r = await rig({
      random: () => random,
      schedule: (run, ms) => {
        delays.push(ms)
        fire = run
        return () => undefined
      },
    })
    const before = r.probe.samples
    r.resource.start()
    expect(delays).toEqual([15_000])
    random = 0
    fire?.()
    await new Promise((resolve) => setImmediate(resolve))
    expect(r.probe.samples).toBe(before + 1)
    expect(delays[1]).toBe(24_000)
    random = 0.999
    fire?.()
    await new Promise((resolve) => setImmediate(resolve))
    expect(r.probe.samples).toBe(before + 2)
    expect(delays[2]).toBeGreaterThan(35_900)
    expect(delays[2]).toBeLessThan(36_000)
    r.resource.stop()
  })
})

describe('hub-resource: the served hub', () => {
  it('arms one sampler timer at start and cancels it on stop, and asks the exit hook for a restart at 96% heap', async () => {
    const armed: number[] = []
    let cancelled = 0
    let fire: (() => void) | undefined
    const probe = new FakeProbe()
    probe.heapUsed = Math.round(CAP * 0.96)
    const exits: string[] = []
    const hub = await startHubServer({
      port: 0,
      token: 't',
      version: 'test',
      store: createMemoryStateStore(),
      repos: () => [],
      log: () => undefined,
      resource: {
        probe,
        random: () => 0.5,
        schedule: (run, ms) => {
          armed.push(ms)
          fire = run
          return () => void (cancelled += 1)
        },
        exit: (reason) => void exits.push(reason),
      },
    })
    expect(armed).toEqual([15_000])
    fire?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(probe.snapshots).toBe(1)
    expect(exits).toHaveLength(1)
    await hub.stop()
    expect(cancelled).toBeGreaterThan(0)
  })
})

// docketship#3561: the 2026-11-14 record spent its CPU in `internalized`, `decoded`, `storedRecords` and `listLedger`: a hub that reads the `launch` and `automation` sets from its `ledger` table
// listed and decoded every row of both sets on each refresh, even when no such row had moved. A refresh now reads a set only when the `ledger` table's `seq` moved a row of that set, and since #5277 it
// reads those rows from the change pages alone, so no refresh lists a set.
describe('hub-resource: the stored ledger refresh (#3561)', () => {
  const LAUNCH = { threadId: 'thr-1', subjectKey: 'story:Acme/App#7', kind: 'start', createdAt: '2026-11-10T09:00:00.000Z', attempts: 1, attemptedAt: '2026-11-10T09:00:00.000Z', errorCode: null, errorText: null, dismissedAt: null, owner: 'hub:host-a' }
  const NUDGE = { threadId: 'story-acme-app-7-abc', rule: 'nudge', key: 'm-1', value: null, at: '2026-11-10T09:05:00.000Z', status: 'sent', commandId: 'cmd-1' }

  function storedRig() {
    const hubStore: HubStore = openHubStore({ path: ':memory:' })
    const lists: string[] = []
    const counting: HubStore = new Proxy(hubStore, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop)
        if (prop !== 'listLedger' || typeof value !== 'function') return value
        return (prefix: string) => {
          lists.push(prefix)
          return (value as HubStore['listLedger']).call(target, prefix)
        }
      },
    })
    const write = (set: 'launch' | 'automation', id: string, value: unknown): void => {
      const item = ledgerItem(set, id, value)
      if (item !== undefined) hubStore.upsert('ledger', [item])
    }
    const ledger = createHubLedger({
      shared: readOnlyView(createMemoryStateStore()),
      reported: () => [],
      reportedVersion: () => 0,
      warn: () => undefined,
      stored: counting,
      timers: { random: () => 0.5, schedule: () => () => undefined },
    })
    return { hubStore, lists, write, ledger }
  }

  it('reads the stored launch and automation sets from the ledger change pages, with no list', async () => {
    const { hubStore, lists, write, ledger } = storedRig()
    write('launch', 'story:Acme/App#7', LAUNCH)
    write('automation', 'cmd-1', NUDGE)
    await ledger.refresh()
    expect(lists).toEqual([])
    expect(ledger.ledger().automation.map((r) => r.commandId)).toEqual(['cmd-1'])
    const version = ledger.version()

    for (let i = 0; i < 5; i++) await ledger.refresh()
    expect(ledger.version()).toBe(version)

    write('launch', 'story:Acme/App#8', { ...LAUNCH, threadId: 'thr-2', subjectKey: 'story:Acme/App#8' })
    await ledger.refresh()
    expect(ledger.ledger().launches.map((l) => l.threadId).sort()).toEqual(['thr-1', 'thr-2'])
    expect(ledger.version()).not.toBe(version)

    write('automation', 'cmd-2', { ...NUDGE, commandId: 'cmd-2', key: 'm-2' })
    await ledger.refresh()
    expect(ledger.ledger().automation.map((r) => r.commandId)).toEqual(['cmd-1', 'cmd-2'])
    expect(lists).toEqual([])
    hubStore.close()
  })

  // docketship#89: one `automation:` row written into a store of many reads and decodes that one row, and the ledger equals the one a fresh hub builds over the same store.
  it('reads one row after one automation write into a store of 500 rows, and matches a fresh ledger', async () => {
    const { hubStore, lists, write, ledger } = storedRig()
    for (let i = 0; i < 500; i++) write('automation', `cmd-${String(i).padStart(4, '0')}`, { ...NUDGE, commandId: `cmd-${String(i).padStart(4, '0')}`, key: `m-${i}` })
    await ledger.refresh()
    lists.length = 0

    const pages: number[] = []
    const watched: Pick<HubStore, 'changedSince'> = { changedSince: (table, cursor, limit) => {
      const page = hubStore.changedSince(table, cursor, limit)
      pages.push(page.items.length)
      return page
    } }
    const counted = createHubLedger({ shared: readOnlyView(createMemoryStateStore()), reported: () => [], reportedVersion: () => 0, warn: () => undefined, stored: watched, timers: { random: () => 0.5, schedule: () => () => undefined } })
    await counted.refresh()
    pages.length = 0
    write('automation', 'cmd-9999', { ...NUDGE, commandId: 'cmd-9999', key: 'm-9999' })
    await counted.refresh()
    await ledger.refresh()

    expect(pages.reduce((sum, n) => sum + n, 0)).toBe(1)
    expect(lists).toEqual([])
    const fresh = createHubLedger({ shared: readOnlyView(createMemoryStateStore()), reported: () => [], reportedVersion: () => 0, warn: () => undefined, stored: hubStore, timers: { random: () => 0.5, schedule: () => () => undefined } })
    await fresh.refresh()
    expect(counted.ledger()).toEqual(fresh.ledger())
    expect(ledger.ledger()).toEqual(fresh.ledger())
    expect(fresh.ledger().automation).toHaveLength(501)
    hubStore.close()
  })

  it('drops a launch after its launch row is removed, with no list', async () => {
    const { hubStore, lists, write, ledger } = storedRig()
    write('launch', 'story:Acme/App#7', LAUNCH)
    await ledger.refresh()
    lists.length = 0
    hubStore.remove('ledger', [{ id: 'launch:story:Acme/App#7' }])
    await ledger.refresh()
    expect(lists).toEqual([])
    expect(ledger.ledger().launches).toEqual([])
    hubStore.close()
  })
})

// docketship#4267: the 2026-11-24, 11-25 and 11-27 records spent their CPU under `runPass > buildIndex > sync > fullRebuild`, with `bind` and `leftBy` under it. The live hub held 8 thread ids on
// both machines, and a thread list that holds one id twice sent every sync to a full rebind of every thread. A sync now rebinds the threads it names, duplicates or not.
describe('hub-resource: the thread binding while two machines hold one thread id (#4267)', () => {
  const threadAt = (threadId: string, minutes: number, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
    threadId, createdAt: new Date(Date.UTC(2026, 10, 26, 12, 0) + minutes * 60_000).toISOString(), updatedAt: '2026-11-26T12:00:00.000Z', settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null,
    branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], messages: [], openUserInput: null, subagents: [], ...over,
  })
  const ledger: LedgerSnapshot = { launches: [], adopted: {}, snoozes: [], automation: [] }

  /** The list behind a Proxy that counts each element read (`list[i]`, which `forEach`, spread and a loop all go through). */
  const counted = (threads: ThreadFacts[]): { list: readonly ThreadFacts[]; reads: () => number } => {
    let reads = 0
    const list = new Proxy(threads, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
    return { list, reads: () => reads }
  }

  it('reads at most 50 list elements on a sync that names one thread, over 4,000 threads with 8 ids held twice', () => {
    const ids = Array.from({ length: 3992 }, (_, i) => threadIdFor(`story:acme/app#${i + 1}`, `u${i}`))
    const threads = ids.map((id, i) => threadAt(id, i))
    // Each of the first 8 ids again, the second machine's copy.
    for (let i = 0; i < 8; i++) threads.push(threadAt(ids[i] as string, 5000 + i))
    expect(threads).toHaveLength(4000)
    const binding = createThreadBinding()
    binding.sync(threads, ledger, undefined)

    const touched = ids[100] as string
    const next = threads.map((t) => (t.threadId === touched ? { ...t, openUserInput: 'which one?' } : t))
    const { list, reads } = counted(next)
    binding.sync(list, ledger, [touched])
    expect(reads()).toBeLessThanOrEqual(50)
    expect(binding.boundOf('story:acme/app#101').map((t) => t.openUserInput)).toEqual(['which one?'])
    expect(binding.boundOf('story:acme/app#1')).toHaveLength(2)
  })
})

describe('hub-resource: the archive reconcile reads dates only where it needs them (#4632)', () => {
  /** A record behind a Proxy that counts each read of `at`, the field `reconcileArchives` parses. */
  const watched = (record: AutomationRecord, counter: { reads: number }): AutomationRecord =>
    new Proxy(record, {
      get(target, prop, receiver) {
        if (prop === 'at') counter.reads += 1
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
  const recordOf = (i: number, rule: string, status: AutomationRecord['status'] = 'sent'): AutomationRecord => ({
    threadId: threadIdFor(`story:acme/app#${i}`, `u${i}`), rule, key: null, value: null, at: new Date(Date.UTC(2026, 10, 26, 12, 0) + i * 1000).toISOString(), status, commandId: `r${i}`,
  } as AutomationRecord)

  it('reads the `at` of at most the archive-quiet and settle-* records over a ledger of 10,000 records of other rules', async () => {
    const counter = { reads: 0 }
    const others = Array.from({ length: 10_000 }, (_, i) => watched(recordOf(i, i % 2 === 0 ? 'wake-nudge' : 'verify-gate'), counter))
    const wanted = [watched(recordOf(20_001, 'settle-on-done'), counter), watched(recordOf(20_002, 'archive-quiet'), counter), watched(recordOf(20_003, 'archive-quiet', 'dropped'), counter)]
    const automation = [...others, ...wanted]
    const runner = createSettleRunner({
      sources: {
        github: () => ({ issues: [], prs: [], envs: [], problem: null }),
        threads: () => [],
        ledger: () => ({ launches: [], adopted: {}, snoozes: [], automation }),
        policy: () => ({ repos: {} }),
        rowFeed: { take: async () => ({ seed: false, subjects: new Set() }), settle: async () => undefined, rowOf: () => undefined },
      },
      holds: async () => true,
      threads: { command: async () => ({}) },
      automation: { record: async () => undefined, mark: async () => undefined },
      newId: () => 'x',
      now: () => new Date('2026-11-28T00:00:00.000Z'),
    })
    counter.reads = 0
    await runner.pass()
    expect(counter.reads).toBeLessThanOrEqual(wanted.length)
  })
})

/** An array behind a Proxy that counts each element read (`list[i]`, which `find`, `some`, `filter`, spread and a loop all go through). */
function countedList<T extends object>(items: T[]): { list: T[]; reads: () => number } {
  let reads = 0
  const list = new Proxy(items, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
      return Reflect.get(target, prop, receiver) as unknown
    },
  })
  return { list, reads: () => reads }
}

// docketship#4628: the 2026-11-28 record spent 672 ms of its 15 s profile in `derive > liveMessageActions`, 408 ms of it under `cancelledSettles`, and 471 ms in `buildPageRows > withApprovedCards`.
// `cancelledSettles` searched the whole automation ledger twice, the whole thread list and the launch list once for each row whose thread had ended; `liveMessageActions` searched the thread list for each
// pending settle-cancelled record and the launch list for each action; `withApprovedCards` matched every card against every row, then every needs-you row against every card. Each now reads its lists once.
describe('hub-resource: the message filter and the approved cards read each list once (#4628)', () => {
  const at = '2026-11-28T02:00:00.000Z'
  const threadOf = (threadId: string, cancelled: boolean): ThreadFacts => ({
    threadId, createdAt: at, updatedAt: at, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [],
    runs: [{ status: cancelled ? 'cancelled' : 'completed', ordinal: 1, requestedAt: at, runId: `run-${threadId}` }], messages: [], openUserInput: null, subagents: [],
  })
  const launchOf = (threadId: string, n: number): LaunchRecord => ({
    threadId, subjectKey: `story:acme/app#${n}`, kind: 'start', commandId: null, attempts: 1, branch: null, createdAt: at, attemptedAt: at, sentAt: at, step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
  })
  const endedRow = (n: number, threadId: string): Row => ({
    key: `story:acme/app#${n}`, kind: 'story', repo: 'acme/app',
    state: { kind: 'busy', work: { kind: 'ended', thread: { threadId }, ending: { kind: 'done' }, draining: false } },
  }) as unknown as Row
  const record = (i: number): AutomationRecord => ({ threadId: `other-${i}`, rule: 'nudge', key: null, value: null, at, status: 'sent' }) as AutomationRecord

  it('reads the thread, launch and automation lists at most three times each over 200 cancelled threads among 5,000, with 10,000 records', () => {
    const THREADS = 5000
    const CANCELLED = 200
    const ids = Array.from({ length: THREADS }, (_, i) => `thread-${i}`)
    // The list holds the cancelled threads last, so a search for one of them walks the whole list.
    const threads = countedList(ids.map((id, i) => threadOf(id, i < CANCELLED)).reverse())
    const launches = countedList(ids.map((id, i) => launchOf(id, i + 1)))
    const automation = countedList(Array.from({ length: 10_000 }, (_, i) => record(i)))
    const rows = ids.slice(0, CANCELLED).map((id, i) => endedRow(i + 1, id))
    const actions = ids.slice(0, 2 * CANCELLED).map((threadId, i) => ({ rule: 'wake', threadId, subject: `story:acme/app#${i + 1}` }) as unknown as AutomationAction)
    const ledger: LedgerSnapshot = { launches: launches.list, adopted: {}, snoozes: [], automation: automation.list }

    const kept = liveMessageActions(actions, { rows, t3: { threads: threads.list, problem: null }, threads: threads.list, ledger })

    // The 200 cancelled threads are the settle class's; the 200 that ran to completion keep their wake.
    expect(kept.map((a) => ('threadId' in a ? a.threadId : ''))).toEqual(ids.slice(CANCELLED, 2 * CANCELLED))
    expect(threads.reads()).toBeLessThanOrEqual(3 * THREADS)
    expect(launches.reads()).toBeLessThanOrEqual(3 * THREADS)
    expect(automation.reads()).toBeLessThanOrEqual(3 * 10_000)
  })

  it('reads each row key at most three times over 2,000 needs-you rows and 40 cards', () => {
    const ROWS = 2000
    let keyReads = 0
    const presentation = { section: 'needs-you', label: 'Decide', actions: [], decision: { question: 'q', why: '', options: [] } } as unknown as Presentation
    const rows = Array.from({ length: ROWS }, (_, i) => {
      const row = { key: `${i % 2 === 0 ? 'story' : 'pr'}:acme/app#${i + 1}`, repo: 'acme/app', presentation }
      return new Proxy(row, { get(target, prop, receiver) { if (prop === 'key') keyReads += 1; return Reflect.get(target, prop, receiver) as unknown } })
    })
    // Card c names story #(50c + 1) and PR #(50c + 2); a card that names a PR row needs a PR ref.
    const cards: ApprovedCard[] = Array.from({ length: 40 }, (_, c) => ({
      group: 'decide', tone: 'ask', head: `DECIDE · #${50 * c + 1}`, meta: 'app', question: `card ${c}`, options: ['Yes', 'No'],
      refs: [{ repo: 'app', number: 50 * c + 1, pr: false }, { repo: 'app', number: 50 * c + 2, pr: true }],
    }))

    const served = withApprovedCards(rows, cards)

    // The story row carries each card; the PR row it also names moves to waiting with a pointer to it.
    expect(served[0]?.presentation.decision?.question).toBe('card 0')
    expect(served[1]?.presentation.section).toBe('waiting')
    expect(served[2]?.presentation.section).toBe('needs-you')
    expect(served.filter((r) => r.presentation.decision?.approved !== undefined)).toHaveLength(40)
    expect(keyReads).toBeLessThanOrEqual(3 * ROWS)
  })
})

// docketship#4728: the 2026-11-29 record spent 268 ms of its 15 s profile in `reconcileArchives`, which walked the whole ledger on every pass, and 659 ms in garbage collection. A pass also copied the ledger
// once per `viewOf` and walked it again for `due()`, `cancelledSettles` and the pending resend. The runner now reads a ledger list once and keeps what it read until the list or its own records change.
describe('hub-resource: the settle pass reads an unchanged ledger once (#4728)', () => {
  const QUIET_SUBJECT = 'story:acme/app#1'
  const quietId = threadIdFor(QUIET_SUBJECT, 'u1')
  const OTHER_RULES: AutomationRecord['rule'][] = ['nudge', 'wake', 'verify-gate', 'settle-cancelled', 'stop-request', 'merge-pause', 'auto-merge', 'archive-quiet']

  /** 9,998 records of other threads under the rules a settle pass looks up, one pending record of a bridge's, and the quiet thread's settle record. */
  const ledgerRecords = (): AutomationRecord[] => [
    ...Array.from({ length: 9_998 }, (_, i): AutomationRecord => ({ threadId: `other-${i}`, rule: OTHER_RULES[i % OTHER_RULES.length] as AutomationRecord['rule'], key: `k${i}`, value: null, at: iso(-60 * MIN), status: 'sent', commandId: `r${i}` })),
    { threadId: 'other-pending', rule: 'settle-on-done', key: null, value: null, at: iso(-60 * MIN), status: 'pending', commandId: 'bridge-pending' },
    { threadId: quietId, rule: 'settle-on-done', key: null, value: null, at: iso(-6 * MIN), status: 'sent', commandId: 'quiet-settle' },
  ]

  it('reads at most the ledger length of its elements over two passes with no record changed, and the second pass sends the owed archive', async () => {
    const automation = countedList(ledgerRecords())
    expect(automation.list).toHaveLength(10_000)
    const quiet = thread({ threadId: quietId, settledAt: iso(-5 * MIN), messages: [message('m1', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.', { createdAt: iso(-20 * MIN) })] })
    const launched: LaunchRecord = {
      threadId: quietId, subjectKey: QUIET_SUBJECT, kind: 'start', commandId: null, attempts: 1, branch: null, createdAt: iso(-60 * MIN), attemptedAt: iso(-60 * MIN), sentAt: iso(-60 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
    }
    const ledger: LedgerSnapshot = { launches: [launched], adopted: {}, snoozes: [], automation: automation.list }
    // A green PR past its merge window: the merge lane's candidate, whose pause and spent-merge lookups walked the ledger.
    const green = pr({ checks: 'success' })
    const autoRow = { key: green.key, kind: 'pr', repo: green.repo, state: { kind: 'idle', t3: 'ok', facts: { kind: 'auto', mergesAt: iso(-MIN) } } } as unknown as Row
    // The story's parked state is unknown at the first pass, so the archive is owed only from the second.
    let parked: boolean | undefined
    const commands: string[] = []
    const runner = createSettleRunner({
      sources: {
        github: () => ({ issues: [], prs: [green], envs: [], problem: null }),
        threads: () => [quiet],
        ledger: () => ledger,
        policy: () => ({ repos: {} }),
        rowFeed: { take: async () => ({ seed: false, subjects: new Set([QUIET_SUBJECT, green.key]) }), settle: async () => undefined, rowOf: (key) => (key === green.key ? autoRow : undefined) },
      },
      holds: async () => true,
      threads: { command: async (threadId, verb) => (commands.push(`${verb}:${threadId}`), { archived: true }) },
      automation: { record: async () => undefined, mark: async () => undefined },
      parked: async () => parked,
      newId: () => 'x',
      now: () => new Date(T0),
    })

    const first = await runner.pass()
    expect(first.archived).toEqual([])
    parked = false
    const second = await runner.pass()

    expect(second.archived).toEqual([quietId])
    expect(commands).toEqual([`settle:${quietId}`])
    expect(automation.reads()).toBeLessThanOrEqual(10_000)
  })

  // The other half: what the runner keeps from one pass must not outlive the list it was read from, whether the hub hands over another list or the same one grown.
  it.each([
    ['another list', (held: AutomationRecord[], added: AutomationRecord) => [...held, added]],
    ['the same list with a record added', (held: AutomationRecord[], added: AutomationRecord) => (held.push(added), held)],
  ])('reads a settle record that reaches the ledger between two passes as %s', async (_shape, add) => {
    const settledRecord: AutomationRecord = { threadId: quietId, rule: 'settle-on-done', key: null, value: null, at: iso(-6 * MIN), status: 'sent', commandId: 'quiet-settle' }
    const quiet = thread({ threadId: quietId, settledAt: iso(-5 * MIN), messages: [message('m1', 'done.\nYOU CAN SETTLE THIS ISSUE NOW.', { createdAt: iso(-20 * MIN) })] })
    const launched = { threadId: quietId, subjectKey: QUIET_SUBJECT, kind: 'start' } as LaunchRecord
    let automation: AutomationRecord[] = []
    let held: LedgerSnapshot = { launches: [launched], adopted: {}, snoozes: [], automation }
    const runner = createSettleRunner({
      sources: {
        github: () => ({ issues: [], prs: [], envs: [], problem: null }),
        threads: () => [quiet],
        ledger: () => held,
        policy: () => ({ repos: {} }),
        rowFeed: { take: async () => ({ seed: false, subjects: new Set() }), settle: async () => undefined, rowOf: () => undefined },
      },
      holds: async () => true,
      threads: { command: async () => ({ archived: true }) },
      automation: { record: async () => undefined, mark: async () => undefined },
      parked: async () => false,
      newId: () => 'x',
      now: () => new Date(T0),
    })

    expect((await runner.pass()).archived).toEqual([])
    automation = add(automation, settledRecord)
    held = { ...held, automation }
    expect((await runner.pass()).archived).toEqual([quietId])
    // The runner's own `archive-quiet` record is read too: the thread is not asked a second time.
    expect((await runner.pass()).archived).toEqual([])
  })
})

// docketship#4743: the message and GitHub passes each copied the automation ledger (`filter` plus spread) and then walked it to index it, on every pass, whether or not a record had changed.
// A pass over an unchanged ledger now reads the ledger's elements once (to build its index) and never again.
describe('hub-resource: the message and GitHub passes read an unchanged automation ledger once (#4743)', () => {
  const LEDGER = 10_000
  const stamp = '2026-11-28T02:00:00.000Z'
  /** The records behind a counting Proxy, and the same records uncounted: the test's own setup reads the uncounted ones, so only the runner's reads are counted. */
  const ledgerRecords = (): ReturnType<typeof countedList<AutomationRecord>> & { plain: AutomationRecord[] } => {
    const plain = Array.from({ length: LEDGER }, (_, i) => ({ threadId: `other-${i}`, rule: 'nudge', key: null, value: null, at: stamp, status: 'sent', commandId: `r${i}` }) as AutomationRecord)
    return { ...countedList(plain), plain }
  }
  const feedOf = (batches: RowBatch[], rows: () => Map<SubjectKey, Row>): RowFeed => ({ take: async () => batches.shift() ?? { seed: false, subjects: new Set() }, settle: async () => undefined, rowOf: (key) => rows().get(key) })

  it('two message passes over a ledger of 10,000 records read its elements at most 10,000 times in all, and the second still sends a goal that a thread change made due', async () => {
    const storyKey = `story:${REPO}#1`
    const issue = { ...issueFixture(), key: storyKey, number: 1 }
    const github = { issues: [issue], prs: [], envs: [], problem: null }
    const goalThread = threadFixture({ threadId: threadIdFor(storyKey, 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001'), runs: [runFixture('completed')], messages: [messageFixture('g1', 'Done-when written.\nGOAL: x\nWAITING ON CHECKS: review (a)')] })
    const launch = { threadId: goalThread.threadId, subjectKey: storyKey, kind: 'start', commandId: 'c1', branch: null, createdAt: isoFixture(-60 * MIN), attemptedAt: isoFixture(-60 * MIN), sentAt: isoFixture(-60 * MIN), attempts: 1, step: 'thread', errorCode: null, errorText: null } as LaunchRecord
    const automation = ledgerRecords()
    const world = { threads: [] as ThreadFacts[], launches: [] as LaunchRecord[] }
    /** The list the ledger source hands over: the counted list until the test lets the ledger poll catch up with a record the runner wrote. */
    let listed: AutomationRecord[] = automation.list
    const ledger = (): LedgerSnapshot => ({ launches: world.launches, adopted: {}, snoozes: [], automation: listed })
    const setupLedger = (): LedgerSnapshot => ({ ...ledger(), automation: automation.plain })
    const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY } } }
    const rowsNow = (): Map<SubjectKey, Row> => new Map(deriveRows({ github, t3: { threads: world.threads, problem: null }, ledger: setupLedger(), policy }, new Date(T0)).rows.map((row) => [row.key, row]))
    let rows = rowsNow()
    const batches: RowBatch[] = [{ seed: false, subjects: new Set([storyKey]) }]
    const written: AutomationRecord[] = []
    const sent: string[] = []
    const runner = createMessageRunner({
      sources: { github: () => github, threads: () => world.threads, ledger, policy: () => policy, rowFeed: feedOf(batches, () => rows) },
      holds: async () => true,
      threads: { list: async () => [], get: async () => undefined, message: async (threadId, input) => void sent.push(`${threadId}:${input.text}`), command: async () => ({}) },
      automation: { record: async (id, record) => void written.push({ ...record, commandId: id }), mark: async () => undefined },
      claims: null,
      inputs: { pendingRequests: () => new Set<string>(), wakeText: async () => 'wake', wakeReceipt: async (_threadId, messageId) => messageId, endingNudges: true },
      newId: (() => { let n = 0; return () => `rec-${++n}` })(),
      now: () => new Date(T0),
    })
    const first = await runner.pass()
    expect(first.sent, 'no thread yet, so nothing is due').toEqual([])
    // A thread appears for the story; no ledger record changes.
    world.threads = [goalThread]
    world.launches = [launch]
    rows = rowsNow()
    batches.push({ seed: false, subjects: new Set([storyKey]) })
    const second = await runner.pass()
    expect(second.sent.map((s) => s.rule)).toEqual(['goal'])
    expect(automation.reads()).toBeLessThanOrEqual(LEDGER)

    // The ledger poll catches up: its new list holds the record the runner wrote, under the id the runner holds it by. The goal is not sent a second time.
    expect(written).toHaveLength(1)
    listed = [...automation.plain, ...written]
    batches.push({ seed: false, subjects: new Set([storyKey]) })
    const third = await runner.pass()
    expect(third.sent).toEqual([])
    expect(sent).toHaveLength(1)
  })

  it('two GitHub passes over the same ledger read its elements at most 10,000 times in all', async () => {
    const PR_KEY = `pr:${REPO}#7`
    const automation = ledgerRecords()
    // A green PR that reads `auto` but whose merge window has not opened at T0: a standing candidate the merge lane evaluates on every pass.
    const github = { issues: [] as IssueFacts[], prs: [prFixture({ key: PR_KEY, checks: 'success', createdAt: isoFixture(0), closes: [] })], envs: [], problem: null }
    const ledger = { launches: [], adopted: {}, snoozes: [], automation: automation.list } as LedgerSnapshot
    const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, autoMerge: true, risk: 'low' as const } } }
    const rows = new Map(deriveRows({ github, t3: { threads: [], problem: null }, ledger: { ...ledger, automation: automation.plain }, policy }, new Date(T0)).rows.map((row) => [row.key, row]))
    expect(rows.get(PR_KEY)?.state.facts.kind, 'the fixture PR reads auto').toBe('auto')
    const batches: RowBatch[] = [{ seed: true, subjects: new Set(rows.keys()) }]
    const runner = createGithubRunner({
      rowFeed: feedOf(batches, () => rows),
      threads: { list: async () => [], command: async () => ({}) },
      github: () => ({ github, graphs: [] }),
      ledger: () => ledger,
      policy: () => policy,
      automation: { record: async () => undefined, mark: async () => undefined },
      claims: null,
      holds: async () => true,
      gh: { run: async () => ({ stdout: '[]', stderr: '' }) },
      reviewed: { get: () => undefined, has: () => false, mark: () => undefined },
      repoFile: async () => null,
      readBack: async () => ({ failed: [] }),
      inputs: { pendingRequests: () => new Set(), writableEpicIds: () => false, knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined },
      now: () => new Date(T0),
      newId: (() => { let n = 0; return () => `cmd-${++n}` })(),
      warn: () => undefined,
    })
    await runner.pass()
    await runner.pass()
    expect(automation.reads()).toBeLessThanOrEqual(LEDGER)
  })
})

// docketship#4721: the 2026-11-29 record spent 287 ms of its 15 s profile in `indexFor > indexOf` (src/launch/fix-ending.ts), built three times inside one `scanFixes`: the hub passes a records
// function, `indexFor` cached only a plain ledger, and so `fixEndings`, `fixSettledNoPush` and `fixEscalation` each grouped every thread again and sorted each group with `Date.parse` in the comparator.
// The same record spent 194 ms in `doneCheckScan` (src/launch/autostart.ts), where each green PR searched the whole automation ledger for its `done-check` record. Each now reads its list once.
describe('hub-resource: the Fix thread index and the done-check pick read each list once (#4721)', () => {
  const T0 = Date.parse('2026-11-29T00:00:00.000Z')
  const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString()

  it('groups 4,000 threads once for the Fix ending, no-push and escalation reads over one snapshot with a records function', () => {
    const ROWS = 100
    const PER_ROW = 40
    let createdAtReads = 0
    const built: ThreadFacts[] = []
    for (let n = 1; n <= ROWS; n++) {
      for (let j = 0; j < PER_ROW; j++) {
        const at = iso(j)
        const thread = threadFacts(threadIdFor(`pr:acme/app#${n}`, `uuid-${n}-${j}`), {
          createdAt: at,
          // Row 1's Fix is the thread made at minute 20, still running; every other thread ran to completion and left no message.
          runs: [{ status: n === 1 && j === 20 ? 'running' : 'completed', ordinal: 1, requestedAt: at, runId: `run-${n}-${j}` }],
          messages: [],
        })
        built.push(new Proxy(thread, { get(target, prop, receiver) { if (prop === 'createdAt') createdAtReads += 1; return Reflect.get(target, prop, receiver) as unknown } }))
      }
    }
    // Newest first, so each group's order comes from its sort and not from the list.
    const threads = countedList(built.reverse())
    const recordsOf: FixRecordsOf = (key) => [{ threadId: key, rule: 'fix', key: 'sha1', value: null, at: key === 'pr:acme/app#1' ? iso(20) : iso(0), status: 'sent' } as AutomationRecord]

    const endings = fixEndings(threads.list, recordsOf)
    const noPush = fixSettledNoPush(threads.list, recordsOf)
    const escalation = fixEscalation(threads.list, recordsOf)
    const notes = Array.from({ length: ROWS }, (_, i) => {
      const key = `pr:acme/app#${i + 1}`
      expect(noPush(key, 'sha1')).toBe(false)
      expect(escalation.due(key, 'sha1')).toBe(false)
      return endings.note(key, 'sha1')
    })

    expect(notes[0]).toBe('Fix thread has not finished its run')
    expect(new Set(notes.slice(1)).size).toBe(1)
    expect(notes[1]).not.toBe('Fix thread is not listed in T3')
    expect(notes[1]).not.toBe('Fix thread has not finished its run')
    expect(threads.reads()).toBeLessThanOrEqual(ROWS * PER_ROW)
    expect(createdAtReads).toBeLessThanOrEqual(2 * ROWS * PER_ROW)
  })

  it('reads the automation list at most once per call over 500 green heads and 5,000 records, and still picks each head with no done-check record', () => {
    const REPO = 'acme/app'
    const GREEN = 500
    const CHECKED = 10
    const policy = { ...DEFAULT_REPO_POLICY, autostart: { max: 4, labels: [] } }
    const prs = Array.from({ length: GREEN + CHECKED }, (_, i) => prSnapshot(REPO, i + 1, { headSha: `sha${i + 1}`, checks: 'success' }))
    const records: AutomationRecord[] = Array.from({ length: 5000 - 2 * CHECKED }, (_, i) => ({ threadId: `other-${i}`, rule: 'nudge', key: null, value: null, at: iso(0), status: 'sent' }) as AutomationRecord)
    // The last ten PRs' done-check ran and reported back at their head: a start record and a finish record each, at the end of the ledger.
    for (let i = GREEN; i < GREEN + CHECKED; i++) {
      for (const rule of ['done-check', 'done-check-finished'] as const) records.push({ threadId: `pr:${REPO}#${i + 1}`, rule, key: `sha${i + 1}`, value: null, at: iso(1), status: 'sent' } as AutomationRecord)
    }
    // Far past the run limit: only the finish record keeps docketship#4702 from picking those ten again as lost runs.
    const now = new Date(T0 + 600 * 60_000)

    const picked = countedList(records)
    const picks = pickDoneChecks({ prs, issues: [], automation: picked.list, policyOf: () => policy, now })
    const looked = countedList(records)
    const lookups = doneCheckCollaboratorLookups({ prs, issues: [], automation: looked.list, policyOf: () => policy, now })

    expect(picks.map((p) => p.number)).toEqual(Array.from({ length: GREEN }, (_, i) => i + 1))
    expect(records).toHaveLength(5000)
    expect(lookups).toEqual([])
    expect(picked.reads()).toBeLessThanOrEqual(records.length)
    expect(looked.reads()).toBeLessThanOrEqual(records.length)
  })
})

// docketship#4926: the 2026-11-30 record spent 341 ms of its 15 s profile in `reconcileArchives`' own body, 200 of its 227 ticks in two inlined helpers: `lastActivityAt`, which spread, mapped and
// parsed every message of every settled, unarchived thread before the settle rule was checked, and `launchedByDocketship`, which walked the whole launch list (copied each pass) for each candidate.
// `parked` was asked before the thread's own quiet checks. On an unchanged world, a pass now reads no message and no launch record, and asks `parked` only about a thread that is otherwise quiet.
describe('hub-resource: the archive reconcile reads an unchanged thread once (#4926)', () => {
  const MESSAGES = 40
  const GROUP = 1_000
  const settledAt = iso(-30 * MIN)

  it('reads no message `createdAt` and no launch record on the second of two passes over 3,000 settled threads and 4,000 launches, and archives the quiet thread once its story reads unparked', async () => {
    let createdAtReads = 0
    const counted = (m: ReturnType<typeof message>) => new Proxy(m, {
      get(target, prop, receiver) {
        if (prop === 'createdAt') createdAtReads += 1
        return Reflect.get(target, prop, receiver) as unknown
      },
    })
    const messagesOf = (id: string, last: string) => Array.from({ length: MESSAGES }, (_, i) => counted(message(`${id}-m${i}`, i === MESSAGES - 1 ? last : 'working.', { createdAt: iso(-60 * MIN + i * 1000) })))
    type Kind = 'hand-rule' | 'hand-started' | 'asking' | 'quiet'
    const kinds: Kind[] = [...Array<Kind>(GROUP).fill('hand-rule'), ...Array<Kind>(GROUP).fill('hand-started'), ...Array<Kind>(GROUP - 1).fill('asking'), 'quiet']
    const ids = kinds.map((_, i) => threadIdFor(`story:acme/app#${i + 1}`, `u${i}`))
    const quietId = ids[ids.length - 1] as string
    const threads = kinds.map((kind, i) => thread({ threadId: ids[i] as string, settledAt, messages: messagesOf(ids[i] as string, kind === 'asking' ? 'Should Claude merge the PR?' : 'done.\nYOU CAN SETTLE THIS ISSUE NOW.') }))
    const automation: AutomationRecord[] = kinds.map((kind, i) => ({ threadId: ids[i] as string, rule: kind === 'hand-rule' ? 'settle-hand' : 'settle-on-done', key: null, value: null, at: settledAt, status: 'sent', commandId: `s${i}` }) as AutomationRecord)
    const launchOf = (threadId: string, n: number): LaunchRecord => ({ threadId, subjectKey: `story:acme/app#${n}`, kind: 'start', commandId: null, attempts: 1, branch: null, createdAt: iso(-90 * MIN), attemptedAt: iso(-90 * MIN), sentAt: iso(-90 * MIN), step: 'thread', errorCode: null, errorText: null, dismissedAt: null })
    // Every thread but the hand-started ones has its launch record, among 2,000 launches of threads T3 no longer lists.
    const launched = kinds.flatMap((kind, i) => (kind === 'hand-started' ? [] : [launchOf(ids[i] as string, i + 1)]))
    const launches = countedList([...Array.from({ length: 4_000 - launched.length }, (_, i) => launchOf(`gone-${i}`, 10_000 + i)), ...launched])
    const ledger: LedgerSnapshot = { launches: launches.list, adopted: {}, snoozes: [], automation }
    const askedParked: string[] = []
    let unparked = false
    const commands: string[] = []
    const runner = createSettleRunner({
      sources: {
        github: () => ({ issues: [], prs: [], envs: [], problem: null }),
        threads: () => threads,
        ledger: () => ledger,
        policy: () => ({ repos: {} }),
        rowFeed: { take: async () => ({ seed: false, subjects: new Set() }), settle: async () => undefined, rowOf: () => undefined },
      },
      holds: async () => true,
      threads: { command: async (threadId, verb) => (commands.push(`${verb}:${threadId}`), { archived: true }) },
      automation: { record: async () => undefined, mark: async () => undefined },
      parked: async (threadId) => (askedParked.push(threadId), unparked ? false : undefined),
      newId: () => 'x',
      now: () => new Date(T0),
    })

    expect((await runner.pass()).archived).toEqual([])
    const firstPass = { createdAt: createdAtReads, launches: launches.reads() }
    createdAtReads = 0
    unparked = true
    const second = await runner.pass()

    expect(second.archived).toEqual([quietId])
    expect(commands).toEqual([`settle:${quietId}`])
    // The first pass reads them, so the counters do count what the reconcile reads.
    expect(firstPass.createdAt).toBeGreaterThan(0)
    expect(firstPass.launches).toBeGreaterThan(0)
    expect(createdAtReads).toBe(0)
    expect(launches.reads() - firstPass.launches).toBe(0)
    expect(new Set(askedParked)).toEqual(new Set([quietId]))
  })
})

describe('hub-resource: a PR delivery and a read-back parse only the PR they change (#4935)', () => {
  const REPO = 'acme/app'
  const STORED = 2000
  const HANDFUL = 5
  const shaOf = (number: number): string => number.toString(16).padStart(40, '0')
  const openPr = (number: number, over: Partial<OpenPr> = {}): OpenPr => ({
    number,
    title: `PR ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    isDraft: false,
    mergeable: 'MERGEABLE',
    baseRef: 'develop',
    headRef: `story/${number}`,
    headSha: shaOf(number),
    labels: [],
    closingIssues: [],
    checks: 'success',
    createdAt: '2026-11-27T11:00:00Z',
    body: '',
    reviewDecision: null,
    files: [`src/file-${number}.ts`],
    filesTruncated: false,
    ...over,
  })

  /** A hub over a store that counts the stored PR records it hands out; the store parses each record it returns. */
  async function prRig() {
    const inner = createMemoryStateStore()
    let parsed = 0
    const counted = (set: string, records: Record<string, unknown>): Record<string, unknown> => {
      if (set.endsWith(':prs')) parsed += Object.keys(records).length
      return records
    }
    const store: StateStore = { ...inner, getRecords: async (set, ids) => counted(set, await inner.getRecords(set, ids)), getAllRecords: async (set) => counted(set, await inner.getAllRecords(set)) }
    const prs = Array.from({ length: STORED }, (_, i) => openPrToMirror(openPr(i + 1)))
    await createStateStoreMirrorStore({ store }).savePrs(REPO, prs, prs.map((p) => p.number), [])
    const held: OpenPr[][] = []
    const answers = new Map<number, OpenPr | null>()
    const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_token', cachedTokenFor: () => null }
    const github = createHubGithub({
      store,
      gh: { run: async () => ({ stdout: '{}', stderr: '' }) },
      broker,
      repos: [REPO],
      readPr: async (_repo, work, number) => {
        held.push(work.work.prs)
        const answer = answers.get(number)
        const others = work.work.prs.filter((p) => p.number !== number)
        return { ...work, work: { ...work.work, prs: answer == null ? others : [...others, answer] } }
      },
    })
    const stored = async (number: number) => (await inner.getRecords('gh:acme/app:prs', [String(number)]))[String(number)] as MirrorPr | undefined
    const deliver = (event: string, state: unknown) => github.applyDelivery({ type: 'delivery', id: `d-${event}`, repo: REPO, event, state })
    return { github, deliver, stored, held, answers, parsed: () => parsed, reset: () => (parsed = 0) }
  }

  const payload = (number: number, over: { title?: string; sha?: string } = {}) => ({
    number,
    title: over.title ?? `PR ${number}`,
    state: 'open',
    draft: false,
    merged: false,
    head: { sha: over.sha ?? shaOf(number), ref: `story/${number}` },
    base: { ref: 'develop' },
    updated_at: '2026-11-27T12:00:00Z',
    labels: [],
  })

  it('applies one pull_request delivery and one readBack over 2,000 stored PRs with a handful of parses', async () => {
    const r = await prRig()
    r.reset()

    expect(await r.deliver('pull_request', { action: 'edited', pull_request: payload(1000, { title: 'edited title' }) })).toEqual({ applied: true, backfilled: false })
    r.answers.set(1500, openPr(1500, { checks: 'failure' }))
    expect(await r.github.readBack(REPO, [{ kind: 'pr', number: 1500 }])).toEqual({ failed: [] })

    expect(r.parsed()).toBeLessThanOrEqual(HANDFUL)
    const edited = await r.stored(1000)
    expect(edited?.title).toBe('edited title')
    // The delivery kept the held fields the payload does not carry.
    expect(edited?.ext?.files).toEqual(['src/file-1000.ts'])
    expect((await r.stored(1500))?.checks).toBe('failure')
    // The read got the held copy of its own PR.
    expect(r.held.map((prs) => prs.map((p) => [p.number, p.files]))).toEqual([[[1500, ['src/file-1500.ts']]]])
  })

  it('removes a PR a readBack no longer finds open, and appends nothing for a closed delivery of a PR it does not hold', async () => {
    const r = await prRig()
    r.reset()
    r.answers.set(7, null)

    expect(await r.github.readBack(REPO, [{ kind: 'pr', number: 7 }])).toEqual({ failed: [] })
    expect(await r.deliver('pull_request', { action: 'closed', pull_request: { ...payload(9000), state: 'closed' } })).toEqual({ applied: true, backfilled: false })

    expect(await r.stored(7)).toBeUndefined()
    expect((await r.stored(8))?.title).toBe('PR 8')
    expect(r.parsed()).toBeLessThanOrEqual(HANDFUL)
  })

  it('applies a check_run that names its PR with a handful of parses', async () => {
    const r = await prRig()
    r.reset()

    await r.deliver('check_run', { action: 'completed', check_run: { head_sha: shaOf(1200), status: 'completed', conclusion: 'failure', pull_requests: [{ number: 1200 }] } })

    expect((await r.stored(1200))?.checks).toBe('failure')
    expect(r.parsed()).toBeLessThanOrEqual(HANDFUL)
  })

  it('finds a PR by head SHA with one whole read, then a handful of parses, through a push that moves the head', async () => {
    const r = await prRig()
    const status = (sha: string, state: string) => r.deliver('status', { sha, state, context: 'ci' })
    await status(shaOf(1100), 'failure')
    expect((await r.stored(1100))?.checks).toBe('failure')
    r.reset()

    await status(shaOf(1300), 'failure')
    const pushed = 'f'.repeat(40)
    await r.deliver('pull_request', { action: 'synchronize', pull_request: payload(1300, { sha: pushed }) })
    await status(pushed, 'failure')
    // A check_suite with no PR number is placed by its SHA too.
    await r.deliver('check_suite', { action: 'completed', check_suite: { head_sha: shaOf(1400), status: 'completed', conclusion: 'failure', pull_requests: [] } })

    expect((await r.stored(1300))?.checks).toBe('failure')
    expect((await r.stored(1400))?.checks).toBe('failure')
    expect(r.parsed()).toBeLessThanOrEqual(HANDFUL * 2)
  })
})

// docketship#5291: `readIssueBack` listed and parsed every stored issue to find one, and a delivery that needs a gap read parsed them all again to take the newest `updatedAt` as the read's cursor.
// The records the backfill's own full read parses are left out of the count (the story's Won't): the backfill runs once per refresh.
describe('hub-resource: an issue read-back and a gap-read cursor parse a handful of issues (#5291)', () => {
  const REPO = 'acme/app'
  const STORED = 2000
  const HANDFUL = 5
  /** Issue `number` was last updated `number` minutes after the epoch hour, so the newest stored issue is the highest number. */
  const updatedAtOf = (number: number): string => new Date(Date.UTC(2026, 10, 1, 0, number)).toISOString().replace('.000Z', 'Z')
  const storedIssue = (number: number): MirrorIssue => ({ number, title: `Issue ${number}`, state: 'open', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt: updatedAtOf(number), labels: [], comments: [] })
  const graphIssue = (number: number, updatedAt: string, title: string): GraphIssue => ({
    number, title, state: 'OPEN', stateReason: null, body: '', url: `https://github.com/${REPO}/issues/${number}`, updatedAt, createdAt: '2026-11-01T00:00:00Z', labels: [], labelColors: {},
    parent: null, blockedBy: { total: 0, nodes: [] }, comments: [], prs: [],
  })

  async function issueRig() {
    const inner = createMemoryStateStore()
    let parsed = 0
    const counted = (set: string, records: Record<string, unknown>): Record<string, unknown> => {
      if (set.endsWith(':issues') && !(new Error().stack ?? '').includes('github-mirror/backfill.')) parsed += Object.keys(records).length
      return records
    }
    const store: StateStore = { ...inner, getRecords: async (set, ids) => counted(set, await inner.getRecords(set, ids)), getAllRecords: async (set) => counted(set, await inner.getAllRecords(set)) }
    const issues = Array.from({ length: STORED }, (_, i) => storedIssue(i + 1))
    const seed = createStateStoreMirrorStore({ store })
    await seed.saveIssues(REPO, issues, issues.map((i) => i.number), [])
    await seed.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const runs: string[] = []
    const goneNumbers = new Set<number>()
    const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_token', cachedTokenFor: () => null }
    const github = createHubGithub({
      store,
      gh: { run: async (args) => { runs.push(args.join(' ')); return { stdout: (args.at(-1) ?? '').includes('/issues?since=') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '{}', stderr: '' } } },
      broker,
      repos: [REPO],
      now: () => 1_000_000,
      cooldownMs: 0,
      readGraph: async (repo): Promise<FetchResult> => ({ graph: { repo, defaultBranch: 'develop', issues: issues.map((i) => graphIssue(i.number, i.updatedAt, i.title)) }, cost: { total: 1, requests: 1, remaining: 4999 } }),
      readWork: async (repo): Promise<RepoWorkHeld> => ({ work: { repo, defaultBranch: 'develop', prs: [], branches: [] }, pullsEtag: null, checkEtags: {} }),
      readIssue: async (_repo, number): Promise<IssueRead> => (goneNumbers.has(number) ? { kind: 'gone' } : { kind: 'issue', issue: graphIssue(number, '2026-12-05T00:00:00Z', `Issue ${number}, read back`) }),
    })
    const stored = async (number: number) => (await inner.getRecords('gh:acme/app:issues', [String(number)]))[String(number)] as MirrorIssue | undefined
    return { github, stored, runs, goneNumbers, parsed: () => parsed, reset: () => (parsed = 0) }
  }

  const opened = (number: number, updatedAt: string) => ({
    type: 'delivery', id: `d-${number}`, repo: REPO, event: 'issues',
    state: { action: 'opened', issue: { number, title: 'New', state: 'open', html_url: `https://github.com/${REPO}/issues/${number}`, updated_at: updatedAt } },
  })

  it('applies one issue readBack and one delivery that needs a gap read over 2,000 stored issues with a handful of parses', async () => {
    const r = await issueRig()
    // The hub's first snapshot build reads every issue once; later reads and deliveries do not.
    expect((await r.github.snapshotRead.issues(REPO)).length).toBe(STORED)
    r.reset()

    expect(await r.github.readBack(REPO, [{ kind: 'issue', number: 1500 }])).toEqual({ failed: [] })
    expect(await r.github.applyDelivery(opened(2001, '2026-12-10T00:00:00Z'))).toMatchObject({ applied: true })

    expect(r.parsed()).toBeLessThanOrEqual(HANDFUL)
    expect((await r.stored(1500))?.title).toBe('Issue 1500, read back')
    expect((await r.stored(1499))?.title).toBe('Issue 1499')
    expect((await r.stored(2001))?.title).toBe('New')
    // The gap read starts at the newest time the mirror held before the delivery: the read-back wrote issue 1500 at 2026-12-05, which is newer than every seeded issue, and the delivery's own issue 2001 (2026-12-10) is left out.
    const since = r.runs.filter((run) => run.includes('/issues?since='))
    expect(since).toHaveLength(1)
    expect(since[0]).toContain(`since=${encodeURIComponent('2026-12-05T00:00:00Z')}`)
  })

  it('removes an issue a readBack no longer finds as an issue, and leaves the other 1,999', async () => {
    const r = await issueRig()
    r.goneNumbers.add(7)
    r.reset()

    expect(await r.github.readBack(REPO, [{ kind: 'issue', number: 7 }])).toEqual({ failed: [] })

    expect(await r.stored(7)).toBeUndefined()
    expect((await r.stored(8))?.title).toBe('Issue 8')
    expect(r.parsed()).toBeLessThanOrEqual(HANDFUL)
  })
})

// docketship#4957: a snapshot build after one PR write listed and decoded every stored PR of the repo (`listRepo` parses each row's JSON, then `workFromMirror` validates each `ext`). The build now reads the PRs
// a store write moved since the last build (`prsMovedSince`, `pr`) and keeps every other PR object. The first build after a hub start still reads them all.
describe('hub-resource: a snapshot build after one PR write decodes that PR alone (#4957)', () => {
  const REPO_NAME = 'Acme/App'
  const STORE_REPO = REPO_NAME.toLowerCase()
  const AT = new Date('2026-11-30T05:00:00Z')
  const storedPr = (number: number, change: Partial<MirrorPr> = {}): MirrorPr => ({
    number,
    title: `PR ${number}`,
    state: 'open',
    draft: false,
    headSha: `sha${number}`,
    headRef: `story/${number}`,
    baseRef: 'develop',
    updatedAt: '2026-11-29T09:00:00Z',
    labels: [],
    checks: 'pending',
    body: `Closes #${number}`,
    ...change,
  })

  it('drops a removed PR and adds a new one reading those two records alone, and matches a fresh hub', async () => {
    const state = createMemoryStateStore()
    await createStateStoreMirrorStore({ store: state }).saveMeta(REPO_NAME, { repo: REPO_NAME, defaultBranch: 'develop', etag: null })
    const hubStore = openHubStore({ path: ':memory:' })
    try {
      hubStore.upsert('prs', Array.from({ length: 40 }, (_, i) => ({ repo: STORE_REPO, number: i + 1, data: storedPr(i + 1) })))
      const hub = createHubGithub({ store: state, repos: [REPO_NAME], hubStore, })
      await readGithubSnapshot(hub, {}, AT)

      hubStore.remove('prs', [{ repo: STORE_REPO, number: 7 }])
      hubStore.upsert('prs', [{ repo: STORE_REPO, number: 41, data: storedPr(41) }])
      const after = await readGithubSnapshot(hub, {}, AT)
      expect(after.github.prs.map((p) => p.number)).toEqual([...Array.from({ length: 40 }, (_, i) => i + 1).filter((n) => n !== 7), 41])
      expect((await readGithubSnapshot(createHubGithub({ store: state, repos: [REPO_NAME], hubStore, }), {}, AT)).github).toEqual(after.github)
    } finally {
      hubStore.close()
    }
  })

  it('decodes at most 5 PR records for the second build over a repo of 2,000 stored PRs, and the changed PR reads its new state', async () => {
    const state = createMemoryStateStore()
    await createStateStoreMirrorStore({ store: state }).saveMeta(REPO_NAME, { repo: REPO_NAME, defaultBranch: 'develop', etag: null })
    const hubStore = openHubStore({ path: ':memory:' })
    try {
      hubStore.upsert('prs', Array.from({ length: 2000 }, (_, i) => ({ repo: STORE_REPO, number: i + 1, data: storedPr(i + 1) })))
      let decoded = 0
      const list = hubStore.listRepo.bind(hubStore)
      hubStore.listRepo = (kind, repo) => {
        const rows = list(kind, repo)
        if (kind === 'prs') decoded += rows.length
        return rows
      }
      const item = hubStore.repoItem.bind(hubStore)
      hubStore.repoItem = (kind, repo, number) => {
        const row = item(kind, repo, number)
        if (kind === 'prs' && row !== undefined) decoded += 1
        return row
      }
      const hub = createHubGithub({ store: state, repos: [REPO_NAME], hubStore, })

      const first = await readGithubSnapshot(hub, {}, AT)
      expect(first.github.prs).toHaveLength(2000)
      expect(decoded).toBeGreaterThanOrEqual(2000)

      decoded = 0
      hubStore.upsert('prs', [{ repo: STORE_REPO, number: 1234, data: storedPr(1234, { title: 'PR 1234, renamed', headSha: 'sha1234-next' }) }])
      const second = await readGithubSnapshot(hub, {}, AT)
      expect(decoded).toBeLessThanOrEqual(5)
      expect(second.github.prs).toHaveLength(2000)
      expect(second.github.prs.find((p) => p.number === 1234)?.title).toBe('PR 1234, renamed')
      expect(second.github.prs.find((p) => p.number === 1234)?.headSha).toBe('sha1234-next')
      expect(second.github.prs.find((p) => p.number === 7)).toEqual(first.github.prs.find((p) => p.number === 7))

      const fresh = await readGithubSnapshot(createHubGithub({ store: state, repos: [REPO_NAME], hubStore, }), {}, AT)
      expect(second.github).toEqual(fresh.github)
    } finally {
      hubStore.close()
    }
  })
})

// docketship#5277: the 2026-12-03 records spent their CPU under `readStore > readSet > storedRecords > listLedger`, with `decoded`, `digestOf` and garbage collection behind it. The live hub held 37,052
// `automation:` ledger rows, and each automation write relisted, decoded, parsed and hashed all of them. A refresh now patches the held sets from the `ledger` change pages it already reads.
describe('hub-resource: a ledger refresh reads only the ledger rows that moved (#5277)', () => {
  const LAUNCH = { threadId: 'thr-1', subjectKey: 'story:Acme/App#7', kind: 'start', createdAt: '2026-11-10T09:00:00.000Z', attempts: 1, attemptedAt: '2026-11-10T09:00:00.000Z', errorCode: null, errorText: null, dismissedAt: null, owner: 'bridge:host-b' }
  const nudge = (n: number, extra: Record<string, unknown> = {}) => ({ threadId: `story-acme-app-${n}-abc`, rule: 'nudge', key: `m-${n}`, value: null, at: `2026-11-10T09:${String(n % 60).padStart(2, '0')}:00.000Z`, status: 'sent', commandId: `cmd-${n}`, ...extra })

  it('patches the held launch and automation sets from the moved rows, with no relist', async () => {
    const hubStore: HubStore = openHubStore({ path: ':memory:' })
    const calls = { listLedger: 0, ledgerRecord: 0 }
    const counting: HubStore = new Proxy(hubStore, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop)
        if ((prop !== 'listLedger' && prop !== 'ledgerRecord') || typeof value !== 'function') return value
        return (arg: string) => {
          calls[prop] += 1
          return (value as (arg: string) => unknown).call(target, arg)
        }
      },
    })
    const item = (set: 'launch' | 'automation', id: string, value: unknown) => {
      const built = ledgerItem(set, id, value)
      if (built === undefined) throw new Error(`fixture ${set}:${id} fails its schema`)
      return built
    }
    try {
      hubStore.upsert('ledger', [item('launch', 'story:Acme/App#7', LAUNCH), ...Array.from({ length: 5000 }, (_, n) => item('automation', `cmd-${n}`, nudge(n)))])
      const ledger = createHubLedger({ shared: readOnlyView(createMemoryStateStore()), reported: () => [], reportedVersion: () => 0, warn: () => undefined, stored: counting, timers: { random: () => 0.5, schedule: () => () => undefined } })
      await ledger.refresh()
      expect(ledger.ledger().automation).toHaveLength(5000)
      calls.listLedger = 0
      calls.ledgerRecord = 0
      const before = ledger.version()

      hubStore.upsert('ledger', [item('automation', 'cmd-new', nudge(5001, { commandId: 'cmd-new' })), item('automation', 'cmd-10', nudge(10, { status: 'dropped' })), item('launch', 'story:Acme/App#8', { ...LAUNCH, threadId: 'thr-2', subjectKey: 'story:Acme/App#8' })])
      hubStore.remove('ledger', [{ id: 'automation:cmd-20' }])
      await ledger.refresh()

      expect(calls.listLedger).toBe(0)
      expect(calls.ledgerRecord).toBeLessThanOrEqual(4)
      expect(ledger.version()).not.toBe(before)
      const automation = ledger.ledger().automation
      expect(automation).toHaveLength(5000)
      expect(automation.find((r) => r.commandId === 'cmd-new')?.key).toBe('m-5001')
      expect(automation.find((r) => r.commandId === 'cmd-10')?.status).toBe('dropped')
      expect(automation.some((r) => r.commandId === 'cmd-20')).toBe(false)
      expect(ledger.ledger().foreign?.map((l) => l.threadId).sort()).toEqual(['thr-1', 'thr-2'])

      const after = ledger.version()
      hubStore.upsert('ledger', [item('automation', 'cmd-11', nudge(11))])
      await ledger.refresh()
      expect(ledger.version()).toBe(after)
      expect(calls.listLedger).toBe(0)
    } finally {
      hubStore.close()
    }
  })
})

// docketship#197: the 2026-12-14 record (126% CPU over 5 minutes on a hub holding 24,383 threads) spent 3,444 ms of its 15 s profile in garbage collection and four paths each compute repeated:
// `stampOf > readDevelopEpicPrefixes > findGitDir` (586 ms) walked from spend-master's missing clone dir to `/`, building an ENOENT error at each level; `scanFixes > mergeHoldListHolds > fnmatchRegex`
// (678 ms) compiled each hold glob once per changed file; `indexFor > threadsBySubjectOf` (1,089 ms) parsed every thread's id and `createdAt` again for each new thread array; and `pickKey` (812 ms)
// serialized and hashed each card's recommendation read, thread message and PR body included, three times per compute. Each is now built once per input.
describe('hub-resource: the rows compute reads each git dir, glob, thread and card read once (#197)', () => {
  it('reads a missing checkout and a repo with no packed-refs with no ENOENT error built', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heal-197-'))
    try {
      const repo = path.join(root, 'repo')
      const sha = 'a'.repeat(40)
      fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true })
      fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/develop\n')
      fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'develop'), `${sha}\n`)
      const missing = path.join(root, 'clones', 'spend-master')
      const real = fs.statSync.bind(fs)
      let thrown = 0
      const spy = vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
        try {
          return real(file, options)
        } catch (error) {
          thrown += 1
          throw error
        }
      }) as typeof fs.statSync)
      try {
        for (let i = 0; i < 50; i++) {
          expect(readFirstRef(missing, ['refs/remotes/origin/develop', 'refs/heads/develop'])).toBeNull()
          expect(readFirstRef(repo, ['refs/remotes/origin/develop', 'refs/heads/develop'])).toBe(sha)
        }
      } finally {
        spy.mockRestore()
      }
      expect(thrown).toBe(0)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('compiles each merge-hold glob and pattern once over 300 PRs of 40 files each', () => {
    const Real = globalThis.RegExp
    let built = 0
    globalThis.RegExp = new Proxy(Real, { construct(target, args: [string | RegExp, string?]) { built += 1; return Reflect.construct(target, args) as object } })
    const mergeHold = { hold: ['migration', 'auth/'], holdPaths: ['db/**/*.sql', 'infra/*', 'src/auth/**'], labels: [] }
    let held = 0
    try {
      for (let n = 1; n <= 300; n++) {
        const files = Array.from({ length: 40 }, (_, i) => (n === 7 && i === 39 ? 'db/migrations/0001.sql' : `src/feature-${n}/file-${i}.ts`))
        held += mergeHoldListHolds(prSnapshot('acme/app', n, { files }), mergeHold, []).length
      }
    } finally {
      globalThis.RegExp = Real
    }
    expect(held).toBe(1)
    expect(built).toBeLessThanOrEqual(mergeHold.hold.length + mergeHold.holdPaths.length)
  })

  it('reads each thread id and createdAt once across snapshot arrays that hold the same thread facts', () => {
    const SUBJECTS = 200
    const PER = 10
    const reads = { threadId: 0, createdAt: 0 }
    const built: ThreadFacts[] = []
    for (let n = 1; n <= SUBJECTS; n++) {
      for (let j = 0; j < PER; j++) {
        const at = new Date(Date.parse('2026-12-13T00:00:00.000Z') + j * 60_000).toISOString()
        const thread = threadFacts(threadIdFor(`pr:acme/app#${n}`, `uuid-${n}-${j}`), { createdAt: at, runs: [{ status: 'completed', ordinal: 1, requestedAt: at, runId: `run-${n}-${j}` }], messages: [] })
        built.push(new Proxy(thread, { get(target, prop, receiver) { if (prop === 'threadId' || prop === 'createdAt') reads[prop] += 1; return Reflect.get(target, prop, receiver) as unknown } }))
      }
    }
    const recordsOf: FixRecordsOf = (key) => [{ threadId: key, rule: 'fix', key: 'sha1', value: null, at: '2026-12-13T00:05:00.000Z', status: 'sent' } as AutomationRecord]
    const notesOf = (threads: readonly ThreadFacts[]): string[] => {
      const endings = fixEndings(threads, recordsOf)
      return Array.from({ length: SUBJECTS }, (_, i) => endings.note(`pr:acme/app#${i + 1}`, 'sha1'))
    }

    const first = notesOf([...built].reverse())
    const afterFirst = { ...reads }
    // Each compute maps the held threads to a new array; the thread facts of an unchanged thread are the same objects.
    const second = notesOf([...built].reverse())

    expect(second).toEqual(first)
    expect(first[0]).not.toBe('Fix thread is not listed in T3')
    expect(reads.threadId - afterFirst.threadId).toBeLessThanOrEqual(SUBJECTS)
    expect(reads.createdAt - afterFirst.createdAt).toBe(0)
  })

  it('serializes each card read once across sync, pick and insight lookups', async () => {
    const CARDS = 300
    let serialized = 0
    const reads = Array.from({ length: CARDS }, (_, i) => {
      const read = { question: `Merge PR #${i}?`, why: 'checks are green', options: [{ op: 'merge', label: 'Merge', outcome: 'merges' }], thread: 'x'.repeat(4000), prBody: 'y'.repeat(4000) }
      return new Proxy(read, { get(target, prop, receiver) { if (prop === 'toJSON') serialized += 1; return Reflect.get(target, prop, receiver) as unknown } })
    })
    const cards = reads.map((read, i) => ({ key: `pr:acme/app#${i}`, presentation: { section: 'needs-you', decision: { recommendationRead: read } } }) as unknown as Pick<Row, 'key' | 'presentation'>)
    const pick = createRecommendationPick({ call: () => new Promise(() => undefined), now: () => 0, warn: () => undefined })

    pick.sync(cards)
    for (const read of reads) {
      expect(pick.get(read as never)).toBeUndefined()
      expect(pick.insight(read as never)).toBeUndefined()
    }
    pick.sync(cards)

    expect(serialized).toBeLessThanOrEqual(CARDS)
  })
})

// docketship#265: the 2026-12-15 and 2026-12-16 records (129% CPU over 5 minutes) came from a hub whose main thread was idle 0.6 s of a 600 s profile: its rows compute ran back to back, each one
// about 5 s with GC, the next one starting about 350 ms after the last ended. The row-log observer derives at most once a second counted from the start of its last derive, and `observe()` forced a
// compute past `minRecomputeMs`, so while change signals kept coming a compute longer than a second started again as soon as it ended. The hub now rests after each compute for
// `LIVE_COMPUTE_REST_RATIO` times the length of that compute before an unforced one (the observer's, the live feed's) may start, so the compute holds at most one part in `1 + ratio` of the main thread.
describe('hub-resource: the rows compute rests in proportion to its own length while change signals never stop (#265)', () => {
  const COMPUTE_MS = 2_000
  const WAKE_EVERY_MS = 200
  const RUN_MS = 6 * MIN

  let observed = 0
  const countingRowLog: RowLogWrites = {
    recordAttempt: async () => undefined,
    observeCore: () => void (observed += 1),
    recordAutomation: () => undefined,
    noteCause: () => undefined,
    recordCheck: () => undefined,
    notePress: () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
  }

  it('keeps a 2 s compute under a fifth of one core across 6 minutes of wakes every 200 ms, so the hub-resource sampler captures no profile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] })
    try {
      const bus = createWakeBus()
      let version = 0
      let busyMs = 0
      let computes = 0
      const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO] })
      const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
      const app = createHubApp({
        token: 'test-token',
        version: '1',
        github,
        link,
        liveWake: bus.subscribe,
        rows: {
          minRecomputeMs: LIVE_MIN_RECOMPUTE_MS,
          computeRestRatio: LIVE_COMPUTE_REST_RATIO,
          rowLog: countingRowLog,
          incremental: {
            version: () => version,
            // The derive the live profile timed: 2 s of the main thread per compute.
            derived: async () => {
              computes += 1
              await new Promise((resolve) => setTimeout(resolve, COMPUTE_MS))
              busyMs += COMPUTE_MS
              return { rows: [], nextChangeAt: null }
            },
          },
        },
      })
      const heal = await healRig()
      let profiles = 0
      const resource = createHubResource({
        probe: {
          sample: () => ({ at: performance.now(), cpuMicros: busyMs * 1000, heapUsed: 10 * MB, heapLimit: CAP }),
          profile: async () => {
            profiles += 1
            return { file: '/state/heal/cpu-265.cpuprofile', top: [{ name: 'compute (rows-service.ts:510)', selfMs: 7_000 }] }
          },
          heapSnapshot: async () => ({ file: '/state/heal/heap-265.heapsnapshot' }),
        },
        heal: heal.heal,
        random: () => 0.5,
        schedule: (run, delayMs) => {
          const timer = setTimeout(run, delayMs)
          return () => clearTimeout(timer)
        },
        exit: () => undefined,
        log: () => undefined,
      })
      // The first read derives; every wake after it moves the incremental version, as a thread message or a delivery does on the live hub.
      void app.service('api/rows').find({})
      const wakes = setInterval(() => {
        version += 1
        bus.wake()
      }, WAKE_EVERY_MS)
      resource.start()
      try {
        await vi.advanceTimersByTimeAsync(RUN_MS)
      } finally {
        clearInterval(wakes)
        resource.stop()
      }
      // The rows still move with no page read after the first: a compute runs at least every 10 s, and the row log observes each one (STL-12).
      expect(computes).toBeGreaterThanOrEqual(RUN_MS / 10_000)
      expect(observed).toBe(computes)
      expect(busyMs / RUN_MS).toBeLessThan(0.2 + COMPUTE_MS / RUN_MS)
      expect(profiles).toBe(0)
      expect(await heal.heals('hub-resource')).toEqual([])
      await app.teardown()
    } finally {
      vi.useRealTimers()
    }
  })
})

// docketship#296: the 2026-12-17 and 2026-12-18 records (cpu 127% and 125%) came from a hub whose main thread was busy 99% of one core, with `compute` holding 67 s of a 120 s profile. The stack
// `compute > sync > apply > onChange > recomputeForAnswer` showed the stale checker calling `onChange` for an answer it already held on every sync, so each compute forced the next one past the #265 rest.
describe('hub-resource: a held stale-checker answer forces no rows compute (#296)', () => {
  const COMPUTE_MS = 2_000
  const RUN_MS = 6 * MIN
  const STALE_REPO = 'acme/app'
  const red: MirrorPr = {
    number: 91, title: 'feat: pr 91', state: 'open', draft: false, headSha: 'b'.repeat(40), headRef: 'feature/pr-91', baseRef: 'develop', updatedAt: '2026-11-06T11:00:00Z', labels: [], checks: 'failure',
    ext: {
      url: `https://github.com/${STALE_REPO}/pull/91`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false,
      checksAt: '2026-11-06T10:00:00Z', failingCheckContexts: [{ name: 'hygiene', conclusion: 'FAILURE', state: null }],
    },
  }

  it('runs a 2 s compute no more than the rest allows across 6 minutes with one red PR whose workflow changed after its check, so the hub-resource sampler captures no profile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] })
    vi.setSystemTime(new Date('2026-11-06T12:00:00Z'))
    try {
      const state = createMemoryStateStore()
      const mirror = createStateStoreMirrorStore({ store: state })
      await mirror.saveMeta(STALE_REPO, { repo: STALE_REPO, defaultBranch: 'develop', etag: null })
      await mirror.saveIssues(STALE_REPO, [], [], [])
      await mirror.savePrs(STALE_REPO, [red], [red.number], [])
      const github = createHubGithub({ store: state, repos: [STALE_REPO] })
      const link = createAgentLink({ store: createMemoryThreadStore(), timeoutMs: 1000, log: () => undefined, newId: () => 'req' })
      const policy = { repos: { [STALE_REPO]: { ...DEFAULT_REPO_POLICY, risk: 'some' as const } } }
      const bus = createWakeBus()
      let version = 0
      let busyMs = 0
      let computes = 0
      let reads = 0
      const app = createHubApp({
        token: 'test-token',
        version: '1',
        github,
        link,
        liveWake: bus.subscribe,
        rows: {
          policy: () => policy,
          minRecomputeMs: LIVE_MIN_RECOMPUTE_MS,
          computeRestRatio: LIVE_COMPUTE_REST_RATIO,
          // The live hub's row log observes each compute (STL-12), so a change derives with no page read.
          rowLog: {
            recordAttempt: async () => undefined,
            observeCore: () => undefined,
            recordAutomation: () => undefined,
            noteCause: () => undefined,
            recordCheck: () => undefined,
            notePress: () => undefined,
            start: async () => undefined,
            stop: async () => undefined,
          },
          // The workflow on `develop` changed after the PR's failing check, so the card offers Re-run checks first.
          workflowChange: async () => {
            reads += 1
            return '2026-11-06T11:30:00Z'
          },
          incremental: {
            version: () => version,
            // The rows of the live mirror, after 2 s of the main thread per compute.
            derived: async () => {
              computes += 1
              await new Promise((resolve) => setTimeout(resolve, COMPUTE_MS))
              busyMs += COMPUTE_MS
              const { github: snapshot } = await readGithubSnapshot(github, {}, new Date())
              return deriveRows({ github: snapshot, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy }, new Date())
            },
          },
        },
      })
      const heal = await healRig()
      let profiles = 0
      const resource = createHubResource({
        probe: {
          sample: () => ({ at: performance.now(), cpuMicros: busyMs * 1000, heapUsed: 10 * MB, heapLimit: CAP }),
          profile: async () => {
            profiles += 1
            return { file: '/state/heal/cpu-296.cpuprofile', top: [{ name: 'compute (rows-service.ts:520)', selfMs: 6_000 }] }
          },
          heapSnapshot: async () => ({ file: '/state/heal/heap-296.heapsnapshot' }),
        },
        heal: heal.heal,
        random: () => 0.5,
        schedule: (run, delayMs) => {
          const timer = setTimeout(run, delayMs)
          return () => clearTimeout(timer)
        },
        exit: () => undefined,
        log: () => undefined,
      })
      // One page read derives. At 30 s one change moves the incremental version, as a thread message does on the live hub; nothing moves after it.
      void app.service('api/rows').find({})
      const change = setTimeout(() => {
        version += 1
        bus.wake()
      }, 30_000)
      resource.start()
      try {
        await vi.advanceTimersByTimeAsync(RUN_MS)
      } finally {
        clearTimeout(change)
        resource.stop()
      }
      // The first compute, the one the read's answer forces, and the one the 30 s change asks for.
      expect(computes).toBeGreaterThanOrEqual(2)
      expect(computes).toBeLessThanOrEqual(3)
      expect(busyMs / RUN_MS).toBeLessThan(0.2)
      expect(profiles).toBe(0)
      expect(await heal.heals('hub-resource')).toEqual([])
      // The read found the change once, and the card recommends Re-run checks.
      const page = app.service('api/rows').find({})
      await vi.advanceTimersByTimeAsync(COMPUTE_MS)
      const { data: rows } = (await page) as { data: Array<{ key: string; presentation: { decision?: { pick?: string } } }> }
      expect(reads).toBe(1)
      expect(rows.find((row) => row.key === `pr:${STALE_REPO}#91`)?.presentation.decision?.pick).toBe('rerun-checks')
      await app.teardown()
    } finally {
      vi.useRealTimers()
    }
  })
})
