import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRowCache, deriveRows } from '../../../src/core/derive.js'
import { DEFAULT_REPO_POLICY, type AutomationAction, type IssueFacts, type PrRef, type Row, type Sources, type ThreadFacts } from '../../../src/core/model.js'
import { threadIdFor } from '../../../src/core/work.js'
import { createLedger } from '../../../src/launch/ledger.js'
import { openSnapshotStore } from '../../../src/producer/runtime/storage.js'
import { readLedger } from '../../../packages/agent/src/source/ledger.js'
import { ARCHIVE_PENDING_MAX, causeParts, createRowLog, FIRST_LOOK_PER_CALL, optionIdOf, rowLogSubjectOf, rowLogText, type ActionAttempt, type Cause, type RowLog, type RowLogEntry } from '../../../packages/hub/src/rows/row-log.js'
import { ROW_LOG_AUTOMATION_SET, ROW_LOG_CAP, ROW_LOG_SNAPSHOT_SET, ROW_LOG_SUBJECT_SET, ROW_LOG_TRANSITION_SET } from '../../../packages/hub/src/rows/shared-row-log.js'
import { createNodeRowLogArchive, readRowLogArchive, type ArchivedEntry, type RowLogArchive } from '../../../packages/hub/src/rows/row-log-archive.js'
import { tmpDir } from '../../helpers/tmp.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import type { StateStore } from '../../../src/state/state-store.js'
import { MergeRefusedError } from '../../../src/github-writes/merge-pr.js'
import { mergeThenRecord, type Performed } from '../../../packages/hub/src/automation/github-effects.js'
import { issue as storyFixtureIssue, now as fixtureNow } from '../story-table/helpers.js'
import { epicIssue as epicFixtureIssue } from '../epic-table/helpers.js'

// #413 (reqts/row-status-log.md "Contract"): the log's core and automation layers, driven by a derive and one recorded attempt per due step. Story #315 deleted the served layer with OptionStore.
const REPO = 'acme/app'
const T0 = Date.parse('2026-10-09T12:00:00.000Z')
const STORY = `story:${REPO}#5`
const OPTION = `${REPO}#5`
const THREAD = threadIdFor(STORY, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const iso = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString()

const issue = (over: Partial<IssueFacts> = {}): IssueFacts => ({
  key: STORY, repo: REPO, number: 5, kind: 'story', title: 'Story 5', url: `https://github.com/${REPO}/issues/5`, state: 'open', stateReason: null,
  createdAt: iso(-10 * 86_400_000), updatedAt: iso(-3_600_000), closedAt: null, labels: [], marker: null, blockedBy: [], markerRefs: [],
  hasDoneWhen: true, lint: [], parked: [], questions: [], reviewItems: [], children: [], epic: null, dataFindings: [], closingPrs: [], ...over,
})

/**
 * The row log's driver: each `refresh()` derives the rows the way the hub's row feed does, hands them to `observeCore`, and records one attempt per `due` step.
 * A settle and a wake record what the hub's runners record for them; an auto-merge goes through the live `mergeThenRecord`, so its outcome and detail are the hub's.
 */
function harness(opts: { due?: AutomationAction[]; failSettle?: boolean; threads?: ThreadFacts[]; merge?: () => Promise<unknown> } = {}) {
  const db = openSnapshotStore(':memory:')
  const ledger = createLedger(db)
  const store = createMemoryStateStore()
  const log = createRowLog(store, () => iso(0))
  const state = { issues: [issue()], now: T0 }
  const cache = createRowCache()
  let n = 0
  const attempt = async (action: AutomationAction): Promise<Performed> => {
    if (action.rule === 'auto-merge') {
      return mergeThenRecord({
        merge: opts.merge ?? (async () => undefined),
        readLedger: () => readLedger(db),
        recordAutomation: (record, commandId) => ledger.recordAutomation(record, commandId),
        newId: () => `id-${++n}`,
        now: () => new Date(state.now),
        warn: () => undefined,
      }, action)
    }
    if (action.rule === 'settle-on-done') return opts.failSettle === true ? { outcome: 'failed', detail: 'T3 unreachable' } : { outcome: 'sent', detail: `settled ${action.threadId}` }
    return { outcome: 'skipped', detail: 'the PR change is not worth a wake' }
  }
  const runtime = {
    refresh: async (): Promise<void> => {
      const derived = deriveRows({ github: { issues: state.issues, prs: [], envs: [], problem: null }, t3: { threads: opts.threads ?? [], problem: null }, ledger: readLedger(db), policy: { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' } } } }, new Date(state.now), cache)
      log.observeCore(derived.rows)
      for (const action of opts.due ?? []) log.recordAutomation(action.subject, { rule: action.rule, ...(await attempt(action)) })
    },
  }
  return { runtime, state, log, db, store }
}

describe('core layer', () => {
  it('writes one core entry for a row whose presentation changed and none for an unchanged derive (#413)', async () => {
    const { runtime, state, log } = harness()
    await runtime.refresh()
    expect((await log.read(OPTION))).toHaveLength(1)
    expect((await log.read(OPTION))[0]).toMatchObject({ kind: 'transition', layer: 'core', entry: { before: null, after: { section: 'ready' } } })

    await runtime.refresh()
    expect((await log.read(OPTION))).toHaveLength(1)

    state.issues = [issue({ labels: ['on-hold'] })]
    await runtime.refresh()
    const entries = (await log.read(OPTION))
    expect(entries).toHaveLength(2)
    expect(entries[1]?.entry).toMatchObject({ before: { section: 'ready' }, after: { section: 'held' } })

    await runtime.refresh()
    expect((await log.read(OPTION))).toHaveLength(2)
  })

  // #423 (epic #308): a Working row whose thread goes quiet past the stall limit leaves Running. Story #315 moved that change from the
  // store's serve-time overlay into the core's `stalled` work, so the row log records it as a core transition.
  it('gains one running-to-needs-you transition when the thread goes quiet past the stall limit (#423)', async () => {
    const lastMove = iso(-3 * 60_000)
    const thread: ThreadFacts = {
      threadId: THREAD, createdAt: iso(-60 * 60_000), updatedAt: lastMove, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null, branch: 'story/E1-5-x',
      relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [{ status: 'running', ordinal: 1, requestedAt: iso(-60 * 60_000), runId: 'run-1' }],
      messages: [{ id: 'm1', role: 'assistant', createdAt: lastMove, text: 'working', streaming: false, createdBy: null }], openUserInput: null, subagents: [],
    }
    const { runtime, state, log } = harness({ threads: [thread] })
    await runtime.refresh()
    expect((await log.read(OPTION)).map((e) => (e.entry.after as { section: string }).section)).toEqual(['running'])

    state.now = T0 + 45 * 60_000
    await runtime.refresh()
    const moves = (await log.read(OPTION)).filter((e) => e.layer === 'core' && e.kind === 'transition' && e.entry.before !== null)
    expect(moves).toHaveLength(1)
    expect(moves[0]?.entry.before).toMatchObject({ section: 'running' })
    expect(moves[0]?.entry.after).toMatchObject({ section: 'needs-you' })

    await runtime.refresh()
    expect((await log.read(OPTION)).filter((e) => e.entry.before !== null)).toHaveLength(1)
  })

  it('does not log a core row that has no option id (#413)', async () => {
    const { log } = harness()
    log.observeCore([
      { key: 'env:acme/app@develop', kind: 'env', repo: REPO, title: 'develop', url: '', state: { kind: 'idle', facts: { kind: 'green' } as never, t3: 'ok' }, presentation: { section: 'needs-you', label: 'red', actions: [] }, annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }, hidden: false },
    ])
    expect((await log.read('env:acme/app@develop'))).toEqual([])
  })
})

describe('automation layer', () => {
  const settle: AutomationAction = { rule: 'settle-on-done', threadId: THREAD, subject: STORY }

  it('writes one automation entry with the step outcome (#413)', async () => {
    const { runtime, log } = harness({ due: [settle] })
    await runtime.refresh()
    const attempts = (await log.read(OPTION)).filter((e) => e.layer === 'automation')
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ kind: 'attempt', entry: { rule: 'settle-on-done', outcome: 'sent' } })
  })

  it('writes a failed outcome with the error when the send throws (#413)', async () => {
    const { runtime, log } = harness({ due: [settle], failSettle: true })
    await runtime.refresh()
    const attempts = (await log.read(OPTION)).filter((e) => e.layer === 'automation')
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.entry).toMatchObject({ rule: 'settle-on-done', outcome: 'failed' })
    expect(String(attempts[0]?.entry.detail)).toContain('T3 unreachable')
  })

  it('writes a skipped outcome for a wake step whose PR change is not worth a wake (#413)', async () => {
    const { runtime, log } = harness({ due: [{ rule: 'wake', threadId: THREAD, subject: STORY, pr: { repo: REPO, number: 7, url: 'u' }, text: '', value: 'pending|MERGEABLE' }] })
    await runtime.refresh()
    const attempts = (await log.read(OPTION)).filter((e) => e.layer === 'automation')
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.entry).toMatchObject({ rule: 'wake', outcome: 'skipped' })
  })
})

