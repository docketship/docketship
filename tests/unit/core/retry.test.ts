import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Ending, RowState } from '../../../src/core/model.js'
import { CONFIG_FAULT_PAUSE_MS } from '../../../src/core/config-block.js'
import { decideRetry, retryStateOf, stuckOf } from '../../../src/core/retry.js'

const ended = (ending: Ending): RowState => ({ kind: 'busy', work: { kind: 'ended', thread: { threadId: 't1' }, ending, draining: false }, facts: { kind: 'ready' } })

describe('stuckOf', () => {
  it('reads a plain errored run as stuck', () => {
    expect(stuckOf(ended({ kind: 'errored', status: 'failed' }))).toEqual({ kind: 'thread', threadId: 't1' })
  })
  it('reads a thread that ended without an ending as stuck (#1657)', () => {
    expect(stuckOf(ended({ kind: 'missing' }))).toEqual({ kind: 'thread', threadId: 't1' })
  })
  it('reads a thread that is still being nudged as not stuck (#1657)', () => {
    expect(stuckOf(ended({ kind: 'silent' }))).toBeNull()
  })
  it('reads a quota-errored run as not stuck: the quota rule relaunches it (#817)', () => {
    expect(stuckOf(ended({ kind: 'errored', status: 'failed', reason: 'quota', lane: 'openrouter', resetAt: null }))).toBeNull()
  })
  it('reads a config-blocked launch as not stuck: the sweep retries it when the instance works again (#1045)', () => {
    const blocked: RowState = {
      kind: 'busy',
      work: { kind: 'failed', launch: { threadId: 't1', kind: 'start' }, why: 'config-blocked', at: 't' },
      facts: { kind: 'ready' },
    }
    expect(stuckOf(blocked)).toBeNull()
  })
})

// docketship#1694: a launch that failed on a config fault after the row's retry ran no work, so the bridge retries it once the pause ends.
describe('a retry whose launch failed on a config fault', () => {
  const failed = (why: 't3-rejected' | 'worktree'): RowState => ({
    kind: 'busy',
    work: { kind: 'failed', launch: { threadId: 't2', kind: 'start' }, why, at: '2026-11-03T12:00:01.000Z' },
    facts: { kind: 'ready' },
  })
  const record = (value: string | null, at: string): AutomationRecord => ({ threadId: 't1', rule: 'retry', key: 'story:a/b#1', value, at })
  const open = () => ({ issue: { state: 'open' as const, labels: ['approved'], parked: [], closingPrs: [] }, autostart: { max: 3, labels: ['approved'] }, nowMs: Date.parse('2026-11-03T12:31:00.000Z') })

  it('reads retrying, and names the instant 30 minutes after the failure', () => {
    const records = [record(null, '2026-11-03T12:00:00.000Z'), record('failed', '2026-11-03T12:00:02.000Z')]
    expect(retryStateOf(records, 'story:a/b#1', failed('t3-rejected'), open())).toMatchObject({ retry: 'retrying' })
    expect(retryStateOf(records, 'story:a/b#1', failed('t3-rejected'), open()).retryAfter).toBe('2026-11-03T12:30:01.000Z')
  })
  it('reads exhausted for any other failure code, and names no instant', () => {
    const records = [record(null, '2026-11-03T12:00:00.000Z'), record('failed', '2026-11-03T12:00:02.000Z')]
    expect(retryStateOf(records, 'story:a/b#1', failed('worktree'), open())).toEqual({ retry: 'exhausted' })
  })
})

// docketship#1935: `retryStateOf` and `pickRetries` read one function, so the row's label and the bridge's pick cannot disagree.
describe('decideRetry', () => {
  const failedAt = '2026-11-03T12:00:01.000Z'
  const state: RowState = {
    kind: 'busy',
    work: { kind: 'failed', launch: { threadId: 't2', kind: 'start' }, why: 't3-rejected', at: failedAt },
    facts: { kind: 'ready' },
  }
  const record = (value: string | null, at: string): AutomationRecord => ({ threadId: 't1', rule: 'retry', key: 'story:a/b#1', value, at })
  const records = [record(null, '2026-11-03T12:00:00.000Z')]
  const issue = { state: 'open' as const, labels: ['approved'], parked: [] as string[], closingPrs: [] as Array<{ repo: string; number: number; url: string }> }
  const pr = { repo: 'a/b', number: 5, url: 'https://github.com/a/b/pull/5' }
  const after = Date.parse(failedAt) + CONFIG_FAULT_PAUSE_MS
  const ctx = (over: Partial<Parameters<typeof decideRetry>[2]> = {}): Parameters<typeof decideRetry>[2] => ({ issue, autostart: { max: 3, labels: ['approved'] }, nowMs: after, ...over })

  it('acts on a config-fault failure once the pause ends', () => {
    expect(decideRetry(records, state, ctx())).toEqual({ act: true, reason: null })
  })
  it('waits inside the pause', () => {
    expect(decideRetry(records, state, ctx({ nowMs: after - 1 }))).toEqual({ act: false, reason: 'config-fault pause' })
  })
  it('names an open closing PR as the reason', () => {
    expect(decideRetry(records, state, ctx({ issue: { ...issue, closingPrs: [pr] } }))).toEqual({ act: false, reason: 'open closing PR' })
  })
  it('names a parked question as the reason', () => {
    expect(decideRetry(records, state, ctx({ issue: { ...issue, parked: ['which repo?'] } }))).toEqual({ act: false, reason: 'parked' })
  })
  it('names a blocking label as the reason', () => {
    expect(decideRetry(records, state, ctx({ issue: { ...issue, labels: ['approved', 'needs-decision'] } }))).toEqual({ act: false, reason: 'blocking label needs-decision' })
  })
  it('retryStateOf reads retrying when the decision at the pause end acts, and null with the reason when it skips', () => {
    expect(retryStateOf(records, 'story:a/b#1', state, ctx())).toEqual({ retry: 'retrying', retryAfter: new Date(after).toISOString() })
    expect(retryStateOf(records, 'story:a/b#1', state, ctx({ issue: { ...issue, closingPrs: [pr] } }))).toEqual({ retry: null, retrySkip: 'open closing PR' })
  })
})
