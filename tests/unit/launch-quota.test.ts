import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Ending, Row, SubjectKey } from '../../src/core/model.js'
import { instanceHasRoom, relaunchInstanceOf, blockedInstances, effectiveBlockedLanes, laneEventsOf, pickQuotaRelaunches, quotaLaneRecords, quotaRelaunchInstance } from '../../src/launch/quota.js'

const NOW = new Date('2026-10-24T20:00:00.000Z')
const iso = (offsetMin: number): string => new Date(NOW.getTime() + offsetMin * 60_000).toISOString()
const STORY: SubjectKey = 'story:o/r#1'

function endedRow(key: SubjectKey, threadId: string, ending: Ending, kind: Row['kind'] = 'story'): Row {
  return {
    key, kind, repo: 'o/r', title: 't', url: 'u', hidden: false, annotations: {}, presentation: { section: 'waiting', primary: 'open', actions: [] },
    state: { kind: 'busy', work: { kind: 'ended', thread: { threadId }, ending, draining: false }, facts: { kind: 'ready' } },
  } as unknown as Row
}
const quotaEnding = (lane: 'claude' | 'openrouter', resetAt: string | null = null): Ending => ({ kind: 'errored', status: 'failed', reason: 'quota', lane, resetAt })
const rec = (over: Partial<AutomationRecord>): AutomationRecord => ({ threadId: 't1', rule: 'quota-lane', key: 'openrouter', value: null, at: iso(-5), ...over })

describe('quotaLaneRecords', () => {
  it('records one quota-lane record per quota-errored thread, with the reset time', () => {
    const rows = [endedRow(STORY, 't1', quotaEnding('openrouter', '2026-10-26T00:00:00.000Z'))]
    expect(quotaLaneRecords({ rows, automation: [], now: NOW, laneOf: () => null })).toEqual([
      { threadId: 't1', rule: 'quota-lane', key: 'openrouter', value: '2026-10-26T00:00:00.000Z', at: NOW.toISOString() },
    ])
  })
  it('records nothing for a thread it already recorded', () => {
    const rows = [endedRow(STORY, 't1', quotaEnding('openrouter'))]
    expect(quotaLaneRecords({ rows, automation: [rec({})], now: NOW, laneOf: () => null })).toEqual([])
  })
  it('retains a later active reset when the new error has none', () => {
    const rows = [endedRow(STORY, 'new', quotaEnding('claude'))]
    const automation = [rec({ threadId: 'old', key: 'claude', value: iso(100) })]
    expect(quotaLaneRecords({ rows, automation, now: NOW, laneOf: () => null })).toEqual([
      { threadId: 'new', rule: 'quota-lane', key: 'claude', value: iso(100), at: NOW.toISOString() },
    ])
  })
  it('uses the new explicit reset when it is later than the active reset', () => {
    const rows = [endedRow(STORY, 'new', quotaEnding('claude', iso(120)))]
    const automation = [rec({ threadId: 'old', key: 'claude', value: iso(100) })]
    expect(quotaLaneRecords({ rows, automation, now: NOW, laneOf: () => null })[0]?.value).toBe(iso(120))
  })
  it('keeps a new explicit reset even when it is earlier than the old one', () => {
    const rows = [endedRow(STORY, 'new', quotaEnding('claude', iso(80)))]
    const automation = [rec({ threadId: 'old', key: 'claude', value: iso(100) })]
    expect(quotaLaneRecords({ rows, automation, now: NOW, laneOf: () => null })[0]?.value).toBe(iso(80))
  })
  it('does not revive a reset cleared by a lane-ok record', () => {
    const rows = [endedRow(STORY, 'new', quotaEnding('claude'))]
    const automation = [rec({ threadId: 'old', key: 'claude', value: iso(100), at: iso(-10) }), rec({ rule: 'lane-ok', key: 'claude', at: iso(-5) })]
    expect(quotaLaneRecords({ rows, automation, now: NOW, laneOf: () => null })[0]?.value).toBeNull()
  })
  it('keeps the one-hour probe when the active reset is earlier or on another lane', () => {
    const rows = [endedRow(STORY, 'new', quotaEnding('claude'))]
    const automation = [rec({ key: 'claude', value: iso(30) }), rec({ key: 'openrouter', value: iso(120) })]
    expect(quotaLaneRecords({ rows, automation, now: NOW, laneOf: () => null })[0]?.value).toBeNull()
  })
  it('preserves a later explicit reset recorded earlier in the same tick', () => {
    const rows = [endedRow(STORY, 'first', quotaEnding('claude', iso(120))), endedRow('story:o/r#2', 'second', quotaEnding('claude'))]
    expect(quotaLaneRecords({ rows, automation: [], now: NOW, laneOf: () => null }).map((r) => r.value)).toEqual([iso(120), iso(120)])
  })
  it('records a lane-ok record when a thread launched after the block works on that lane', () => {
    const working = { ...endedRow('story:o/r#2', 't2', quotaEnding('claude')), state: { kind: 'busy', work: { kind: 'working', thread: { threadId: 't2' }, lastActivityAt: iso(0) }, facts: { kind: 'ready' } } } as unknown as Row
    const out = quotaLaneRecords({ rows: [working], automation: [rec({ at: iso(-30) })], now: NOW, laneOf: (id) => (id === 't2' ? 'openrouter' : null) })
    expect(out).toEqual([{ threadId: 't2', rule: 'lane-ok', key: 'openrouter', value: null, at: NOW.toISOString() }])
  })
})

