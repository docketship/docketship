// #1015: `docketship audit --threads` classifies open threads from the row log, not from message text.
import { describe, expect, it } from 'vitest'
import { auditThreadsMain, classifyThreads, type OpenThread, type RowNow } from '../../../src/audit/threads-report.js'
import type { AutomationRecord } from '../../../src/core/model.js'

/** #1308: the audit reads each thread's age against a clock, so every case below passes its own `now`. */
const NOW = Date.parse('2026-10-31T04:12:00.000Z')
const thread = (over: Partial<OpenThread> = {}): OpenThread => ({ threadId: 't1', title: 'a thread', updatedAt: '2026-10-28T17:00:00.000Z', newestRun: 'completed', pendingRequestCount: 0, questionCancelled: false, ...over })
const row = (over: Partial<RowNow> = {}): RowNow => ({ section: 'needs-you', need: 'fix', label: 'Run failed', work: 'ended', at: '2026-10-28T17:00:00.000Z', ...over })
const input = (threads: OpenThread[], rows: Record<string, RowNow>, subjects: Record<string, string>, now = NOW, nudges: Record<string, AutomationRecord[]> = {}) =>
  classifyThreads(threads, (s) => rows[s] ?? null, (t) => subjects[t] ?? null, now, (t) => nudges[t] ?? [])
/** #1354: a sent nudge in the ledger's `automation` table. */
const nudge = (threadId: string, at: string, over: Partial<AutomationRecord> = {}): AutomationRecord => ({ threadId, rule: 'nudge', key: null, value: null, at, status: 'sent', attemptedAt: at, ...over })