describe('entries cap and failure isolation', () => {
  it(`keeps a subject's newest ${ROW_LOG_CAP} entries and leaves another subject's alone (#413)`, async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.recordAction('acme/app#6', { op: 'start', requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })
    for (let i = 0; i < ROW_LOG_CAP + 5; i += 1) log.recordAction(OPTION, { op: `op-${i}`, requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })
    const entries = (await log.read(OPTION))
    expect(entries).toHaveLength(ROW_LOG_CAP)
    expect(entries[0]?.entry.op).toBe('op-5')
    expect(entries.at(-1)?.entry.op).toBe(`op-${ROW_LOG_CAP + 4}`)
    expect((await log.read('acme/app#6'))).toHaveLength(1)
  })

  it('warns one line and does not throw when the store rejects the write, and reads nothing (#413)', async () => {
    const store = createMemoryStateStore()
    const failing: StateStore = { ...store, append: async () => { throw new Error('store down') } }
    const log = createRowLog(failing, () => iso(0))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(() => log.recordAction(OPTION, { op: 'start', requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })).not.toThrow()
    await log.flush()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('store down')
    expect(await log.read(OPTION)).toEqual([])
    warn.mockRestore()
  })
})

// #413 hardening: helpers for driving the log directly.
const coreRow = (key: string, section = 'ready'): Row =>
  ({ key, kind: 'story', repo: REPO, title: key, url: '', state: { kind: 'idle', facts: { kind: 'open' }, t3: 'ok' }, presentation: { section, label: section, actions: [] }, annotations: {}, hidden: false }) as unknown as Row
const wake: AutomationAction = { rule: 'wake', threadId: THREAD, subject: STORY, pr: { repo: REPO, number: 7, url: 'u' }, text: '', value: 'pending|MERGEABLE' }

describe('automation skipped entries (F1)', () => {
  it('writes a step skipped on every derive once (#413)', async () => {
    const { runtime, log } = harness({ due: [wake] })
    await runtime.refresh()
    await runtime.refresh()
    await runtime.refresh()
    expect((await log.read(OPTION)).filter((e) => e.layer === 'automation')).toHaveLength(1)
  })

  it('writes a skipped step again when its detail, or the subject\'s previous automation entry, differs (#413)', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    const step = (outcome: 'sent' | 'skipped', detail: string) => log.recordAutomation(STORY, { rule: 'wake', outcome, detail })
    const count = async (): Promise<number> => (await log.read(OPTION)).length
    step('skipped', 'a')
    step('skipped', 'a')
    expect(await count()).toBe(1)
    step('skipped', 'b')
    expect(await count()).toBe(2)
    step('sent', 'b')
    step('skipped', 'b')
    expect(await count()).toBe(4)
  })
})

describe('automation refused entries (#428)', () => {
  const autoMerge: AutomationAction = { rule: 'auto-merge', subject: STORY, threadId: THREAD, pr: { repo: REPO, number: 7, url: 'u' }, headSha: 'abc123' } as AutomationAction

  it('writes a retryable merge refusal once as outcome refused with the refusal text, and not again for the same text (#428)', async () => {
    const { runtime, log } = harness({ due: [autoMerge], merge: async () => { throw new MergeRefusedError('base branch policy prohibits the merge', { retryable: true }) } })
    await runtime.refresh()
    const attempts = async () => (await log.read(OPTION)).filter((e) => e.layer === 'automation')
    expect(await attempts()).toHaveLength(1)
    expect((await attempts())[0]).toMatchObject({ kind: 'attempt', entry: { rule: 'auto-merge', outcome: 'refused' } })
    expect(String((await attempts())[0]?.entry.detail)).toContain('base branch policy prohibits the merge')
    await runtime.refresh()
    await runtime.refresh()
    expect(await attempts()).toHaveLength(1)
  })

  it('writes a second refused entry when the refusal text changes (#428)', async () => {
    let text = 'checks are pending'
    const { runtime, log } = harness({ due: [autoMerge], merge: async () => { throw new MergeRefusedError(text, { retryable: true }) } })
    await runtime.refresh()
    text = 'head branch was modified'
    await runtime.refresh()
    await runtime.refresh()
    const attempts = (await log.read(OPTION)).filter((e) => e.layer === 'automation')
    expect(attempts).toHaveLength(2)
    expect(attempts.map((e) => e.entry.outcome)).toEqual(['refused', 'refused'])
    expect(String(attempts[1]?.entry.detail)).toContain('head branch was modified')
  })
})

describe('cap per subject and kind (F2)', () => {
  it(`keeps ${ROW_LOG_CAP} transitions and ${ROW_LOG_CAP} attempts of one subject, evicting each kind on its own (#413)`, async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    for (let i = 0; i < ROW_LOG_CAP + 5; i += 1) {
      log.observeCore([coreRow(STORY, i % 2 === 0 ? 'held' : 'ready')])
      log.recordAction(OPTION, { op: `op-${i}`, requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })
      await log.flush()
    }
    const entries = (await log.read(OPTION))
    expect(entries.filter((e) => e.kind === 'transition')).toHaveLength(ROW_LOG_CAP)
    expect(entries.filter((e) => e.kind === 'attempt')).toHaveLength(ROW_LOG_CAP)
  })
})

// docketship#2273: one transition line, one action line and one automation line, read from the log directly.
describe('rowLogText', () => {
  it('writes one line per transition, action attempt and automation attempt', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([coreRow(STORY, 'ready')])
    log.observeCore([coreRow(STORY, 'held')])
    log.recordAction(OPTION, { op: 'merge', requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'refused', httpStatus: 409, reason: 'merge is not available on this row', args: { headSha: 'headsha1' } })
    log.recordAutomation(STORY, { rule: 'auto-merge', outcome: 'sent', detail: 'merge acme/app#91 at headsha1' })
    expect(rowLogText(await log.read(OPTION)).split('\n')).toEqual([
      `${iso(0)} core transition section: (none) -> ready; need: (none) -> (none); label: (none) -> ready; actions: (none) -> []; facts: (none) -> open; work: (none) -> none; window: (none) to ${iso(0)}; cause: (none)`,
      `${iso(0)} core transition section: ready -> held; label: ready -> held; window: ${iso(0)} to ${iso(0)}; cause: (none)`,
      `${iso(0)} action attempt merge {"headSha":"headsha1"} refused: merge is not available on this row`,
      `${iso(0)} automation attempt auto-merge sent: merge acme/app#91 at headsha1`,
    ])
  })
})

describe('a failing row (F3)', () => {
  it('logs the other rows and warns once when one core row cannot be read (#413)', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rows = [coreRow(`story:${REPO}#7`), { key: `story:${REPO}#8`, presentation: undefined } as unknown as Row, coreRow(`story:${REPO}#9`)]
    expect(() => log.observeCore(rows)).not.toThrow()
    expect((await log.read(`${REPO}#7`))).toHaveLength(1)
    expect((await log.read(`${REPO}#9`))).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain(`${REPO}#8`)
    log.observeCore(rows)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('(#1075) records which path classified an ended thread, report or prose, in the core entry', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    const ended = (source: 'report' | 'prose'): Row => {
      const base = coreRow(STORY)
      return { ...base, state: { kind: 'busy', facts: { kind: 'open' }, work: { kind: 'ended', ending: { kind: 'claims-done', source } } } } as unknown as Row
    }
    log.observeCore([ended('prose')])
    log.observeCore([ended('report')])
    const entries = (await log.read(OPTION))
    expect(entries.map((e) => (e.entry.after as { endingPath: string }).endingPath)).toEqual(['prose', 'report'])
  })
})