describe('laneEventsOf', () => {
  it('turns quota-lane and lane-ok records into lane events', () => {
    expect(laneEventsOf([rec({ value: '2026-10-26T00:00:00.000Z' }), rec({ rule: 'lane-ok', key: 'claude', value: null })])).toEqual([
      { lane: 'openrouter', kind: 'quota', at: iso(-5), resetAt: '2026-10-26T00:00:00.000Z' },
      { lane: 'claude', kind: 'ok', at: iso(-5), resetAt: null },
    ])
  })
})

describe('pickQuotaRelaunches', () => {
  const failed = (lane: 'claude' | 'openrouter' = 'openrouter') => [endedRow(STORY, 't1', quotaEnding(lane))]

  it('relaunches a quota-errored row once when the other lane has room, and the record is what stops a second', () => {
    const automation = [rec({})]
    expect(pickQuotaRelaunches({ rows: failed(), automation, now: NOW })).toEqual([STORY])
    const after = [...automation, rec({ rule: 'quota-relaunch', key: STORY, at: iso(0) })]
    expect(pickQuotaRelaunches({ rows: failed(), automation: after, now: NOW })).toEqual([])
  })
  // docketship#4672: a relaunch the launch verb refused before it started anything is marked refused, and the pick does not count it toward the thread's one try or the row's cap.
  it('picks a row again when its quota-relaunch record is marked refused, and counts it toward no cap', () => {
    const refused = (n: number) => rec({ threadId: n === 0 ? 't1' : `old${n}`, rule: 'quota-relaunch', key: STORY, value: 'refused', at: iso(-n) })
    expect(pickQuotaRelaunches({ rows: failed(), automation: [rec({}), refused(0)], now: NOW })).toEqual([STORY])
    expect(pickQuotaRelaunches({ rows: failed(), automation: [rec({}), refused(0), refused(1), refused(2), refused(3)], now: NOW })).toEqual([STORY])
  })
  it('waits while both lanes are blocked', () => {
    const automation = [rec({ value: '2026-10-26T00:00:00.000Z' }), rec({ key: 'claude', value: '2026-10-25T08:00:00.000Z' })]
    expect(pickQuotaRelaunches({ rows: failed(), automation, now: NOW })).toEqual([])
  })
  it('starts the row at the reset: the earlier block has expired, the other lane stays out', () => {
    const automation = [rec({ key: 'claude', value: '2026-10-25T08:00:00.000Z' }), rec({ threadId: 't1', value: '2026-10-24T19:59:00.000Z' })]
    expect(pickQuotaRelaunches({ rows: failed(), automation, now: NOW, overflow: true })).toEqual([STORY])
  })
  // docketship#1186: with overflow off, the openrouter lane being open does not restart a story whose Claude lane is still blocked.
  it('waits for the claude lane to reopen when overflow is not enabled', () => {
    const automation = [rec({ key: 'claude', value: '2026-10-25T08:00:00.000Z' })]
    expect(pickQuotaRelaunches({ rows: failed('claude'), automation, now: NOW })).toEqual([])
    expect(pickQuotaRelaunches({ rows: failed('claude'), automation, now: NOW, overflow: true })).toEqual([STORY])
  })
  it('relaunches on the claude lane once its block has passed, overflow or not', () => {
    const automation = [rec({ key: 'claude', value: '2026-10-24T19:59:00.000Z' })]
    expect(pickQuotaRelaunches({ rows: failed('claude'), automation, now: NOW })).toEqual([STORY])
  })
  it('stops after three relaunches of one story', () => {
    const automation = [rec({}), ...[1, 2, 3].map((n) => rec({ threadId: `old${n}`, rule: 'quota-relaunch', key: STORY, at: iso(-n) }))]
    expect(pickQuotaRelaunches({ rows: failed(), automation, now: NOW })).toEqual([])
  })
  it('ignores an ending that is not a quota error', () => {
    const rows = [endedRow(STORY, 't1', { kind: 'errored', status: 'failed' })]
    expect(pickQuotaRelaunches({ rows, automation: [], now: NOW })).toEqual([])
  })

  // docketship#3850: a PR row and an epic row whose thread ended on a quota error are relaunched as a story is, under the same record and cap.
  describe.each([['pr', 'pr:o/r#2'], ['epic', 'epic:o/r#3']] as const)('a %s row', (kind, key) => {
    const rows = [endedRow(key, 't1', quotaEnding('openrouter'), kind)]
    it('is picked once, and the quota-relaunch record stops a second', () => {
      const automation = [rec({})]
      expect(pickQuotaRelaunches({ rows, automation, now: NOW })).toEqual([key])
      expect(pickQuotaRelaunches({ rows, automation: [...automation, rec({ rule: 'quota-relaunch', key, at: iso(0) })], now: NOW })).toEqual([])
    })
    it('stops after three relaunches', () => {
      const automation = [rec({}), ...[1, 2, 3].map((n) => rec({ threadId: `old${n}`, rule: 'quota-relaunch', key, at: iso(-n) }))]
      expect(pickQuotaRelaunches({ rows, automation, now: NOW })).toEqual([])
    })
    it('waits while both lanes are blocked', () => {
      const automation = [rec({ value: '2026-10-26T00:00:00.000Z' }), rec({ key: 'claude', value: '2026-10-25T08:00:00.000Z' })]
      expect(pickQuotaRelaunches({ rows, automation, now: NOW })).toEqual([])
    })
  })
  it('leaves a row of another kind alone', () => {
    const rows = [endedRow('env:o/r#4', 't1', quotaEnding('openrouter'), 'env' as Row['kind'])]
    expect(pickQuotaRelaunches({ rows, automation: [rec({})], now: NOW })).toEqual([])
  })
})

