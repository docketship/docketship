// docketship#1930: the pure half of the heal record. A repair writes `heal:<invariant>` keyed on subject and cause; one repair per subject and invariant per 24 h.
import { describe, expect, it } from 'vitest'
import { AutomationRecordSchema, type AutomationRecord } from '../../../src/core/model.js'
import { HEAL_CAP_MS, HEAL_WINDOW_DAYS, healBlocked, healCounts, healRecord, healRule, isHealRule } from '../../../src/core/heal.js'

const NOW = new Date('2026-11-05T12:00:00.000Z')
const NO_REPAIRS = { 'record-not-final': 0, 'issue-stale': 0, 'claim-stuck': 0, 'merge-stalled': 0, 'batch-tree-mismatch': 0, 'batch-failed': 0, 'queue-ejected': 0, superseded: 0, 'cause-cleared': 0, 'merge-cause-cleared': 0, 'closed-with-open-pr': 0, 'epic-closed-unverified': 0, 'ci-startup-failure': 0, 'question-on-closed-story': 0, 'question-on-closed-pr': 0, 'status-review-settle-finished': 0, 'status-review-settle-replaced': 0, 'status-review-restart-review': 0, 'status-review-retry-start': 0, 'ready-not-started': 0, 'checks-disagree': 0, 'hub-resource': 0 }
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString()
const rec = (subject: string, invariant: string, cause: string, hours: number): AutomationRecord => ({ threadId: subject, rule: healRule(invariant), key: cause, value: null, at: ago(hours) })

describe('heal rule names', () => {
  it('names a heal rule heal:<invariant>', () => {
    expect(healRule('cause-cleared')).toBe('heal:cause-cleared')
    expect(isHealRule('heal:superseded')).toBe(true)
    expect(isHealRule('fix')).toBe(false)
    expect(isHealRule('heal:')).toBe(false)
  })

  it('is a rule the automation record schema accepts', () => {
    expect(AutomationRecordSchema.safeParse(rec('story:acme/widgets#1', 'cause-cleared', 'quota', 1)).success).toBe(true)
    expect(AutomationRecordSchema.safeParse({ ...rec('story:acme/widgets#1', 'x', 'y', 1), rule: 'heal:' }).success).toBe(false)
    expect(AutomationRecordSchema.safeParse({ ...rec('story:acme/widgets#1', 'x', 'y', 1), rule: 'not-a-rule' }).success).toBe(false)
  })

  it('builds the record keyed on subject (threadId) and cause (key)', () => {
    expect(healRecord({ subject: 'story:acme/widgets#1', invariant: 'cause-cleared', cause: 'quota', at: NOW.toISOString() })).toEqual({
      threadId: 'story:acme/widgets#1',
      rule: 'heal:cause-cleared',
      key: 'quota',
      value: null,
      at: NOW.toISOString(),
    })
  })
})

describe('healBlocked: one repair per subject and invariant per 24 h', () => {
  const subject = 'story:acme/widgets#1'
  it('blocks a second repair of the same subject and invariant inside 24 h', () => {
    expect(healBlocked([rec(subject, 'cause-cleared', 'quota', 23)], subject, 'cause-cleared', NOW)).toBe(true)
  })
  it('allows it at 24 h and later', () => {
    expect(HEAL_CAP_MS).toBe(24 * 3_600_000)
    expect(healBlocked([rec(subject, 'cause-cleared', 'quota', 24)], subject, 'cause-cleared', NOW)).toBe(false)
    expect(healBlocked([rec(subject, 'cause-cleared', 'quota', 30)], subject, 'cause-cleared', NOW)).toBe(false)
  })
  it('counts a different cause of the same subject and invariant against the cap', () => {
    expect(healBlocked([rec(subject, 'cause-cleared', 'quota', 1)], subject, 'cause-cleared', NOW)).toBe(true)
  })
  it('ignores another subject, another invariant, and other rules', () => {
    const other: AutomationRecord = { threadId: subject, rule: 'fix', key: 'sha', value: null, at: ago(1) }
    expect(healBlocked([rec('story:acme/widgets#2', 'cause-cleared', 'quota', 1), rec(subject, 'superseded', 'quota', 1), other], subject, 'cause-cleared', NOW)).toBe(false)
  })
})

describe('healCounts: records by invariant over the last 7 days', () => {
  it('counts per invariant and drops records older than 7 days', () => {
    expect(HEAL_WINDOW_DAYS).toBe(7)
    const records = [
      rec('story:acme/widgets#1', 'cause-cleared', 'a', 1),
      rec('story:acme/widgets#2', 'cause-cleared', 'a', 100),
      rec('story:acme/widgets#3', 'superseded', 'b', 167),
      rec('story:acme/widgets#4', 'superseded', 'b', 169),
      { threadId: 't', rule: 'fix', key: null, value: null, at: ago(1) } as AutomationRecord,
    ]
    expect(healCounts(records, NOW)).toEqual({ ...NO_REPAIRS, 'cause-cleared': 2, superseded: 1 })
  })
  it('lists every invariant of the spec at 0 with no heal records', () => {
    expect(healCounts([], NOW)).toEqual(NO_REPAIRS)
  })
})