describe('a bad stored row (F6)', () => {
  it('skips one stream entry that is not a row log entry and serves the rest, and seeds from the readable snapshots (#413)', async () => {
    const store = createMemoryStateStore()
    // The unreadable snapshot is stored first, so a seeding that gives up at it never reads the readable one after it.
    await store.putRecords(ROW_LOG_SNAPSHOT_SET, { 'acme/app#1': 'not a snapshot' })
    const first = createRowLog(store, () => iso(0))
    await first.start()
    first.observeCore([coreRow(STORY)])
    first.recordAction(OPTION, { op: 'start', requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })
    await first.flush()
    await store.append(`rowlog:action:${OPTION}`, { not: 'an entry' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const restarted = createRowLog(store, () => iso(0))
    await restarted.start()
    expect((await restarted.read(OPTION)).map((e) => e.layer)).toEqual(['core', 'action'])
    expect(warn.mock.calls.length).toBeGreaterThanOrEqual(1)
    warn.mockClear()
    restarted.observeCore([coreRow(STORY)])
    expect(await restarted.read(OPTION)).toHaveLength(2)
    warn.mockRestore()
  })
})

describe('restart seeding (P1)', () => {
  it('does not log a phantom core transition after the cap evicted the last one (#413)', async () => {
    const store = createMemoryStateStore()
    const first = createRowLog(store, () => iso(0))
    // Every look flips the section, so each one is a transition and the cap evicts the oldest five.
    for (let i = 0; i < ROW_LOG_CAP + 5; i += 1) {
      first.observeCore([coreRow(STORY, i % 2 === 0 ? 'ready' : 'held')])
      await first.flush()
    }
    const before = (await first.read(OPTION)).filter((e) => e.kind === 'transition').length
    expect(before).toBe(ROW_LOG_CAP)
    const lastSection = (ROW_LOG_CAP + 4) % 2 === 0 ? 'ready' : 'held'

    const restarted = createRowLog(store, () => iso(0))
    await restarted.start()
    restarted.observeCore([coreRow(STORY, lastSection)])
    expect((await restarted.read(OPTION)).filter((e) => e.kind === 'transition')).toHaveLength(ROW_LOG_CAP)
    expect((await restarted.read(OPTION)).at(-1)?.entry).toMatchObject({ after: { section: lastSection } })
  })
})

describe('log subjects (#315)', () => {
  it('maps a story, epic or PR row key to the subject the log is kept under and leaves a log subject alone', async () => {
    expect(rowLogSubjectOf(`story:${REPO}#5`)).toBe(OPTION)
    expect(rowLogSubjectOf(`epic:${REPO}#5`)).toBe(OPTION)
    expect(rowLogSubjectOf(`pr:${REPO}#5`)).toBe(`pr:${REPO}#5`)
    expect(rowLogSubjectOf(OPTION)).toBe(OPTION)
    expect(optionIdOf(`env:${REPO}@develop`)).toBeNull()
  })
})

// #546: a derive that changes many rows paid one fsync per statement. #2132: the snapshots and transition times of a derive go to the store in one call each.
describe('one write per derive (#546, #2132)', () => {
  const countingStore = (): { store: StateStore; puts: () => number } => {
    const base = createMemoryStateStore()
    let puts = 0
    return { store: { ...base, putRecords: async (set, records) => { puts += 1; await base.putRecords(set, records) } }, puts: () => puts }
  }
  const rows = (n: number, section: string): Row[] => Array.from({ length: n }, (_, i) => coreRow(`story:${REPO}#${i + 1}`, section))

  it('saves the snapshots and the transition times of a call that changes many rows in one putRecords call each and keeps every entry', async () => {
    const { store, puts } = countingStore()
    const log = createRowLog(store, () => iso(0))
    // One call logs the first look of at most FIRST_LOOK_PER_CALL rows.
    log.observeCore(rows(FIRST_LOOK_PER_CALL, 'ready'))
    await log.flush()
    // snapshots + transition times, plus one subject-index put per new subject.
    expect(puts()).toBe(2 + FIRST_LOOK_PER_CALL)
    log.observeCore(rows(FIRST_LOOK_PER_CALL, 'held'))
    await log.flush()
    expect(puts()).toBe(2 + FIRST_LOOK_PER_CALL + 2)
    expect((await log.read(`${REPO}#${FIRST_LOOK_PER_CALL}`)).filter((e) => e.kind === 'transition')).toHaveLength(2)
    expect((await log.read(`${REPO}#1`)).filter((e) => e.kind === 'transition')).toHaveLength(2)
  })

  it('saves the snapshots of a call that changes 1,200 rows although the queue is full of their entries (STL-12)', async () => {
    const store = createMemoryStateStore()
    const log = createRowLog(store, () => iso(0))
    // First looks arrive FIRST_LOOK_PER_CALL at a time; five calls snapshot all 1,200 rows.
    const all = rows(1200, 'ready')
    for (let i = 0; i < Math.ceil(1200 / FIRST_LOOK_PER_CALL); i += 1) {
      log.observeCore(all)
      await log.flush()
    }
    expect(Object.keys(await store.getAllRecords(ROW_LOG_SNAPSHOT_SET))).toHaveLength(1200)
    // One call changes every row: 1,200 transition appends fill the 1,000-slot queue before the closing saves.
    log.observeCore(rows(1200, 'held'))
    await log.flush()
    const snapshots = await store.getAllRecords(ROW_LOG_SNAPSHOT_SET)
    expect(Object.values(snapshots).filter((s) => (s as { section: string }).section === 'held')).toHaveLength(1200)
    expect(Object.keys(await store.getAllRecords(ROW_LOG_TRANSITION_SET)).length).toBeGreaterThan(1000)
  })

  it('adds no entry for a derive that changes no row', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore(rows(5, 'ready'))
    log.observeCore(rows(5, 'ready'))
    expect(await log.read(`${REPO}#5`)).toHaveLength(1)
  })

  it('still logs the other rows when one row throws', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const all = [coreRow(`story:${REPO}#7`), { key: `story:${REPO}#8`, presentation: undefined } as unknown as Row, coreRow(`story:${REPO}#9`)]
    log.observeCore(all)
    expect(await log.read(`${REPO}#7`)).toHaveLength(1)
    expect(await log.read(`${REPO}#9`)).toHaveLength(1)
  })

  // #1268: a hand thread has no row; its `hand:<threadId>` key is the log subject `explain` reads.
  it('keeps the attempts of a hand thread under its own key', async () => {
    expect(optionIdOf('hand:abc')).toBe('hand:abc')
    expect(rowLogSubjectOf('hand:abc')).toBe('hand:abc')
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.recordAutomation('hand:abc', { rule: 'settle-hand', outcome: 'skipped', detail: 'held: open question' })
    expect((await log.read('hand:abc')).map((e) => e.entry)).toMatchObject([{ rule: 'settle-hand', outcome: 'skipped', detail: 'held: open question' }])
  })


  // #1651: an identical skipped hold folds into one entry, so `explain` showed the 05:48Z attempt for 13 hours of derives. A hand thread's repeat logs again after 30 minutes.
  it('logs a hand thread\'s identical skipped hold again once the previous one is 30 minutes old (#1651)', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    const skipped = { rule: 'settle-hand' as const, outcome: 'skipped' as const, detail: 'held: open tool call' }
    log.recordAutomation('hand:abc', skipped, iso(0))
    log.recordAutomation('hand:abc', skipped, iso(29 * 60_000))
    expect((await log.read('hand:abc'))).toHaveLength(1)
    log.recordAutomation('hand:abc', skipped, iso(31 * 60_000))
    expect((await log.read('hand:abc'))).toHaveLength(2)
    log.recordAutomation(STORY, { rule: 'settle-hand', outcome: 'skipped', detail: 'x' }, iso(0))
    log.recordAutomation(STORY, { rule: 'settle-hand', outcome: 'skipped', detail: 'x' }, iso(31 * 60_000))
    expect((await log.read(OPTION))).toHaveLength(1)
  })
})

