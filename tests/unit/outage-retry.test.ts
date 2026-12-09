// docketship#4067: a run that failed on a transient outage (the API or a gateway in front of it did not respond) re-tries once on its own after the outage window. The card shows only if that retry also fails.
import { describe, expect, it } from 'vitest'
import { isOutageError, OUTAGE_RETRY_RULE, OUTAGE_WINDOW_MS, outageHolds, pickOutageRetries } from '../../src/core/outage-retry.js'
import type { AutomationRecord, PrSnapshot, Row } from '../../src/core/model.js'

const KEY = 'pr:o/r#2129'
const HEAD = 'c'.repeat(40)
const T0 = Date.parse('2026-11-21T10:00:00.000Z')
const ERROR = 'Claude sent nothing for 10 minutes. The API or a gateway in front of it is not responding.'
const row = (over: { error?: string; outageAt?: string | null; facts?: unknown; kind?: Row['kind'] } = {}): Row => ({
  key: over.kind === 'story' ? 'story:o/r#5' : KEY, kind: over.kind ?? 'pr', repo: 'o/r',
  state: { kind: 'busy', facts: over.facts ?? { kind: 'red', why: ['checks'] }, work: { kind: 'ended', thread: { threadId: 'th-1' }, draining: false, ending: { kind: 'errored', status: 'failed', error: over.error ?? ERROR, ...(over.outageAt === null ? {} : { outageAt: over.outageAt ?? new Date(T0).toISOString() }) }, launch: { threadId: 'th-1', kind: 'fix' } } },
  presentation: { section: 'needs-you', actions: [] },
}) as unknown as Row
const pr = { key: KEY, headSha: HEAD, baseRef: 'develop', headRef: 'story/5' } as unknown as PrSnapshot
const input = (rows: Row[], over: { automation?: AutomationRecord[]; nowMs?: number; autostart?: boolean } = {}) => ({ rows, prs: [pr], automation: over.automation ?? [], nowMs: over.nowMs ?? T0 + OUTAGE_WINDOW_MS + 1, policyOf: () => (over.autostart === false ? undefined : { autostart: { labels: [] } }) as never, queued: () => false })
const spent = (): AutomationRecord => ({ rule: OUTAGE_RETRY_RULE, threadId: 'th-1', key: KEY, value: null, at: new Date(T0 + OUTAGE_WINDOW_MS).toISOString() }) as AutomationRecord

describe('isOutageError', () => {
  it.each([ERROR, 'Claude API unknown.', 'API Error: 529 overloaded_error', 'upstream connect error 503', 'Bad gateway (502)'])('%s is a transient outage', (text) => expect(isOutageError(text)).toBe(true))
  it.each(['You hit your weekly limit; resets 8am', 'tool_use ids were found without tool_result blocks', ''])('%s is not', (text) => expect(isOutageError(text)).toBe(false))
})

describe('pickOutageRetries', () => {
  it('picks a PR whose run failed in an outage once the window passed, with its head sha', () => {
    expect(pickOutageRetries(input([row()]))).toEqual([{ key: KEY, threadId: 'th-1', headSha: HEAD }])
  })
  it('waits inside the window', () => {
    expect(pickOutageRetries(input([row()], { nowMs: T0 + OUTAGE_WINDOW_MS - 1 }))).toEqual([])
  })
  it('retries once: a record for the thread ends the pick', () => {
    expect(pickOutageRetries(input([row()], { automation: [spent()] }))).toEqual([])
  })
  it('skips a failure that is no outage, a row with no outage time, a green PR and a repo with no autostart', () => {
    expect(pickOutageRetries(input([row({ error: 'tool_use ids were found without tool_result blocks' })]))).toEqual([])
    expect(pickOutageRetries(input([row({ outageAt: null })]))).toEqual([])
    expect(pickOutageRetries(input([row({ facts: { kind: 'mergeable' } })]))).toEqual([])
    expect(pickOutageRetries(input([row()], { autostart: false }))).toEqual([])
  })
})

describe('outageHolds', () => {
  it('holds the card of a run that failed in an outage until its one retry is spent', () => {
    expect(outageHolds(row().state, [])).toBe(true)
    expect(outageHolds(row().state, [spent()])).toBe(false)
  })
  it('holds nothing for another failure or a row that is not in an outage ending', () => {
    expect(outageHolds(row({ error: 'tool_use ids were found without tool_result blocks', outageAt: null }).state, [])).toBe(false)
    expect(outageHolds({ kind: 'idle', facts: { kind: 'red', why: [] }, t3: 'ok' } as unknown as Row['state'], [])).toBe(false)
  })
})
