// docketship#2610 (reqts/self-healing.md): the pure half of the hub's escalation and visibility. A repeat of one invariant files a story; the page lists the last day's repairs.
import { describe, expect, it } from 'vitest'
import { HEAL_INVARIANTS, escalationDue, filingDue, healCounts, healEntries, healRecord, healRule, staleNoteOf, storyRule } from '../../../src/core/heal.js'
import type { AutomationRecord } from '../../../src/core/model.js'

const NOW = new Date('2026-11-09T12:00:00Z')
const NO_REPAIRS = { 'record-not-final': 0, 'issue-stale': 0, 'claim-stuck': 0, 'merge-stalled': 0, 'batch-tree-mismatch': 0, 'batch-failed': 0, 'queue-ejected': 0, superseded: 0, 'cause-cleared': 0, 'merge-cause-cleared': 0, 'closed-with-open-pr': 0, 'epic-closed-unverified': 0, 'ci-startup-failure': 0, 'question-on-closed-story': 0, 'question-on-closed-pr': 0, 'status-review-settle-finished': 0, 'status-review-settle-replaced': 0, 'status-review-restart-review': 0, 'status-review-retry-start': 0, 'ready-not-started': 0, 'checks-disagree': 0, 'hub-resource': 0 }
const H = 3_600_000
const at = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * H).toISOString()
const heal = (invariant: string, subject: string, hoursAgo: number, cause = 'c'): AutomationRecord => healRecord({ subject, invariant, cause, at: at(hoursAgo) })

describe('healRecord carries the reversal in value', () => {
  it('keeps value null without a reversal and holds the reversal text when given', () => {
    expect(healRecord({ subject: 's', invariant: 'x', cause: 'c', at: at(0) }).value).toBeNull()
    expect(healRecord({ subject: 's', invariant: 'x', cause: 'c', at: at(0), reversal: 'Reopen it' }).value).toBe('Reopen it')
  })
})