// A flip between "Done" and "Done (T3 unreadable)" made 69% of core entries in picker.db (57,300 of 83,612, Oct 9 to Oct 31).
describe('T3 unreadable flips', () => {
  const unreadable = (key: string, section: string, actions: string[]): Row => {
    const row = coreRow(key, section) as unknown as { presentation: { label: string; actions: { op: string }[] }; state: { t3: string } }
    row.presentation = { ...row.presentation, label: `${section} (T3 unreadable)`, actions: actions.map((op) => ({ op })) }
    row.state = { ...row.state, t3: 'unknown' }
    return row as unknown as Row
  }
  const readable = (key: string, section: string, actions: string[]): Row => {
    const row = coreRow(key, section) as unknown as { presentation: { label: string; actions: { op: string }[] } }
    row.presentation = { ...row.presentation, actions: actions.map((op) => ({ op })) }
    return row as unknown as Row
  }

  it('writes no entry when a row only gains or loses the T3 unreadable label and its launch actions', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([readable(STORY, 'done', ['start', 'open-issue'])])
    log.observeCore([unreadable(STORY, 'done', ['open-issue'])])
    log.observeCore([readable(STORY, 'done', ['start', 'open-issue'])])
    expect((await log.read(OPTION))).toHaveLength(1)
  })

  it('writes no entry when the label names the failure, as in "Done (T3 database locked, retrying)"', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    const named = (row: Row, suffix: string): Row => {
      const r = row as unknown as { presentation: { label: string } }
      r.presentation = { ...r.presentation, label: `done (${suffix})` }
      return row
    }
    log.observeCore([readable(STORY, 'done', ['start', 'open-issue'])])
    log.observeCore([named(unreadable(STORY, 'done', ['open-issue']), 'T3 database locked, retrying')])
    log.observeCore([named(unreadable(STORY, 'done', ['open-issue']), 'T3 environment unreachable: network')])
    log.observeCore([readable(STORY, 'done', ['start', 'open-issue'])])
    expect((await log.read(OPTION))).toHaveLength(1)
  })

  // #1335: a row read while T3 is unreadable writes nothing and does not replace the last readable snapshot.
  it('writes no entry for a row read while T3 is unreadable, and logs the change once T3 reads again', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([readable(STORY, 'done', ['start'])])
    log.observeCore([unreadable(STORY, 'ready', [])])
    expect((await log.read(OPTION))).toHaveLength(1)
    log.observeCore([readable(STORY, 'ready', ['start'])])
    expect((await log.read(OPTION))).toHaveLength(2)
  })

  it('writes 1 entry for readable "Start failed" -> unreadable "Red" -> readable "Start failed" (#1335)', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    const labelled = (row: Row, label: string): Row => {
      const r = row as unknown as { presentation: { label: string } }
      r.presentation = { ...r.presentation, label }
      return row
    }
    log.observeCore([labelled(readable(STORY, 'ready', ['start']), 'Start failed: t3-rejected')])
    log.observeCore([labelled(unreadable(STORY, 'ready', []), 'Red: x (T3 unreadable)')])
    log.observeCore([labelled(readable(STORY, 'ready', ['start']), 'Start failed: t3-rejected')])
    expect((await log.read(OPTION))).toHaveLength(1)
  })

  it('writes 2 entries for readable A -> unreadable -> readable B, and keeps the base across a restart (#1335)', async () => {
    const store = createMemoryStateStore()
    const log = createRowLog(store, () => iso(0))
    log.observeCore([readable(STORY, 'ready', ['start'])])
    log.observeCore([unreadable(STORY, 'ready', [])])
    await log.flush()
    const restarted = createRowLog(store, () => iso(0))
    await restarted.start()
    restarted.observeCore([readable(STORY, 'ready', ['start'])])
    expect((await restarted.read(OPTION))).toHaveLength(1)
    restarted.observeCore([unreadable(STORY, 'ready', [])])
    restarted.observeCore([readable(STORY, 'done', ['start'])])
    expect((await restarted.read(OPTION))).toHaveLength(2)
  })

  it('writes the first entry for a row first seen while T3 is unreadable (#1335)', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([unreadable(STORY, 'ready', [])])
    expect((await log.read(OPTION))).toHaveLength(1)
  })

  it('writes an entry when the actions change and T3 readability stays the same', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([readable(STORY, 'ready', ['start'])])
    log.observeCore([readable(STORY, 'ready', ['open-issue'])])
    expect((await log.read(OPTION))).toHaveLength(2)
  })

  it('does not log a phantom entry for a saved snapshot whose label still carries the suffix', async () => {
    const store = createMemoryStateStore()
    await store.putRecords(ROW_LOG_SNAPSHOT_SET, { [OPTION]: { section: 'done', need: null, label: 'done (T3 unreadable)', actions: ['open-issue'], facts: 'open', work: 'none' } })
    const log = createRowLog(store, () => iso(0))
    await log.start()
    log.observeCore([readable(STORY, 'done', ['start', 'open-issue'])])
    expect((await log.read(OPTION))).toHaveLength(0)
  })
})

// prediction#1285 wrote 499 skipped entries in 33 minutes: `nudge` and `settle-superseded` alternated, so neither matched the single previous entry.
describe('alternating skipped rules and the attempts cap', () => {
  it('writes each skipped rule once when two rules alternate with the same detail', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    for (let i = 0; i < 10; i += 1) {
      log.recordAutomation(STORY, { rule: 'nudge', outcome: 'skipped', detail: 'not this bridge' })
      log.recordAutomation(STORY, { rule: 'settle-superseded', outcome: 'skipped', detail: 'already claimed' })
    }
    expect((await log.read(OPTION))).toHaveLength(2)
  })

  it('writes a skipped rule again after the same rule sent in between', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.recordAutomation(STORY, { rule: 'nudge', outcome: 'skipped', detail: 'a' })
    log.recordAutomation(STORY, { rule: 'settle-superseded', outcome: 'skipped', detail: 'b' })
    log.recordAutomation(STORY, { rule: 'nudge', outcome: 'sent', detail: 'a' })
    log.recordAutomation(STORY, { rule: 'nudge', outcome: 'skipped', detail: 'a' })
    expect((await log.read(OPTION))).toHaveLength(4)
  })

  it('keeps every click of a subject when automation entries pass the cap', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.recordAction(OPTION, { op: 'start', requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'failed', httpStatus: 500, error: 'boom' })
    for (let i = 0; i < ROW_LOG_CAP + 5; i += 1) {
      log.recordAutomation(STORY, { rule: 'nudge', outcome: 'skipped', detail: `d-${i}` })
      await log.flush()
    }
    const entries = (await log.read(OPTION))
    expect(entries.filter((e) => e.layer === 'action')).toHaveLength(1)
    expect(entries.filter((e) => e.layer === 'automation')).toHaveLength(ROW_LOG_CAP)
  })
})

// #2132: what a restart needs lives in the store beside the entries, so no read scans the log.
describe('what a restart loads from the store (#2132)', () => {
  it('answers lastTransitions from the stored times, and null until start has loaded them', async () => {
    const store = createMemoryStateStore()
    const first = createRowLog(store, () => iso(5_000))
    first.observeCore([coreRow(STORY)])
    await first.flush()
    expect(await store.getAllRecords(ROW_LOG_TRANSITION_SET)).toEqual({ [OPTION]: iso(5_000) })

    const restarted = createRowLog(store, () => iso(9_000))
    expect(restarted.lastTransitions()).toBeNull()
    await restarted.start()
    expect(restarted.lastTransitions()).toEqual(new Map([[OPTION, iso(5_000)]]))
  })

  it('keeps folding a skipped automation step after a restart', async () => {
    const store = createMemoryStateStore()
    const first = createRowLog(store, () => iso(0))
    first.recordAutomation(STORY, { rule: 'nudge', outcome: 'skipped', detail: 'not this bridge' })
    await first.flush()
    expect(Object.keys(await store.getAllRecords(ROW_LOG_AUTOMATION_SET))).toEqual([`${OPTION}\u0000nudge`])

    const restarted = createRowLog(store, () => iso(0))
    await restarted.start()
    restarted.recordAutomation(STORY, { rule: 'nudge', outcome: 'skipped', detail: 'not this bridge' })
    expect(await restarted.read(OPTION)).toHaveLength(1)
  })

  it('indexes each subject once so an audit can enumerate the log', async () => {
    const store = createMemoryStateStore()
    const log = createRowLog(store, () => iso(0))
    log.recordAction(OPTION, { op: 'start', requestId: 'req-1', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })
    log.recordAction(OPTION, { op: 'start', requestId: 'req-2', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })
    log.recordAction('acme/app#6', { op: 'start', requestId: 'req-3', actor: 'james', durationMs: 0, outcome: 'accepted', httpStatus: 200 })
    await log.flush()
    expect(Object.keys(await store.getAllRecords(ROW_LOG_SUBJECT_SET)).sort()).toEqual([OPTION, 'acme/app#6'])
  })
})