describe('per-account quota blocks (docketship#3803)', () => {
  const inst = (key: string, over: Partial<AutomationRecord> = {}): AutomationRecord => rec({ rule: 'quota-instance', key, threadId: `t-${key}`, ...over })
  const both = ['claudeAgent_a', 'claudeAgent_b']

  it('writes a quota-instance record beside the quota-lane record when the instance is known', () => {
    const rows = [endedRow(STORY, 't1', quotaEnding('claude', iso(90)))]
    const out = quotaLaneRecords({ rows, automation: [], now: NOW, laneOf: () => null, instanceOf: () => 'claudeAgent_a' })
    expect(out.map((r) => [r.rule, r.key, r.value])).toEqual([['quota-lane', 'claude', iso(90)], ['quota-instance', 'claudeAgent_a', iso(90)]])
  })
  it('blocks an account until its reset, then not', () => {
    const automation = [inst('claudeAgent_a', { value: iso(90) })]
    expect([...blockedInstances(automation, NOW).keys()]).toEqual(['claudeAgent_a'])
    expect(blockedInstances(automation, new Date(NOW.getTime() + 91 * 60_000)).size).toBe(0)
  })
  it('blocks the claude lane only when every known account is blocked', () => {
    const one = [rec({ threadId: 't-claudeAgent_a', key: 'claude' }), inst('claudeAgent_a')]
    expect(effectiveBlockedLanes(one, NOW, both).claude).toBeUndefined()
    const all = [...one, rec({ threadId: 't-claudeAgent_b', key: 'claude' }), inst('claudeAgent_b')]
    expect(effectiveBlockedLanes(all, NOW, both).claude).toBeDefined()
  })
  it('keeps a lane-only record meaning lane blocked', () => {
    expect(effectiveBlockedLanes([rec({ key: 'claude' })], NOW, both).claude).toBeDefined()
  })
  it('picks the unblocked account with the most room, else the first', () => {
    const automation = [inst('claudeAgent_a')]
    const three = ['claudeAgent_a', 'claudeAgent_b', 'claudeAgent_c']
    expect(quotaRelaunchInstance({ automation, now: NOW, claudeInstances: three })).toBe('claudeAgent_b')
    expect(quotaRelaunchInstance({ automation, now: NOW, claudeInstances: three, roomOf: (id) => (id === 'claudeAgent_c' ? 70 : 20) })).toBe('claudeAgent_c')
  })
  it('names no account when every one is blocked or none is known', () => {
    expect(quotaRelaunchInstance({ automation: [inst('claudeAgent_a'), inst('claudeAgent_b')], now: NOW, claudeInstances: both })).toBeUndefined()
    expect(quotaRelaunchInstance({ automation: [inst('claudeAgent_a')], now: NOW })).toBeUndefined()
  })
  it('relaunches a quota-errored row while one account has room, and waits when all are blocked', () => {
    const rows = [endedRow(STORY, 't-claudeAgent_a', quotaEnding('claude'))]
    const a = [rec({ threadId: 't-claudeAgent_a', key: 'claude' }), inst('claudeAgent_a')]
    expect(pickQuotaRelaunches({ rows, automation: a, now: NOW, claudeInstances: both })).toEqual([STORY])
    const b = [...a, rec({ threadId: 't-claudeAgent_b', key: 'claude' }), inst('claudeAgent_b')]
    expect(pickQuotaRelaunches({ rows, automation: b, now: NOW, claudeInstances: both })).toEqual([])
  })
})