describe('escalationDue: 3 records across subjects in 24 h, or one subject twice in 7 days', () => {
  it('is false for two records of two subjects', () => {
    expect(escalationDue([heal('x', 'a', 1), heal('x', 'b', 2)], 'x', NOW)).toBe(false)
  })
  it('is true for three records in 24 h', () => {
    expect(escalationDue([heal('x', 'a', 1), heal('x', 'b', 2), heal('x', 'c', 3)], 'x', NOW)).toBe(true)
  })
  it('ignores a record older than 24 h for the three-record count', () => {
    expect(escalationDue([heal('x', 'a', 1), heal('x', 'b', 2), heal('x', 'c', 25)], 'x', NOW)).toBe(false)
  })
  it('is true when one subject repaired twice inside 7 days', () => {
    expect(escalationDue([heal('x', 'a', 1), heal('x', 'a', 30)], 'x', NOW)).toBe(true)
    expect(escalationDue([heal('x', 'a', 1), heal('x', 'a', 24 * 8)], 'x', NOW)).toBe(false)
  })
  // docketship#4466: a cap that counts per cause writes one record per thread, and the threads of one closed story are one repair of that story.
  it('counts the records of one subject less than 24 h apart as one repair', () => {
    expect(escalationDue([heal('x', 'a', 1, 't1'), heal('x', 'a', 1, 't2')], 'x', NOW)).toBe(false)
    expect(escalationDue([heal('x', 'a', 1, 't1'), heal('x', 'a', 1, 't2'), heal('x', 'a', 2, 't3'), heal('x', 'b', 3)], 'x', NOW)).toBe(false)
    expect(escalationDue([heal('x', 'a', 1, 't1'), heal('x', 'a', 24, 't2')], 'x', NOW)).toBe(false)
  })
  it('is true when one subject repaired twice 24 h or more apart, whatever the order of the records', () => {
    expect(escalationDue([heal('x', 'a', 1), heal('x', 'a', 25)], 'x', NOW)).toBe(true)
    expect(escalationDue([heal('x', 'a', 25), heal('x', 'a', 1)], 'x', NOW)).toBe(true)
    expect(escalationDue([heal('x', 'a', 30, 't1'), heal('x', 'a', 29, 't2'), heal('x', 'a', 1)], 'x', NOW)).toBe(true)
  })
  // docketship#5355: story #5041 filed `superseded` with prediction#1782's daily records and #5054 fixed that repeat. The records stayed in the 7-day window, so one later
  // repair of another subject (prediction#2250) met "one subject twice in 7 days" again and filed the same story a second time.
  const filed = (hoursAgo: number): AutomationRecord => healRecord({ subject: 'invariant:x', invariant: 'x:story', cause: 'https://github.com/o/r/issues/9', at: at(hoursAgo) })
  it('leaves out the repairs a filed story already holds', () => {
    expect(filingDue([heal('x', 'a', 24 * 6), heal('x', 'a', 24 * 4), heal('x', 'a', 72), filed(72 - 0.01), heal('x', 'b', 1)], 'x', NOW)).toBe(false)
    expect(filingDue([heal('x', 'a', 30), heal('x', 'b', 29), heal('x', 'c', 28), filed(27), heal('x', 'd', 1)], 'x', NOW)).toBe(false)
  })
  it('superseded: two repairs of one subject before the filed story and one of another subject after it file nothing; two of that subject after it file', () => {
    const story = healRecord({ subject: 'invariant:superseded', invariant: 'superseded:story', cause: 'https://github.com/o/r/issues/9', at: at(24 * 3 - 0.01) })
    const before = [heal('superseded', 'story:acme/app#1782', 24 * 4, 'worktree'), heal('superseded', 'story:acme/app#1782', 24 * 3, 'worktree')]
    expect(filingDue([...before, story, heal('superseded', 'story:acme/app#2250', 1, 't3-unreachable')], 'superseded', NOW)).toBe(false)
    expect(escalationDue([...before, heal('superseded', 'story:acme/app#2250', 1, 't3-unreachable')], 'superseded', NOW)).toBe(true)
    expect(filingDue([...before, story, heal('superseded', 'story:acme/app#2250', 26, 't3-unreachable'), heal('superseded', 'story:acme/app#2250', 1, 't3-unreachable')], 'superseded', NOW)).toBe(true)
  })
  it('files again for repairs that repeat after the filed story', () => {
    expect(filingDue([heal('x', 'a', 24 * 6), heal('x', 'a', 24 * 4), filed(24 * 4 - 0.01), heal('x', 'b', 48), heal('x', 'b', 1)], 'x', NOW)).toBe(true)
    expect(filingDue([heal('x', 'a', 30), filed(29), heal('x', 'b', 3), heal('x', 'c', 2), heal('x', 'd', 1)], 'x', NOW)).toBe(true)
  })
  it('reads only its own invariant\'s filed story as the cutoff, and escalationDue still counts every repair for the open story\'s comment', () => {
    const other = healRecord({ subject: 'invariant:y', invariant: 'y:story', cause: 'u', at: at(10) })
    expect(filingDue([heal('x', 'a', 30), other, heal('x', 'a', 1)], 'x', NOW)).toBe(true)
    expect(escalationDue([heal('x', 'a', 24 * 6), heal('x', 'a', 24 * 4), filed(24 * 4 - 0.01), heal('x', 'b', 1)], 'x', NOW)).toBe(true)
  })
  it('counts only its own invariant, and never a story-filing record', () => {
    expect(escalationDue([heal('y', 'a', 1), heal('y', 'b', 2), heal('y', 'c', 3)], 'x', NOW)).toBe(false)
    expect(escalationDue([heal('x', 'a', 1), heal('x:story', 'x', 2), heal('x:story', 'x', 3)], 'x', NOW)).toBe(false)
  })
})

describe('healEntries and healCounts leave story-filing records out of the repairs', () => {
  const records = [heal('x', 'a', 1, 'cause-a'), heal('x:story', 'x', 1, 'https://github.com/o/r/issues/9'), heal('y', 'b', 30)]
  it('lists the last 24 h, newest first, with the story the invariant filed', () => {
    const entries = healEntries(records, NOW)
    expect(entries).toEqual([{ invariant: 'x', subject: 'a', repair: HEAL_INVARIANTS.x?.repair ?? 'Repaired x', key: 'cause-a', reversal: HEAL_INVARIANTS.x?.reversal ?? '', story: 'https://github.com/o/r/issues/9', at: at(1) }])
  })
  it('counts repairs per invariant over 7 days without the :story key', () => {
    expect(healCounts(records, NOW)).toEqual({ ...NO_REPAIRS, x: 1, y: 1 })
  })
  it('names the repair and reversal of the two invariants this phase builds', () => {
    expect(HEAL_INVARIANTS['record-not-final']?.test).toBe('tests/integration/hub/heal-record-not-final.test.ts')
    expect(HEAL_INVARIANTS['issue-stale']?.repair).toMatch(/possibly done or obsolete/)
    expect(storyRule('x')).toBe(healRule('x:story'))
  })
})

describe('staleNoteOf: the row note an issue-stale record gives a subject', () => {
  it('reads the newest heal:issue-stale record of the subject', () => {
    const records = [heal('issue-stale', 'story:o/r#1', 5, 'PR #10'), heal('issue-stale', 'story:o/r#1', 2, 'PR #12'), heal('issue-stale', 'story:o/r#2', 1, 'PR #13')]
    expect(staleNoteOf(records, 'story:o/r#1')).toBe('possibly done or obsolete: PR #12')
    expect(staleNoteOf(records, 'story:o/r#9')).toBeNull()
  })
})