// The hub observes its whole row set on the first derive over an empty log, 2,167 rows in production. A first look queues two writes (the subject index and the transition) and the shared log's
// queue drops writes past 1000, so an unbounded first call lost the closing snapshot save and every restart then logged those rows as first looks again.
describe('the first look at a full row set', () => {
  afterEach(() => vi.restoreAllMocks())

  const fixtureLines = (name: string): string[] => readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8').trim().split('\n')
  const prRef = (n: number): PrRef => ({ repo: 'o/r', number: n, url: `https://github.com/o/r/pull/${n}` })
  const STORIES = 1900
  const EPICS = 267
  // The shapes of the captured inputs, as tests/unit/story-table and tests/unit/epic-table read them.
  interface CapturedStory { issue: Omit<Partial<IssueFacts>, 'closingPrs' | 'reproPosted'> & { reproPosted: boolean | null; closingPrs: number[] } }
  interface CapturedEpic { issue: Partial<IssueFacts> & { epicChildren: IssueFacts['epicChildren'] | null } }
  /** 1,900 story and 267 epic rows, derived by `deriveRows` from the captured fixtures. */
  const fullRowSet = (): Row[] => {
    const stories = fixtureLines('story-table/captured-story-inputs.jsonl').map((line) => {
      const { issue: captured }: CapturedStory = JSON.parse(line)
      return (n: number): IssueFacts => storyFixtureIssue({ ...captured, reproPosted: captured.reproPosted ?? undefined, closingPrs: captured.closingPrs.map(prRef), key: `story:o/r#${n}`, number: n, url: `https://github.com/o/r/issues/${n}` })
    })
    const epics = fixtureLines('epic-table/captured-epic-inputs.jsonl').map((line) => {
      const { issue: { epicChildren, ...rest } }: CapturedEpic = JSON.parse(line)
      return (n: number): IssueFacts => epicFixtureIssue({ ...rest, ...(epicChildren === null ? {} : { epicChildren }), key: `epic:o/r#${n}`, number: n, url: `https://github.com/o/r/issues/${n}` })
    })
    const issues = [...Array.from({ length: STORIES }, (_, i) => stories[i % stories.length]?.(i + 1)), ...Array.from({ length: EPICS }, (_, i) => epics[i % epics.length]?.(STORIES + i + 1))].flatMap((facts) => (facts === undefined ? [] : [facts]))
    const sources: Sources = { github: { issues, prs: [], envs: [], problem: null }, t3: { threads: [], problem: null }, ledger: { launches: [], adopted: {}, snoozes: [], automation: [] }, policy: { repos: { 'o/r': DEFAULT_REPO_POLICY } } }
    return deriveRows(sources, fixtureNow, createRowCache()).rows
  }
  const subjectsOf = (rows: readonly Row[]): string[] => rows.flatMap((row) => optionIdOf(row.key) ?? [])

  /** Observes `rows`, flushing after each call, until every row has a saved snapshot (at most 30 calls); the number of calls. */
  const observeAll = async (log: RowLog, store: StateStore, rows: readonly Row[]): Promise<number> => {
    let calls = 0
    while (calls < 30 && Object.keys(await store.getAllRecords(ROW_LOG_SNAPSHOT_SET)).length < rows.length) {
      log.observeCore(rows)
      await log.flush()
      calls += 1
    }
    return calls
  }
  /** Each subject's `core` transitions. */
  const transitionsOf = async (log: RowLog, subjects: readonly string[]): Promise<Array<{ subject: string; before: unknown }>> =>
    (await Promise.all(subjects.map(async (subject) => (await log.read(subject)).filter((e) => e.kind === 'transition' && e.layer === 'core').map((e) => ({ subject, before: e.entry.before }))))).flat()
  const droppedWarnings = (warn: { mock: { calls: unknown[][] } }): string[] => warn.mock.calls.map((call) => String(call[0])).filter((text) => text.startsWith('row log:'))

  it('derives the 2,167 rows the production hub holds', () => {
    expect(fullRowSet()).toHaveLength(STORIES + EPICS)
  })

  it('saves every snapshot and logs exactly one first look per row, with no dropped-entry warning, over repeated calls', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rows = fullRowSet()
    const store = createMemoryStateStore()
    const log = createRowLog(store, () => iso(0))
    await log.start()
    const calls = await observeAll(log, store, rows)
    const snapshots = await store.getAllRecords(ROW_LOG_SNAPSHOT_SET)
    expect(subjectsOf(rows).filter((subject) => snapshots[subject] === undefined)).toHaveLength(0)
    const logged = await transitionsOf(log, subjectsOf(rows))
    expect(logged).toHaveLength(rows.length)
    expect(logged.filter((t) => t.before !== null)).toHaveLength(0)
    expect(new Set(logged.map((t) => t.subject)).size).toBe(rows.length)
    expect(droppedWarnings(warn)).toEqual([])
    expect(calls).toBe(Math.ceil(rows.length / FIRST_LOOK_PER_CALL))
  })

  it('writes no transition when a second log over the same store observes the same rows after start()', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rows = fullRowSet()
    const store = createMemoryStateStore()
    const first = createRowLog(store, () => iso(0))
    await first.start()
    await observeAll(first, store, rows)
    const before = (await transitionsOf(first, subjectsOf(rows))).length
    const second = createRowLog(store, () => iso(60_000))
    await second.start()
    second.observeCore(rows)
    await second.flush()
    expect((await transitionsOf(second, subjectsOf(rows))).length).toBe(before)
    expect(before).toBe(rows.length)
  })

  it('logs the first look of at most FIRST_LOOK_PER_CALL rows in one call, and saves a snapshot for exactly those', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rows = fullRowSet()
    const store = createMemoryStateStore()
    const log = createRowLog(store, () => iso(0))
    await log.start()
    log.observeCore(rows)
    await log.flush()
    const logged = new Set((await transitionsOf(log, subjectsOf(rows))).map((t) => t.subject))
    expect(logged.size).toBeLessThanOrEqual(FIRST_LOOK_PER_CALL)
    expect(logged.size).toBeGreaterThan(0)
    expect(Object.keys(await store.getAllRecords(ROW_LOG_SNAPSHOT_SET)).sort()).toEqual([...logged].sort())
  })

  it('does not cap a change to rows that already have a snapshot: 600 changed rows log 600 transitions in one call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const store = createMemoryStateStore()
    const log = createRowLog(store, () => iso(0))
    await log.start()
    const rows = (section: string): Row[] => Array.from({ length: 600 }, (_, i) => coreRow(`story:${REPO}#${i + 1}`, section))
    expect(await observeAll(log, store, rows('ready'))).toBe(Math.ceil(600 / FIRST_LOOK_PER_CALL))
    log.observeCore(rows('held'))
    await log.flush()
    const transitions = await transitionsOf(log, subjectsOf(rows('held')))
    expect(transitions.filter((t) => t.before !== null)).toHaveLength(600)
    expect(droppedWarnings(warn)).toEqual([])
  })
})

// STL-2: a core transition entry records the state name and the deciding row of the story or epic table, so `held` is five states and a change of row shows.
describe('state name and deciding row (STL-2)', () => {
  const closingPr = { repo: REPO, number: 7, url: `https://github.com/${REPO}/pull/7` }
  const decidedRow = (section: string, decided: { by: string; state: string }, key: string = STORY): Row => ({ ...coreRow(key, section), decided }) as unknown as Row

  it('records Answer and decision-over-review for a needs-decision story with an open closing PR', async () => {
    const { runtime, state, log } = harness()
    state.issues = [issue({ labels: ['needs-decision'], closingPrs: [closingPr] })]
    await runtime.refresh()
    const entries = await log.read(OPTION)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'transition', layer: 'core', entry: { before: null, after: { state: 'Answer', decidedBy: 'decision-over-review' } } })
  })

  it('writes a transition from InReview to Answer when the needs-decision label arrives on a story with an open closing PR', async () => {
    const { runtime, state, log } = harness()
    state.issues = [issue({ closingPrs: [closingPr] })]
    await runtime.refresh()
    state.issues = [issue({ labels: ['needs-decision'], closingPrs: [closingPr] })]
    await runtime.refresh()
    const entries = await log.read(OPTION)
    expect(entries).toHaveLength(2)
    expect(entries[0]?.entry.after).toMatchObject({ state: 'InReview', decidedBy: 'in-review' })
    expect(entries[1]?.entry).toMatchObject({ before: { state: 'InReview', decidedBy: 'in-review' }, after: { state: 'Answer', decidedBy: 'decision-over-review' } })
  })

  it('records the state and deciding row of an epic', async () => {
    const { runtime, state, log } = harness()
    state.issues = [issue({ key: `epic:${REPO}#5`, kind: 'epic' })]
    await runtime.refresh()
    expect((await log.read(OPTION))[0]?.entry.after).toMatchObject({ state: 'Ready', decidedBy: 'ready' })
  })

  it('writes a transition when only the state name changes, though section, need, label, actions and facts stay the same', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([decidedRow('held', { by: 'held-on-hold', state: 'HeldOnHold' })])
    log.observeCore([decidedRow('held', { by: 'held-data', state: 'HeldData' })])
    const entries = await log.read(OPTION)
    expect(entries).toHaveLength(2)
    expect(entries[1]?.entry).toMatchObject({ before: { state: 'HeldOnHold', decidedBy: 'held-on-hold' }, after: { state: 'HeldData', decidedBy: 'held-data' } })
  })

  it('writes a transition when only the deciding row changes and the state name stays', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([decidedRow('waiting', { by: 'blocked-marker-blocked', state: 'Blocked' })])
    log.observeCore([decidedRow('waiting', { by: 'blocked-by', state: 'Blocked' })])
    expect(await log.read(OPTION)).toHaveLength(2)
  })

  it('writes no transition for a row whose saved snapshot predates the two fields, and still saves the new snapshot', async () => {
    const store = createMemoryStateStore()
    const before = createRowLog(store, () => iso(0))
    before.observeCore([coreRow(STORY, 'ready')])
    await before.flush()

    const restarted = createRowLog(store, () => iso(1))
    await restarted.start()
    restarted.observeCore([decidedRow('ready', { by: 'ready', state: 'Ready' })])
    await restarted.flush()
    expect(await restarted.read(OPTION)).toHaveLength(1)
    expect(await store.getAllRecords(ROW_LOG_SNAPSHOT_SET)).toMatchObject({ [OPTION]: { state: 'Ready', decidedBy: 'ready' } })

    restarted.observeCore([decidedRow('ready', { by: 'approve', state: 'Approve' })])
    const entries = await restarted.read(OPTION)
    expect(entries).toHaveLength(2)
    expect(entries[1]?.entry).toMatchObject({ before: { state: 'Ready' }, after: { state: 'Approve', decidedBy: 'approve' } })
  })

  it('writes the state and deciding row on the first line and on a line that changed only the label (rowLogSummary)', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([decidedRow('needs-you', { by: 'answer', state: 'Answer' })])
    log.observeCore([{ ...decidedRow('needs-you', { by: 'answer', state: 'Answer' }), presentation: { section: 'needs-you', label: 'asks again', actions: [] } } as unknown as Row])
    log.observeCore([decidedRow('held', { by: 'held-on-hold', state: 'HeldOnHold' })])
    const lines = rowLogText(await log.read(OPTION)).split('\n')
    expect(lines[0]).toContain('state: (none) -> Answer; decidedBy: (none) -> answer')
    expect(lines[1]).toBe(`${iso(0)} core transition label: needs-you -> asks again; state: Answer; decidedBy: answer; window: ${iso(0)} to ${iso(0)}; cause: (none)`)
    expect(lines[2]).toContain('section: needs-you -> held')
    expect(lines[2]).toContain('state: Answer -> HeldOnHold; decidedBy: answer -> held-on-hold')
  })
})