// docketship#3850: #3809 began writing a `quota-instance` record on 2026-11-18. A thread that ended on quota before then has only the `quota-lane` record,
// which blocks the whole claude lane until its reset, so 15 story rows sat on "Waiting on quota" while a second account had room.
describe('a claude quota-lane record with no quota-instance record (docketship#3850)', () => {
  const both = ['claudeAgent_a', 'claudeAgent_b']
  const rows = [endedRow(STORY, 't1', quotaEnding('claude', iso(600)))]
  const laneOnly = [rec({ threadId: 't1', key: 'claude', value: iso(600), at: iso(-60) })]
  const withNew = (automation: AutomationRecord[]) => [...automation, ...quotaLaneRecords({ rows, automation, now: NOW, laneOf: () => null, instanceOf: () => 'claudeAgent_a' })]

  it('blocks the whole lane when no instance record exists (the live state before the fix)', () => {
    expect(pickQuotaRelaunches({ rows, automation: laneOnly, now: NOW, claudeInstances: both })).toEqual([])
  })
  it('writes the missing quota-instance record from the instance the thread ran on, keeping the lane record\'s reset', () => {
    const out = quotaLaneRecords({ rows, automation: laneOnly, now: NOW, laneOf: () => null, instanceOf: () => 'claudeAgent_a' })
    expect(out.map((r) => [r.threadId, r.rule, r.key, r.value])).toEqual([['t1', 'quota-instance', 'claudeAgent_a', iso(600)]])
  })
  it('then blocks that account only, so the row is picked while another account has room', () => {
    expect(pickQuotaRelaunches({ rows, automation: withNew(laneOnly), now: NOW, claudeInstances: both })).toEqual([STORY])
  })
  it('waits when the only known account is the blocked one', () => {
    expect(pickQuotaRelaunches({ rows, automation: withNew(laneOnly), now: NOW, claudeInstances: ['claudeAgent_a'] })).toEqual([])
  })
  it('writes nothing when the thread\'s account is unknown, so the lane stays blocked', () => {
    expect(quotaLaneRecords({ rows, automation: laneOnly, now: NOW, laneOf: () => null })).toEqual([])
  })
  it('writes the record once', () => {
    expect(quotaLaneRecords({ rows, automation: withNew(laneOnly), now: NOW, laneOf: () => null, instanceOf: () => 'claudeAgent_a' })).toEqual([])
  })
})