describe('classifyThreads (#1015)', () => {
  it('a row that reads running with a live run is working', () => {
    const report = input([thread({ newestRun: 'running' })], { 'story:o/r#1': row({ section: 'running', need: null, label: 'Working', work: 'working' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]?.klass).toBe('working')
    expect(report.ok).toBe(true)
  })

  it('a row that reads running while its newest run is terminal is inconsistent', () => {
    const report = input([thread({ newestRun: 'completed' })], { 'story:o/r#1': row({ section: 'running', need: null, label: 'Working', work: 'working' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]?.klass).toBe('inconsistent')
    expect(report.verdicts[0]?.detail).toContain('newest run is completed')
    expect(report.ok).toBe(false)
  })

  it('a waiting row with a live run is inconsistent the other way', () => {
    const report = input([thread({ newestRun: 'running' })], { 'story:o/r#1': row({ section: 'needs-you' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]?.klass).toBe('inconsistent')
    expect(report.verdicts[0]?.detail).toContain('while a run is running')
  })

  it('a needs-you row over a live run with an open question is waiting on a person (#1035)', () => {
    // T3 keeps a run running while an AskUserQuestion is open, so needs-you over a running run is the expected shape.
    const report = input([thread({ newestRun: 'running', pendingRequestCount: 1 })], { 'story:o/r#1': row({ section: 'needs-you', need: 'answer', label: 'Asking: which color?' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]).toMatchObject({ klass: 'waiting-on-person' })
    expect(report.counts.inconsistent).toBe(0)
    expect(report.ok).toBe(true)
  })

  it('a needs-you row over a live run with no open question stays inconsistent (#1035)', () => {
    const report = input([thread({ newestRun: 'running', pendingRequestCount: 0 })], { 'story:o/r#1': row({ section: 'needs-you' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]).toMatchObject({ klass: 'inconsistent' })
  })

  it('a waiting row over a live run with an open question is still inconsistent: only needs-you expects a person (#1035)', () => {
    const report = input([thread({ newestRun: 'running', pendingRequestCount: 1 })], { 'story:o/r#1': row({ section: 'waiting', need: null, label: 'Waiting on checks' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]).toMatchObject({ klass: 'inconsistent' })
  })

  it('needs-you is waiting on a person, waiting is a typed wait, tidy is tidy', () => {
    const report = input(
      [thread({ threadId: 'a' }), thread({ threadId: 'b' }), thread({ threadId: 'c' })],
      { 'story:o/r#1': row({ section: 'needs-you', need: 'answer', label: 'James: apply it' }), 'story:o/r#2': row({ section: 'waiting', need: null, label: 'Waiting on checks' }), 'story:o/r#3': row({ section: 'tidy', need: null, label: 'Merged' }) },
      { a: 'story:o/r#1', b: 'story:o/r#2', c: 'story:o/r#3' },
    )
    expect(report.verdicts.map((v) => v.klass)).toEqual(['waiting-on-person', 'typed-wait', 'tidy'])
    expect(report.ok).toBe(true)
  })

  it('an untyped question in the last message does not matter when the row says needs-you', () => {
    // The 2026-10-28 regression: a message scrape called this outside the invariant; the row says a person is next.
    const report = input([thread()], { 'story:o/r#1': row({ section: 'needs-you', need: 'answer', label: 'James: run the pulumi up' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]?.klass).toBe('waiting-on-person')
    expect(report.ok).toBe(true)
  })

  it('a hand thread with a live run is working, not outside the invariant (#1028)', () => {
    const report = input([thread({ threadId: 'h', newestRun: 'running' })], {}, {})
    expect(report.verdicts[0]).toMatchObject({ klass: 'working' })
    expect(report.ok).toBe(true)
  })

  it('a thread with no launch row is a hand thread, and one whose subject has no transition is unknown', () => {
    const report = input([thread({ threadId: 'h' }), thread({ threadId: 'u' })], {}, { u: 'story:o/r#9' })
    expect(report.verdicts[0]).toMatchObject({ klass: 'hand', subject: null })
    expect(report.verdicts[1]).toMatchObject({ klass: 'unknown', subject: 'story:o/r#9' })
    expect(report.ok).toBe(false)
  })

  it('a hand thread whose question was cancelled and never resumed waits on a person (#1271)', () => {
    // `b52ab366`: interrupted run, a `user_input` T3 cancelled, no launch record and no row. Only a person can resume it.
    const report = input([thread({ threadId: 'h', newestRun: 'interrupted', questionCancelled: true })], {}, {})
    expect(report.verdicts[0]).toMatchObject({ klass: 'waiting-on-person', subject: null })
    expect(report.verdicts[0]?.detail).toContain('question was cancelled')
    expect(report.ok).toBe(true)
  })
})

describe('classifyThreads and silent endings (#1307)', () => {
  const prose = 'I looked at the config and updated the defaults.'
  const waiting = 'Opened the PR.\n\nWAITING ON JAMES: merge it (Claude cannot approve)'

  it('an open thread whose last message parses to silent counts under silent, and ok is false', () => {
    const report = input([thread({ lastAssistantText: prose })], { 'story:o/r#1': row({ section: 'needs-you', need: 'answer', label: 'James: look' }) }, { t1: 'story:o/r#1' })
    expect(report.counts.silent).toBe(1)
    expect(report.verdicts[0]).toMatchObject({ klass: 'waiting-on-person', silent: true })
    expect(report.ok).toBe(false)
  })

  it('a hand thread inside its idle window with a prose ending counts under silent too', () => {
    const report = input([thread({ threadId: 'h', lastAssistantText: prose })], {}, {})
    expect(report.counts.silent).toBe(1)
    expect(report.ok).toBe(false)
  })

  it('open threads whose endings all parse to a typed kind have silent 0', () => {
    const report = input(
      [thread({ threadId: 'a', lastAssistantText: waiting }), thread({ threadId: 'b', lastAssistantText: 'Which color?' }), thread({ threadId: 'c', lastAssistantText: 'Done.\n\n____\nYOU CAN SETTLE THIS ISSUE NOW.\n____' })],
      { 'story:o/r#1': row({ section: 'tidy', need: null, label: 'Done' }), 'story:o/r#2': row({ section: 'tidy', need: null, label: 'Done' }), 'story:o/r#3': row({ section: 'tidy', need: null, label: 'Done' }) },
      { a: 'story:o/r#1', b: 'story:o/r#2', c: 'story:o/r#3' },
    )
    expect(report.counts.silent).toBe(0)
    expect(report.ok).toBe(true)
  })

  it('a thread whose newest run is live is never counted silent', () => {
    const report = input([thread({ threadId: 'h', newestRun: 'running', lastAssistantText: prose })], {}, {})
    expect(report.counts.silent).toBe(0)
    expect(report.ok).toBe(true)
  })

  it('a thread whose newest run failed reads errored, not silent', () => {
    const report = input([thread({ threadId: 'h', newestRun: 'failed', lastAssistantText: prose })], {}, {})
    expect(report.counts.silent).toBe(0)
  })

  it('a thread with a pending request or a cancelled question reads question, not silent', () => {
    const pending = input([thread({ pendingRequestCount: 1, lastAssistantText: prose })], { 'story:o/r#1': row({ section: 'needs-you' }) }, { t1: 'story:o/r#1' })
    expect(pending.counts.silent).toBe(0)
    const cancelled = input([thread({ threadId: 'h', questionCancelled: true, lastAssistantText: prose })], {}, {})
    expect(cancelled.counts.silent).toBe(0)
  })

  it('a thread with no assistant message is not counted silent', () => {
    expect(input([thread({ lastAssistantText: null })], { 'story:o/r#1': row() }, { t1: 'story:o/r#1' }).counts.silent).toBe(0)
  })
})

describe('classifyThreads and a live or in-window thread (#1308)', () => {
  it('a thread whose newest run is running and whose subject has no row yet is working, not unknown', () => {
    const report = input([thread({ newestRun: 'running' })], {}, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]).toMatchObject({ klass: 'working', subject: 'story:o/r#1' })
    expect(report.verdicts[0]?.detail).toContain('no row yet')
    expect(report.counts.unknown).toBe(0)
    expect(report.ok).toBe(true)
  })

  it('a thread whose newest run completed less than the settle grace ago is working (settling), not inconsistent', () => {
    // The issue's evidence: a story #949 thread updated 4 minutes before the audit, newest run completed.
    const report = input([thread({ newestRun: 'completed', updatedAt: '2026-10-31T04:08:14.000Z' })], { 'story:o/r#1': row({ section: 'running', need: null, label: 'Working', work: 'working' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]).toMatchObject({ klass: 'working' })
    expect(report.verdicts[0]?.detail).toContain('settling')
    expect(report.counts.inconsistent).toBe(0)
    expect(report.ok).toBe(true)
  })

  it('a hand thread younger than its idle window is working, and ok is true when only such threads remain', () => {
    // The issue's evidence: hand threads `5187f595` and `3aa9aee0` updated 13 and 52 minutes before the audit.
    const report = input([thread({ threadId: 'h', updatedAt: '2026-10-31T03:59:00.000Z' })], {}, {})
    expect(report.verdicts[0]).toMatchObject({ klass: 'working' })
    expect(report.counts.hand).toBe(0)
    expect(report.ok).toBe(true)
  })

  it('a row reading running over a run that ended longer ago than the grace window is still inconsistent', () => {
    const report = input([thread({ newestRun: 'completed', updatedAt: '2026-10-31T03:30:00.000Z' })], { 'story:o/r#1': row({ section: 'running', need: null, label: 'Working', work: 'working' }) }, { t1: 'story:o/r#1' })
    expect(report.verdicts[0]).toMatchObject({ klass: 'inconsistent' })
    expect(report.verdicts[0]?.detail).toContain('newest run is completed')
    expect(report.ok).toBe(false)
  })

  it('a subject with no row and a terminal or absent newest run is still unknown', () => {
    const report = input([thread({ threadId: 'a', newestRun: 'completed' }), thread({ threadId: 'b', newestRun: null })], {}, { a: 'story:o/r#1', b: 'story:o/r#2' })
    expect(report.verdicts.map((v) => v.klass)).toEqual(['unknown', 'unknown'])
    expect(report.ok).toBe(false)
  })

  it('a hand thread idle longer than its window is still hand, and ok is false', () => {
    const report = input([thread({ threadId: 'h', updatedAt: '2026-10-31T02:00:00.000Z' })], {}, {})
    expect(report.verdicts[0]).toMatchObject({ klass: 'hand' })
    expect(report.counts.hand).toBe(1)
    expect(report.ok).toBe(false)
  })
})

describe('a hand thread with a nudge in the ledger (#1354)', () => {
  it('classes working while its newest nudge deadline is 40 minutes ahead, though its activity is past the idle window', () => {
    // Activity 02:00 ends the idle window at 04:00; the nudge sent 02:52 holds the bridge until 04:52, 40 minutes after NOW (04:12).
    const h = thread({ threadId: 'h', updatedAt: '2026-10-31T02:00:00.000Z', lastAssistantAt: '2026-10-31T02:00:00.000Z' })
    const report = input([h], {}, {}, NOW, { h: [nudge('h', '2026-10-31T02:52:00.000Z')] })
    expect(report.verdicts[0]).toMatchObject({ klass: 'working' })
    expect(report.verdicts[0]?.detail).toContain('nudge')
    expect(report.counts.hand).toBe(0)
    expect(report.ok).toBe(true)
  })

  it('classes hand when its newest nudge deadline passed and its activity is older than the idle window', () => {
    // The nudge sent 01:50 had its deadline at 03:50; activity 02:00 ended its window at 04:00; NOW is 04:12.
    const h = thread({ threadId: 'h', updatedAt: '2026-10-31T02:00:00.000Z', lastAssistantAt: '2026-10-31T01:40:00.000Z' })
    const report = input([h], {}, {}, NOW, { h: [nudge('h', '2026-10-31T01:50:00.000Z')] })
    expect(report.verdicts[0]).toMatchObject({ klass: 'hand' })
    expect(report.counts.hand).toBe(1)
    expect(report.ok).toBe(false)
  })

  it('ignores a nudge a person answered, so the thread reads its own activity window', () => {
    const h = thread({ threadId: 'h', updatedAt: '2026-10-31T02:00:00.000Z', lastAssistantAt: '2026-10-31T02:00:00.000Z', lastPersonMessageAt: '2026-10-31T03:00:00.000Z' })
    const report = input([h], {}, {}, NOW, { h: [nudge('h', '2026-10-31T02:30:00.000Z')] })
    expect(report.verdicts[0]).toMatchObject({ klass: 'hand' })
  })

  it('reads the nudge deadline through auditThreadsMain, so the CLI exits 0', async () => {
    const out: string[] = []
    const h = thread({ threadId: 'h', updatedAt: '2026-10-31T02:00:00.000Z', lastAssistantAt: '2026-10-31T02:00:00.000Z' })
    const code = await auditThreadsMain(['--threads'], {
      out: (t) => out.push(t), err: () => undefined, now: new Date(NOW),
      readThreads: () => [h],
      readLedger: () => ({ rowOf: () => null, subjectOf: () => null, nudgesOf: (t) => t === 'h' ? [nudge('h', '2026-10-31T02:52:00.000Z')] : [] }),
    })
    expect(code).toBe(0)
    expect(out.join('')).toContain('1  working')
  })
})

describe('a row-bound thread inside its nudge window (#1653)', () => {
  const prose = 'I looked at the config and updated the defaults.'
  const running = { 'story:o/r#1': row({ section: 'running', need: null, label: 'Ended, nudging (work ended)', work: 'ended' }) }
  const subjects = { t1: 'story:o/r#1' }
  // Activity 02:00 is past the settle grace; a nudge sent 03:00 holds the bridge until 05:00, 48 minutes after NOW (04:12).
  const ended = (over: Partial<OpenThread> = {}) => thread({ updatedAt: '2026-10-31T02:00:00.000Z', lastAssistantAt: '2026-10-31T02:00:00.000Z', lastAssistantText: prose, ...over })

  it('classes working and not silent while the newest nudge deadline is in the future', () => {
    const report = input([ended()], running, subjects, NOW, { t1: [nudge('t1', '2026-10-31T03:00:00.000Z')] })
    expect(report.verdicts[0]).toMatchObject({ klass: 'working', silent: false })
    expect(report.verdicts[0]?.detail).toContain('nudge')
    expect(report.counts).toMatchObject({ working: 1, inconsistent: 0, silent: 0 })
    expect(report.ok).toBe(true)
  })

  it('classes inconsistent and silent once the nudge deadline passed with no settle', () => {
    // The nudge sent 01:50 had its deadline at 03:50; NOW is 04:12.
    const report = input([ended({ lastAssistantAt: '2026-10-31T01:40:00.000Z' })], running, subjects, NOW, { t1: [nudge('t1', '2026-10-31T01:50:00.000Z')] })
    expect(report.verdicts[0]).toMatchObject({ klass: 'inconsistent', silent: true })
    expect(report.ok).toBe(false)
  })

  it('stays inconsistent and silent when the thread has no nudge at all', () => {
    const report = input([ended()], running, subjects)
    expect(report.verdicts[0]).toMatchObject({ klass: 'inconsistent', silent: true })
  })

  it('ignores a nudge a person answered, so the thread stays inconsistent', () => {
    const report = input([ended({ lastPersonMessageAt: '2026-10-31T03:30:00.000Z' })], running, subjects, NOW, { t1: [nudge('t1', '2026-10-31T03:00:00.000Z')] })
    expect(report.verdicts[0]).toMatchObject({ klass: 'inconsistent', silent: true })
  })

  it('keeps a needs-you row over a nudged thread as waiting on a person, and not silent', () => {
    const rows = { 'story:o/r#1': row({ section: 'needs-you', need: 'answer', label: 'James: look' }) }
    const report = input([ended()], rows, subjects, NOW, { t1: [nudge('t1', '2026-10-31T03:00:00.000Z')] })
    expect(report.verdicts[0]).toMatchObject({ klass: 'waiting-on-person', silent: false })
  })
})

describe('auditThreadsMain (#1015)', () => {
  const run = (threads: OpenThread[], rows: Record<string, RowNow>, subjects: Record<string, string>, now = new Date(NOW)) => {
    const out: string[] = []
    const err: string[] = []
    return auditThreadsMain(['--threads'], {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      now,
      readThreads: () => threads,
      readLedger: () => ({ rowOf: (s) => rows[s] ?? null, subjectOf: (t) => subjects[t] ?? null }),
    }).then((code) => ({ code, out: out.join(''), err: err.join('') }))
  }

  it('exits 0 when only in-window threads remain (#1308)', async () => {
    const { code, out } = await run([thread({ threadId: 'h', updatedAt: '2026-10-31T04:00:00.000Z' }), thread({ threadId: 'r', newestRun: 'running' })], {}, { r: 'story:o/r#1' })
    expect(code).toBe(0)
    expect(out).toContain('every open thread is working or waiting on a person.')
    expect(out).toContain('2  working')
  })

  it('exits 0 and says so when every thread is working or waiting on a person', async () => {
    const { code, out } = await run([thread()], { 'story:o/r#1': row() }, { t1: 'story:o/r#1' })
    expect(code).toBe(0)
    expect(out).toContain('every open thread is working or waiting on a person.')
    expect(out).toContain('1  waiting-on-person')
  })

  it('exits 1 and names the threads outside the invariant', async () => {
    const { code, out } = await run([thread({ threadId: 'h', title: 'Flux Progress Summary' })], {}, {})
    expect(code).toBe(1)
    expect(out).toContain('outside the invariant:')
    expect(out).toContain('(hand) h')
    expect(out).toContain('Flux Progress Summary')
  })

  it('lists a silent thread under the invariant breakers and counts it', async () => {
    const { code, out } = await run([thread({ lastAssistantText: 'Updated the defaults.' })], { 'story:o/r#1': row() }, { t1: 'story:o/r#1' })
    expect(code).toBe(1)
    expect(out).toContain('1  silent')
    expect(out).toContain('outside the invariant:')
  })

  it('rejects an unknown flag with usage', async () => {
    const err: string[] = []
    const code = await auditThreadsMain(['--threads', '--nope'], { out: () => undefined, err: (t) => err.push(t), readThreads: () => [], readLedger: () => ({ rowOf: () => null, subjectOf: () => null }) })
    expect(code).toBe(1)
    expect(err.join('')).toContain('usage: docketship audit --threads')
  })
})