// STL-3: a core transition entry names the events that may have caused it and the window it happened in. A read stamps the change, so several events between two reads become one transition: the entry lists candidates and claims no cause.
describe('transition cause and window (STL-3)', () => {
  const clocked = () => {
    const clock = { t: 0 }
    return { clock, log: createRowLog(createMemoryStateStore(), () => iso(clock.t)) }
  }
  const webhook = (ref: string, at: string): Cause => ({ kind: 'webhook', ref, at, detail: 'issues' })
  const opCause = (ref: string, at: string): Cause => ({ kind: 'op', ref, at, detail: 'snooze' })
  const press = (requestId: string, outcome: ActionAttempt['outcome'], op = 'snooze'): ActionAttempt => ({ op, requestId, actor: 'james', durationMs: 1, outcome, httpStatus: outcome === 'accepted' || outcome === 'fallback' ? 200 : 409 })
  const lastTransition = async (log: RowLog): Promise<RowLogEntry> => {
    const found = (await log.read(OPTION)).filter((e) => e.kind === 'transition').at(-1)
    if (found === undefined) throw new Error('no transition logged')
    return found
  }
  const refsOf = (entry: RowLogEntry): unknown[] => (Array.isArray(entry.entry.cause) ? entry.entry.cause.map((c: { ref: unknown }) => c.ref) : [])

  it('stamps each transition with a window from the previous observeCore call to its own time, and null for the first call', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'ready')])
    clock.t = 2000
    log.observeCore([coreRow(STORY, 'held')])
    const entries = await log.read(OPTION)
    expect(entries.map((e) => e.entry.window)).toEqual([{ since: null, until: iso(0) }, { since: iso(1000), until: iso(2000) }])
    expect(entries[1]?.at).toBe(iso(2000))
  })

  it('gives a transition with no noted cause cause [] and a window that ends at its own time', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    clock.t = 1500
    log.observeCore([coreRow(STORY, 'held')])
    const entry = await lastTransition(log)
    expect(entry.entry.cause).toEqual([])
    expect(entry.entry.window).toEqual({ since: iso(0), until: entry.at })
  })

  it('gives a first-look entry cause [] even when causes are pending for its subject', async () => {
    const { log } = clocked()
    log.noteCause({ subject: OPTION, repo: REPO }, opCause('req-early', iso(0)))
    log.observeCore([coreRow(STORY, 'ready')])
    expect((await lastTransition(log)).entry).toMatchObject({ before: null, cause: [], window: { since: null } })
  })

  it('lists the row\'s own pending causes, then the latest 5 of its repo, and none noted for another subject or repo', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, opCause('req-own', iso(100)))
    for (let i = 1; i <= 7; i += 1) log.noteCause({ repo: REPO }, webhook(`d-${i}`, iso(100 + i)))
    log.noteCause({ subject: `${REPO}#6` }, opCause('req-other-subject', iso(120)))
    log.noteCause({ repo: 'acme/other' }, webhook('d-other-repo', iso(121)))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['req-own', 'd-3', 'd-4', 'd-5', 'd-6', 'd-7'])
  })

  it('lists a cause once when it is noted for both the subject and its repo', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION, repo: REPO }, webhook('d-both', iso(100)))
    log.noteCause({ repo: REPO }, webhook('d-both', iso(100)))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['d-both'])
  })

  it('keeps at most 20 pending causes per subject, dropping the oldest', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    for (let i = 1; i <= 25; i += 1) log.noteCause({ subject: OPTION }, opCause(`req-${i}`, iso(100 + i)))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(Array.from({ length: 20 }, (_, i) => `req-${i + 6}`))
  })

  it('keeps a cause noted before an intermediate observeCore call until the transition it explains, so a derive between the cause and its effect does not consume it (STL-12)', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    clock.t = 1000
    log.noteCause({ subject: OPTION }, opCause('req-before-read', iso(500)))
    // A derive that runs between the cause and its effect sees no change.
    clock.t = 2000
    log.observeCore([coreRow(STORY, 'ready')])
    clock.t = 3000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['req-before-read'])
  })

  it('drops a pending cause 10 minutes after its own time, and keeps one that is 9 minutes old (STL-12)', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, opCause('req-old', iso(0)))
    log.noteCause({ subject: OPTION }, opCause('req-recent', iso(60_000)))
    clock.t = 10 * 60_000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['req-recent'])
  })

  it('keeps the causes of a row that did not change after a call, takes them with the row\'s next transition, and a pending cause alone writes no entry (STL-12)', async () => {
    const { log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, webhook('d-1', iso(0)))
    log.observeCore([coreRow(STORY, 'ready')])
    expect(await log.read(OPTION)).toHaveLength(1)
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['d-1'])
    // The transition took it: the next one lists none.
    log.observeCore([coreRow(STORY, 'ready')])
    expect((await lastTransition(log)).entry.cause).toEqual([])
  })

  it('keeps the pending causes of a row through a derive that read T3 as unreadable, and lists them on the next readable transition (STL-12)', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, opCause('req-1', iso(100)))
    const blip = coreRow(STORY, 'held') as unknown as { state: { t3: string } }
    blip.state = { ...blip.state, t3: 'unknown' }
    clock.t = 1000
    log.observeCore([blip as unknown as Row])
    expect(await log.read(OPTION)).toHaveLength(1)
    clock.t = 2000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['req-1'])
  })

  it('matches subject and repo ignoring letter case', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: 'Acme/App#5' }, opCause('req-subject', iso(100)))
    log.noteCause({ repo: 'ACME/App' }, webhook('d-repo', iso(101)))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['req-subject', 'd-repo'])
  })

  it('notes an op cause for an accepted or fallback press, with the press\'s request id and op, and none for a refused or failed press', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.recordAction(OPTION, press('req-accepted', 'accepted'), iso(100))
    log.recordAction(OPTION, press('req-refused', 'refused'), iso(101))
    log.recordAction(OPTION, press('req-failed', 'failed'), iso(102))
    log.recordAction(OPTION, press('req-fallback', 'fallback', 'open'), iso(103))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect((await lastTransition(log)).entry.cause).toEqual([
      { kind: 'op', ref: 'req-accepted', at: iso(100), detail: 'snooze' },
      { kind: 'op', ref: 'req-fallback', at: iso(103), detail: 'open' },
    ])
  })

  // The hub's derive sees a verb's write before the verb's attempt is recorded (observeCore ran 1.2 ms before recordAction in the snooze test of hub-row-log-transitions.test.ts), so a press is noted when it starts too.
  it('lists a press once, with the time it started, when it is noted at its start and again by recordAction', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, opCause('req-1', iso(100)))
    log.recordAction(OPTION, press('req-1', 'accepted'), iso(150))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect((await lastTransition(log)).entry.cause).toEqual([opCause('req-1', iso(100))])
  })

  it('withdraws a press noted at its start when recordAction logs it refused or failed, and notes a retry with the same request id again', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, opCause('req-1', iso(100)))
    log.recordAction(OPTION, press('req-1', 'refused'), iso(150))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect((await lastTransition(log)).entry.cause).toEqual([])
    log.noteCause({ subject: OPTION }, opCause('req-1', iso(1100)))
    log.recordAction(OPTION, press('req-1', 'accepted'), iso(1150))
    clock.t = 2000
    log.observeCore([coreRow(STORY, 'ready')])
    expect(refsOf(await lastTransition(log))).toEqual(['req-1'])
  })

  it('does not note a press again when recordAction logs it after a call already listed it', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, opCause('req-1', iso(100)))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    expect(refsOf(await lastTransition(log))).toEqual(['req-1'])
    log.recordAction(OPTION, press('req-1', 'accepted'), iso(1050))
    clock.t = 2000
    log.observeCore([coreRow(STORY, 'ready')])
    expect((await lastTransition(log)).entry.cause).toEqual([])
  })

  it('prints the window and the cause on every transition line, and none for an entry written before STL-3', async () => {
    const { clock, log } = clocked()
    log.observeCore([coreRow(STORY, 'ready')])
    log.noteCause({ subject: OPTION }, opCause('req-1', iso(100)))
    log.noteCause({ repo: REPO }, webhook('d-1', iso(101)))
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    clock.t = 2000
    log.observeCore([coreRow(STORY, 'ready')])
    const lines = rowLogText(await log.read(OPTION)).split('\n')
    expect(lines[0]).toContain(`window: (none) to ${iso(0)}; cause: (none)`)
    expect(lines[1]).toContain(`window: ${iso(0)} to ${iso(1000)}; cause: op req-1 (snooze), webhook d-1 (issues)`)
    expect(lines[2]).toContain(`window: ${iso(1000)} to ${iso(2000)}; cause: (none)`)
    expect(causeParts({ before: null, after: {} })).toEqual([])
  })
})