// docketship#4212: a story row with an attempt group shows the busiest attempt, so an attempt that ended on a quota error never reads as the story's failure. The quota rules read each attempt on its own.
describe('an attempt that ends on a quota error (docketship#4212)', () => {
  const A1: SubjectKey = 'attempt:o/r#1/a1'
  const A2: SubjectKey = 'attempt:o/r#1/a2'
  const working = (threadId: string) => ({ kind: 'working', thread: { threadId }, lastActivityAt: iso(-1) }) as never
  const ended = (threadId: string, ending: Ending) => ({ kind: 'ended', thread: { threadId }, ending, draining: false }) as never
  const attempt = (index: number, subject: SubjectKey, threadId: string, work: unknown) => ({ index, subject, threadId, branch: `story/1-t-a${index}`, model: 'claude-sonnet-5-5', work, pr: null })
  /** The story row of a group: the busiest attempt's Work, and each attempt under `attempts`. */
  function groupRow(attempts: ReturnType<typeof attempt>[]): Row {
    const first = attempts[0]!
    return { ...endedRow(STORY, first.threadId, quotaEnding('claude')), attempts, state: { kind: 'busy', work: first.work, facts: { kind: 'ready' } } } as unknown as Row
  }
  const oneEnded = () => [groupRow([attempt(1, A1, 'w1', working('w1')), attempt(2, A2, 't2', ended('t2', quotaEnding('claude')))])]

  it('is picked under its own attempt subject while its sibling works, and never as the story', () => {
    expect(pickQuotaRelaunches({ rows: oneEnded(), automation: [rec({ threadId: 't2', key: 'claude', value: iso(-1) })], now: NOW })).toEqual([A2])
  })
  it('is picked once: the quota-relaunch record keyed by the attempt subject stops a second', () => {
    const automation = [rec({ threadId: 't2', key: 'claude', value: iso(-1) }), rec({ threadId: 't2', rule: 'quota-relaunch', key: A2, at: iso(0) })]
    expect(pickQuotaRelaunches({ rows: oneEnded(), automation, now: NOW })).toEqual([])
  })
  it('stops after three relaunches of one attempt', () => {
    const automation = [rec({ threadId: 't2', key: 'claude', value: iso(-1) }), ...[1, 2, 3].map((n) => rec({ threadId: `old${n}`, rule: 'quota-relaunch', key: A2, at: iso(-n) }))]
    expect(pickQuotaRelaunches({ rows: oneEnded(), automation, now: NOW })).toEqual([])
  })
  it('picks each ended attempt of a group whose attempts all ended on quota, and not the story', () => {
    const rows = [groupRow([attempt(1, A1, 't1', ended('t1', quotaEnding('claude'))), attempt(2, A2, 't2', ended('t2', quotaEnding('claude')))])]
    expect(pickQuotaRelaunches({ rows, automation: [rec({ threadId: 't1', key: 'claude', value: iso(-1) })], now: NOW })).toEqual([A1, A2])
  })
  it('leaves an attempt that ended on another error alone', () => {
    const rows = [groupRow([attempt(1, A1, 'w1', working('w1')), attempt(2, A2, 't2', ended('t2', { kind: 'errored', status: 'failed' }))])]
    expect(pickQuotaRelaunches({ rows, automation: [], now: NOW })).toEqual([])
  })
  it('waits while the lane its attempt ended on is blocked and overflow is off', () => {
    const automation = [rec({ threadId: 't2', key: 'claude', value: iso(60) })]
    expect(pickQuotaRelaunches({ rows: oneEnded(), automation, now: NOW })).toEqual([])
  })
  // docketship#4724: a kept or abandoned group has decided what happens to its attempts, so an attempt that ended on quota must not run again.
  const decidedRow = (decision: 'kept' | 'abandoned'): Row => {
    const row = groupRow([attempt(1, A1, 't1', ended('t1', quotaEnding('claude'))), attempt(2, A2, 't2', ended('t2', { kind: 'errored', status: 'failed' }))])
    return { ...row, attempts: row.attempts!.map((a) => (decision === 'kept' ? (a.index === 2 ? { ...a, kept: true as const } : a) : { ...a, abandoned: true as const })) }
  }
  const quotaT1 = [rec({ threadId: 't1', key: 'claude', value: iso(-1) })]
  it('is not picked when the owner kept another attempt of its group', () => {
    expect(pickQuotaRelaunches({ rows: [decidedRow('kept')], automation: quotaT1, now: NOW })).toEqual([])
  })
  it('is not picked when its group is stored as abandoned', () => {
    expect(pickQuotaRelaunches({ rows: [decidedRow('abandoned')], automation: quotaT1, now: NOW })).toEqual([])
  })
  it('is picked when its group has no stored decision, even if every attempt ended', () => {
    const row = groupRow([attempt(1, A1, 't1', ended('t1', quotaEnding('claude'))), attempt(2, A2, 't2', ended('t2', quotaEnding('claude')))])
    expect(pickQuotaRelaunches({ rows: [row], automation: quotaT1, now: NOW })).toEqual([A1, A2])
  })
  it('writes the quota-lane record for the ended attempt even though the story row shows its working sibling', () => {
    expect(quotaLaneRecords({ rows: oneEnded(), automation: [], now: NOW, laneOf: () => null })).toEqual([
      { threadId: 't2', rule: 'quota-lane', key: 'claude', value: null, at: NOW.toISOString() },
    ])
  })
})

