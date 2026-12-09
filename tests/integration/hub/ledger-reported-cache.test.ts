// docketship#2821: `ledger()` merges the machines' reports with the shared ledger. A write to the shared set moves the merge, and the merge must not parse a report that did not change.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHubLedger, mergeLedger } from '../../../packages/hub/src/ledger-sync.ts'
import type { ReportedLedger, ReportedMachine } from '../../../packages/hub/src/agent-link.ts'
import { AutomationRecordSchema, LaunchRecordSchema, SnoozeRecordSchema } from '../../../src/core/model.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { dataHeapAfterGc } from '../../helpers/link-threads.js'

const launch = (threadId: string, kind = 'start') => ({
  threadId, subjectKey: `a/b#${threadId}`, kind, commandId: null, attempts: 1, branch: null,
  createdAt: '2026-11-10T00:00:00.000Z', attemptedAt: '2026-11-10T00:00:00.000Z', sentAt: null, step: 'thread', errorCode: null, errorText: null, dismissedAt: null,
})

const reportedLedger = (): ReportedLedger => ({
  launches: [launch('t1'), launch('t2', 'adopted'), { threadId: 'broken' }],
  adopted: { t9: 'a/b#9' },
  snoozes: [{ subjectKey: 'a/b#1', until: null, fingerprint: 'f' }, { subjectKey: 5 }],
  automation: [{ threadId: 't1', rule: 'wake', key: 'k', value: null, at: '2026-11-10T00:00:01.000Z', commandId: 'c1' }, { rule: 'nope' }],
})

const machineOf = (id: string): ReportedMachine => ({ machineId: id, registry: [], ledger: reportedLedger() })

afterEach(() => vi.restoreAllMocks())

describe('hub ledger merge over unchanged reports (docketship#2821)', () => {
  it('parses no reported record again after a shared write that leaves the reports unchanged, and returns what a fresh merge returns', async () => {
    const store = createMemoryStateStore()
    const machines = [machineOf('m1'), machineOf('m2')]
    const warnings: string[] = []
    const ledger = createHubLedger({ shared: store, reported: () => machines, reportedVersion: () => 1, warn: (message) => warnings.push(message) })
    await ledger.refresh()
    const first = ledger.ledger()
    expect(first.launches).toHaveLength(2)

    const launchParse = vi.spyOn(LaunchRecordSchema, 'safeParse')
    const snoozeParse = vi.spyOn(SnoozeRecordSchema, 'safeParse')
    const automationParse = vi.spyOn(AutomationRecordSchema, 'safeParse')
    const warned = warnings.length

    await store.putRecords('thread-records', { r1: { login: 'amy', threadId: 't7', subject: 'a/b#7' } })
    const before = ledger.version()
    await ledger.refresh()
    const second = ledger.ledger()

    expect(ledger.version()).not.toBe(before)
    expect(second).not.toBe(first)
    expect(launchParse).not.toHaveBeenCalled()
    expect(snoozeParse).not.toHaveBeenCalled()
    expect(automationParse).not.toHaveBeenCalled()
    expect(warnings).toHaveLength(warned)

    // A merge over copies of the reports (no object a cache could know) holds the same records in the same order.
    const fresh = mergeLedger(structuredClone(machines.map((m) => m.ledger as ReportedLedger)), { launches: [], snoozes: [], automation: [], threadRecords: new Map(), startQueue: [], adopted: {}, disabledRepos: [], autostartRepos: null, threadLimitPrefs: {} }, () => undefined)
    expect(second).toEqual(fresh)
  })

  it('parses a machine\'s report again when it sends a new one, and only that machine\'s', async () => {
    const store = createMemoryStateStore()
    let machines = [machineOf('m1'), machineOf('m2')]
    let version = 1
    const ledger = createHubLedger({ shared: store, reported: () => machines, reportedVersion: () => version, warn: () => undefined })
    await ledger.refresh()
    ledger.ledger()

    const launchParse = vi.spyOn(LaunchRecordSchema, 'safeParse')
    machines = [machines[0] as ReportedMachine, machineOf('m2')]
    version = 2
    ledger.ledger()
    // m2's three launch records (two valid, one invalid) parse again; m1's do not.
    expect(launchParse).toHaveBeenCalledTimes(3)
  })
})

// docketship#2935: a reported record that passes its schema unchanged is the record the merge keeps; the schema's copy of it (about 3 MB for the live hub's ledger records) is not held beside it.
describe('hub ledger merge over a large report (docketship#2935)', () => {
  it('holds the reported records once: a merge of 20,000 automation and 10,000 launch records retains under 1 MB beyond the report', () => {
    const report: ReportedLedger = {
      launches: Array.from({ length: 10_000 }, (_, i) => launch(`thread-${i}`)),
      adopted: {},
      snoozes: [],
      automation: Array.from({ length: 20_000 }, (_, i) => ({ threadId: `thread-${i}`, rule: 'wake', key: `k${i}`, value: null, at: '2026-11-10T00:00:01.000Z', commandId: `c${i}` })),
    }
    // docketship#4851: compiled code stays out of the sum. Run alone, this test compiles the merge's parsers inside the window, and a loaded machine can delay that compiling into it in a whole-file run.
    const before = dataHeapAfterGc()
    const merged = mergeLedger([report], undefined, () => undefined)
    const retained = dataHeapAfterGc() - before
    expect(merged.launches).toHaveLength(10_000)
    expect(merged.automation).toHaveLength(20_000)
    expect(merged.automation[19_999]).toEqual(report.automation[19_999])
    expect(retained).toBeLessThan(1_000_000)
  })
})