// STL-4: every entry the log writes to the store also goes to a daily archive that the store's 500-entry cap and 1000-write queue cannot trim.
describe('row log archive (STL-4)', () => {
  afterEach(() => vi.restoreAllMocks())
  const press = (requestId: string): ActionAttempt => ({ op: 'snooze', requestId, actor: 'james', durationMs: 1, outcome: 'accepted', httpStatus: 200 })
  const clocked = (archive?: RowLogArchive) => {
    const clock = { t: 0 }
    return { clock, log: createRowLog(createMemoryStateStore(), () => iso(clock.t), 'macbook', archive) }
  }
  const failing = (message: string): RowLogArchive => ({ append: async () => { throw new Error(message) }, read: async () => [] })
  const quietWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined)

  it('appends each transition and attempt entry as one JSON line to the file of its UTC day, carrying the store entry', async () => {
    const dir = join(tmpDir('row-log-archive-'), 'archive')
    const { clock, log } = clocked(createNodeRowLogArchive(dir, () => undefined))
    log.observeCore([coreRow(STORY, 'ready')])
    clock.t = 1000
    log.observeCore([coreRow(STORY, 'held')])
    const nextDay = iso(86_400_000)
    log.recordAction(OPTION, press('req-1'), nextDay)
    log.recordAutomation(STORY, { rule: 'wake', outcome: 'sent', detail: 'woke it' }, iso(2000))
    await log.flush()
    expect(readdirSync(dir).sort()).toEqual(['2026-10-09.jsonl', '2026-10-10.jsonl'])
    const lines = readFileSync(join(dir, '2026-10-09.jsonl'), 'utf8').split('\n').filter((text) => text !== '')
    expect(lines).toHaveLength(3)
    const written = lines.map((text) => JSON.parse(text))
    expect(written.map((item) => `${item.at} ${item.layer} ${item.kind} ${item.subject} ${item.host}`)).toEqual([
      `${iso(0)} core transition ${OPTION} macbook`,
      `${iso(1000)} core transition ${OPTION} macbook`,
      `${iso(2000)} automation attempt ${OPTION} macbook`,
    ])
    const nextDayLines = readFileSync(join(dir, '2026-10-10.jsonl'), 'utf8').split('\n').filter((text) => text !== '')
    expect(nextDayLines).toHaveLength(1)
    expect(JSON.parse(nextDayLines[0] ?? '')).toMatchObject({ at: nextDay, layer: 'action', kind: 'attempt', subject: OPTION, entry: { op: 'snooze', requestId: 'req-1', outcome: 'accepted' } })
    // The archived `entry` is the entry the store holds.
    const stored = await log.read(OPTION)
    const archived = await readRowLogArchive(dir, { subject: OPTION })
    expect(archived.map((item) => item.entry)).toEqual(stored.map((item) => item.entry))
  })

  // STL-6: a completed check run is a `ci` layer, `check` kind line under its PR's subject, at the run's own time. The archive alone holds it.
  it('recordCheck archives one ci check line at the check\'s own time and leaves the store\'s log without it', async () => {
    const dir = tmpDir('row-log-archive-')
    const { log } = clocked(createNodeRowLogArchive(dir, () => undefined))
    const subject = 'pr:acme/app#9'
    const entry = { name: 'build', startedAt: '2026-10-09T10:00:00Z', completedAt: '2026-10-09T10:05:30Z', conclusion: 'success', durationMs: 330_000, deliveryId: 'delivery-1', closes: ['acme/app#7'] }
    log.recordCheck(subject, entry, '2026-10-09T10:05:30Z')
    await log.flush()
    expect(await readRowLogArchive(dir, { subject })).toEqual([{ at: '2026-10-09T10:05:30Z', subject, layer: 'ci', kind: 'check', host: 'macbook', entry }])
    expect(await log.read(subject)).toEqual([])
  })

  it('recordCheck on a log with no archive writes nothing and does not throw', async () => {
    const { log } = clocked()
    expect(() => log.recordCheck('pr:acme/app#9', { durationMs: 1 }, '2026-10-09T10:05:30Z')).not.toThrow()
    await log.flush()
    expect(await log.read('pr:acme/app#9')).toEqual([])
  })

  it('archives all 600 transitions of a subject that the store trims to its 500 newest', async () => {
    const dir = tmpDir('row-log-archive-')
    const { clock, log } = clocked(createNodeRowLogArchive(dir, () => undefined))
    for (let i = 0; i < 600; i += 1) {
      clock.t = i * 1000
      log.observeCore([coreRow(STORY, i % 2 === 0 ? 'held' : 'ready')])
      await log.flush()
    }
    const stored = await log.read(OPTION)
    expect(stored).toHaveLength(ROW_LOG_CAP)
    expect(stored[0]?.at).toBe(iso(100 * 1000))
    const archived = await readRowLogArchive(dir, { subject: OPTION })
    expect(archived).toHaveLength(600)
    expect(archived.every((item) => item.layer === 'core' && item.kind === 'transition')).toBe(true)
    expect(archived[0]?.at).toBe(iso(0))
    expect(archived.at(-1)?.at).toBe(iso(599 * 1000))
  })

  it('warns once, and the store write still lands, when the archive append rejects', async () => {
    const warn = quietWarn()
    const { log } = clocked(failing('disk full'))
    log.recordAction(OPTION, press('req-1'))
    log.recordAction(OPTION, press('req-2'))
    log.observeCore([coreRow(STORY, 'ready')])
    await log.flush()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('disk full')
    // All three share one time, so the store orders them by layer.
    expect((await log.read(OPTION)).map((item) => `${item.layer} ${item.kind}`)).toEqual(['core transition', 'action attempt', 'action attempt'])
  })

  it('warns again once 60 seconds have passed since its last archive warning', async () => {
    const warn = quietWarn()
    const { clock, log } = clocked(failing('disk full'))
    log.recordAction(OPTION, press('req-1'))
    await log.flush()
    clock.t = 59_000
    log.recordAction(OPTION, press('req-2'))
    await log.flush()
    expect(warn).toHaveBeenCalledTimes(1)
    clock.t = 60_000
    log.recordAction(OPTION, press('req-3'))
    await log.flush()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('does not throw when the archive append throws before it returns a promise, and the store write lands', async () => {
    const warn = quietWarn()
    const archive: RowLogArchive = { append: () => { throw new Error('no such mount') }, read: async () => [] }
    const { log } = clocked(archive)
    expect(() => log.recordAction(OPTION, press('req-1'))).not.toThrow()
    expect(() => log.observeCore([coreRow(STORY, 'ready')])).not.toThrow()
    await log.flush()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('no such mount')
    expect(await log.read(OPTION)).toHaveLength(2)
  })

  it('does not wait for a slow archive when it writes and reads the store, and flush waits for it', async () => {
    const releases: Array<() => void> = []
    const appended: ArchivedEntry[] = []
    const archive: RowLogArchive = {
      append: (line) => new Promise<void>((resolve) => { releases.push(() => { appended.push(line); resolve() }) }),
      read: async () => [],
    }
    const { log } = clocked(archive)
    log.recordAction(OPTION, press('req-1'))
    const read = await Promise.race([log.read(OPTION), new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 300))])
    expect(read).not.toBe('timeout')
    expect(read).toHaveLength(1)
    let flushed = false
    const flushing = log.flush().then(() => { flushed = true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(flushed).toBe(false)
    for (const release of releases) release()
    await flushing
    expect(flushed).toBe(true)
    expect(appended).toHaveLength(1)
  })

  it('writes no archive line and no warning for a log built without an archive', async () => {
    const warn = quietWarn()
    const { log } = clocked()
    log.recordAction(OPTION, press('req-1'))
    await log.flush()
    expect(warn).not.toHaveBeenCalled()
    expect(await log.read(OPTION)).toHaveLength(1)
  })

  // The hub's launchd job runs with a 512 MB heap, so an archive on a stalled disk must not queue entries without bound.
  describe('when the archive falls behind', () => {
    /** An archive whose appends stay pending until `release` settles them, so a test holds any number of appends in flight. */
    const stalled = () => {
      const appended: ArchivedEntry[] = []
      const waiting: Array<() => void> = []
      const archive: RowLogArchive = {
        append: (line) => new Promise<void>((resolve) => { appended.push(line); waiting.push(resolve) }),
        read: async () => [],
      }
      return { archive, appended, release: (count = waiting.length): void => { for (const resolve of waiting.splice(0, count)) resolve() } }
    }
    const requestIds = (items: ReadonlyArray<{ entry: Record<string, unknown> }>): unknown[] => items.map((item) => item.entry.requestId)
    /** Lets the log see the settled appends (a few promise hops). */
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
    /** Logs `count` press entries in batches of 500. `read` waits for the store's write queue (1000 entries) and not for the archive; `flush` would wait for the appends that never settle. */
    const fill = async (log: RowLog, count: number): Promise<void> => {
      for (let done = 0; done < count; done += 500) {
        for (let i = done; i < Math.min(done + 500, count); i += 1) log.recordAction(OPTION, press(`req-${i}`))
        await log.read(OPTION)
      }
    }

    it('passes no entry to the archive while 2000 appends are pending, writes it to the store, and warns once naming the drop', async () => {
      const warn = quietWarn()
      const hung = stalled()
      const { log } = clocked(hung.archive)
      await fill(log, ARCHIVE_PENDING_MAX)
      expect(hung.appended).toHaveLength(ARCHIVE_PENDING_MAX)
      expect(warn).not.toHaveBeenCalled()
      log.recordAction(OPTION, press('req-2001'))
      expect((await log.read(OPTION)).at(-1)?.entry.requestId).toBe('req-2001')
      expect(hung.appended).toHaveLength(ARCHIVE_PENDING_MAX)
      expect(requestIds(hung.appended)).not.toContain('req-2001')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/\b1 entry\b/)
    })

    it('archives entries again as pending appends settle: one freed slot takes one entry, and all of them take the next', async () => {
      quietWarn()
      const hung = stalled()
      const { log } = clocked(hung.archive)
      await fill(log, ARCHIVE_PENDING_MAX)
      log.recordAction(OPTION, press('dropped'))
      hung.release(1)
      await settle()
      log.recordAction(OPTION, press('after-one-settled'))
      log.recordAction(OPTION, press('still-full'))
      expect(requestIds(hung.appended).slice(ARCHIVE_PENDING_MAX)).toEqual(['after-one-settled'])
      hung.release()
      await settle()
      log.recordAction(OPTION, press('after-all-settled'))
      expect(requestIds(hung.appended).slice(ARCHIVE_PENDING_MAX)).toEqual(['after-one-settled', 'after-all-settled'])
      // The store holds every one of them, dropped from the archive or not.
      expect(requestIds((await log.read(OPTION)).slice(-4))).toEqual(['dropped', 'after-one-settled', 'still-full', 'after-all-settled'])
      hung.release()
    })

    it('warns about dropped entries once per 60 seconds by the log\'s clock, each warn counting every drop since the previous one', async () => {
      const warn = quietWarn()
      const hung = stalled()
      const { clock, log } = clocked(hung.archive)
      await fill(log, ARCHIVE_PENDING_MAX)
      const drop = (at: number, id: string): void => {
        clock.t = at
        log.recordAction(OPTION, press(id))
      }
      drop(0, 'drop-1')
      expect(warn).toHaveBeenCalledTimes(1)
      drop(1_000, 'drop-2')
      drop(30_000, 'drop-3')
      drop(59_999, 'drop-4')
      expect(warn).toHaveBeenCalledTimes(1)
      drop(60_000, 'drop-5')
      expect(warn).toHaveBeenCalledTimes(2)
      drop(61_000, 'drop-6')
      expect(warn).toHaveBeenCalledTimes(2)
      drop(120_000, 'drop-7')
      expect(warn).toHaveBeenCalledTimes(3)
      const counted = warn.mock.calls.map((call) => /(\d+) entr(?:y|ies)\b/.exec(String(call[0]))?.[1])
      // Drops 2 to 5 in the second warn (drop 1 had its own), drops 6 and 7 in the third.
      expect(counted).toEqual(['1', '4', '2'])
      await log.read(OPTION)
      expect(hung.appended).toHaveLength(ARCHIVE_PENDING_MAX)
      hung.release()
    })
  })
})