// docketship#4673: an attempt relaunches on the instance it ran on only while that instance has room.
describe('instanceHasRoom', () => {
  const claude = ['claudeAgent', 'claudeAgent_b']
  it('is true for an instance nothing blocks', () => {
    expect(instanceHasRoom('claudeAgent_b', [], NOW, claude)).toBe(true)
  })
  it('is false for a Claude account whose quota block has not ended, and true for its sibling', () => {
    const automation = [rec({ rule: 'quota-instance', key: 'claudeAgent_b', value: iso(60) })]
    expect(instanceHasRoom('claudeAgent_b', automation, NOW, claude)).toBe(false)
    expect(instanceHasRoom('claudeAgent', automation, NOW, claude)).toBe(true)
  })
  it('is true again once the account\'s reset has passed', () => {
    expect(instanceHasRoom('claudeAgent_b', [rec({ rule: 'quota-instance', key: 'claudeAgent_b', value: iso(-1) })], NOW, claude)).toBe(true)
  })
  it('is false for an opencode instance while the openrouter lane is blocked, and true for a Claude account', () => {
    const automation = [rec({ rule: 'quota-lane', key: 'openrouter', value: iso(60) })]
    expect(instanceHasRoom('opencode', automation, NOW, claude)).toBe(false)
    expect(instanceHasRoom('claudeAgent', automation, NOW, claude)).toBe(true)
  })
  it('is true for an instance that serves no known lane', () => {
    expect(instanceHasRoom('somethingElse', [rec({ rule: 'quota-lane', key: 'openrouter', value: iso(60) })], NOW, claude)).toBe(true)
  })
})

describe('relaunchInstanceOf', () => {
  const claude = ['claudeAgent', 'claudeAgent_b']
  const blockedB = [rec({ rule: 'quota-instance', key: 'claudeAgent_b', value: iso(60) })]
  it('picks the instance the attempt ran on when it has room', () => {
    expect(relaunchInstanceOf({ candidates: ['claudeAgent_b', 'claudeAgent'], automation: [], now: NOW, claudeInstances: claude })).toBe('claudeAgent_b')
  })
  it('picks another instance that lists the model when the instance the attempt ran on is out of quota', () => {
    expect(relaunchInstanceOf({ candidates: ['claudeAgent_b', 'claudeAgent'], automation: blockedB, now: NOW, claudeInstances: claude })).toBe('claudeAgent')
  })
  it('keeps the first candidate when none has room, and answers undefined for no candidate', () => {
    const both = [...blockedB, rec({ threadId: 't2', rule: 'quota-instance', key: 'claudeAgent', value: iso(60) })]
    expect(relaunchInstanceOf({ candidates: ['claudeAgent_b', 'claudeAgent'], automation: both, now: NOW, claudeInstances: claude })).toBe('claudeAgent_b')
    expect(relaunchInstanceOf({ candidates: [], automation: [], now: NOW })).toBeUndefined()
  })
})