// STL-5: a core snapshot records the row's kind, so the report on the row log's archive separates a story from an epic that visited only the states the two machines share.
describe('row kind (STL-5)', () => {
  const EPIC_KEY = `epic:${REPO}#9`
  const EPIC_OPTION = `${REPO}#9`
  const kindRow = (key: string, kind: Row['kind'], section: string): Row => ({ ...coreRow(key, section), kind })

  it('records rowKind story for a story row and epic for an epic row, on the first look', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([kindRow(STORY, 'story', 'ready'), kindRow(EPIC_KEY, 'epic', 'ready')])
    expect((await log.read(OPTION))[0]?.entry).toMatchObject({ before: null, after: { rowKind: 'story' } })
    expect((await log.read(EPIC_OPTION))[0]?.entry).toMatchObject({ before: null, after: { rowKind: 'epic' } })
  })

  it('keeps rowKind on the line of a later change, and does not count it as a change itself', async () => {
    const log = createRowLog(createMemoryStateStore(), () => iso(0))
    log.observeCore([kindRow(EPIC_KEY, 'epic', 'ready')])
    log.observeCore([kindRow(EPIC_KEY, 'epic', 'held')])
    log.observeCore([kindRow(EPIC_KEY, 'epic', 'held')])
    const entries = await log.read(EPIC_OPTION)
    expect(entries).toHaveLength(2)
    expect(entries[1]?.entry).toMatchObject({ before: { rowKind: 'epic' }, after: { rowKind: 'epic', section: 'held' } })
    expect(rowLogText(entries).split('\n').join(' ')).not.toContain('rowKind')
  })

  it('writes no transition for a row whose saved snapshot has no rowKind, and saves the snapshot with it', async () => {
    const store = createMemoryStateStore()
    const first = createRowLog(store, () => iso(0))
    first.observeCore([kindRow(STORY, 'story', 'ready')])
    await first.flush()
    // A snapshot as the log saved it before STL-5: the same fields without rowKind.
    const saved = (await store.getAllRecords(ROW_LOG_SNAPSHOT_SET))[OPTION]
    if (typeof saved !== 'object' || saved === null) throw new Error('no saved snapshot')
    const old = Object.fromEntries(Object.entries(saved).filter(([name]) => name !== 'rowKind'))
    await store.putRecords(ROW_LOG_SNAPSHOT_SET, { [OPTION]: old })
    expect((await store.getAllRecords(ROW_LOG_SNAPSHOT_SET))[OPTION]).not.toHaveProperty('rowKind')

    const restarted = createRowLog(store, () => iso(1))
    await restarted.start()
    restarted.observeCore([kindRow(STORY, 'story', 'ready')])
    await restarted.flush()
    expect(await restarted.read(OPTION)).toHaveLength(1)
    expect(await store.getAllRecords(ROW_LOG_SNAPSHOT_SET)).toMatchObject({ [OPTION]: { rowKind: 'story' } })
  })
})
