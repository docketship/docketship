// docketship#2990: the automation records found by thread, by subject (retry, restore) and by head sha (auto-merge).
import { describe, expect, it } from 'vitest'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { AutomationIndex } from '../../../src/core/source-lookup.ts'

const at = '2026-11-10T12:00:00.000Z'
const record = (over: Partial<AutomationRecord>): AutomationRecord => ({ threadId: 't1', rule: 'nudge', key: null, value: null, at, ...over })

describe('AutomationIndex', () => {
  const list = [
    record({ threadId: 't1', rule: 'nudge', key: 'm1' }),
    record({ threadId: 't2', rule: 'retry', key: 'story:a/b#2' }),
    record({ threadId: 't1', rule: 'restore', key: 'story:a/b#1', value: 'failed: gone' }),
    record({ threadId: 'pr:a/b#9', rule: 'auto-merge', key: 'abc', value: 'merge refused: x' }),
    record({ threadId: 't1', rule: 'retry', key: 'story:a/b#1' }),
  ]

  it('answers each lookup with the records of its key, in list order', () => {
    const index = new AutomationIndex(list)
    expect(index.ofThreads(['t2', 't1'])).toEqual([list[0], list[1], list[2], list[4]])
    expect(index.retriesOf('story:a/b#1')).toEqual([list[4]])
    expect(index.restoreFailureOf('story:a/b#1')).toBe('gone')
    expect(index.restoreFailureOf('story:a/b#2')).toBeUndefined()
    expect(index.mergesAt('abc')).toEqual([list[3]])
    expect(index.mergesAt('zzz')).toEqual([])
  })

  it('puts a new record into its buckets by time and reads only the records of those buckets', () => {
    const visits = new Map<string, number>()
    const counted = (label: string, value: AutomationRecord): AutomationRecord =>
      new Proxy({ ...value }, { get: (target, key, receiver) => { if (typeof key === 'string') visits.set(label, (visits.get(label) ?? 0) + 1); return Reflect.get(target, key, receiver) as unknown } })
    const held = list.map((r, i) => counted(`r${i}`, r))
    const index = new AutomationIndex(held)
    visits.clear()
    const early = record({ threadId: 't1', rule: 'restore', key: 'story:a/b#1', value: 'failed: disk', at: '2026-11-10T11:00:00.000Z' })
    index.admit(early)
    expect([...visits.keys()].sort()).toEqual(['r0', 'r2', 'r4'])
    expect(index.ofThreads(['t1'])[0]).toBe(early)
    expect(index.restoreFailureOf('story:a/b#1')).toBe('gone')
    visits.clear()
    expect(index.ofThreads(['t2'])).toEqual([list[1]])
    expect([...visits.keys()]).toEqual(['r1'])
  })

  it('replaces the held copy of a record a change names, whether it has a command id or not', () => {
    const index = new AutomationIndex(list)
    const dropped = { ...list[3]!, value: null }
    index.admit(dropped)
    expect(index.mergesAt('abc')).toEqual([dropped])
    const keyed = record({ threadId: 't3', rule: 'nudge', key: 'm3', commandId: 'c1' })
    index.admit(keyed)
    index.admit({ ...keyed, status: 'sent' })
    expect(index.ofThreads(['t3'])).toEqual([{ ...keyed, status: 'sent' }])
  })

  it('answers a heal note from the records of one subject and holds it until a record is admitted', () => {
    const stale = record({ threadId: 'story:a/b#1', rule: 'heal:issue-stale', key: 'a/b#9', at: '2026-11-10T10:00:00.000Z' })
    const stalled = record({ threadId: 'story:a/b#1', rule: 'heal:merge-stalled', key: 'a/b#9', at: '2026-11-10T11:00:00.000Z' })
    const index = new AutomationIndex([...list, stale])
    expect(index.staleNoteOf('story:a/b#1')).toBe('possibly done or obsolete: a/b#9')
    expect(index.staleNoteOf('story:a/b#2')).toBeNull()
    index.admit(stalled)
    expect(index.staleNoteOf('story:a/b#1')).toBe('merge stalled: a/b#9')
  })

  it('lists the records of the Fix scan\'s rules for one PR row and no others (docketship#3052)', () => {
    const fix = record({ threadId: 'pr:a/b#9', rule: 'fix', key: 'abc' })
    const rerun = record({ threadId: 'pr:a/b#9', rule: 'fix-rerun', key: 'abc' })
    const relaunch = record({ threadId: 'pr:a/b#9', rule: 'fix-relaunch', key: 'abc' })
    const otherRow = record({ threadId: 'pr:a/b#10', rule: 'fix', key: 'def' })
    const merge = record({ threadId: 'pr:a/b#9', rule: 'auto-merge', key: 'abc' })
    const index = new AutomationIndex([...list, fix, otherRow, merge])
    index.admit(rerun)
    index.admit(relaunch)
    expect(index.fixRecordsOf('pr:a/b#9')).toEqual([fix, rerun, relaunch])
    expect(index.fixRecordsOf('pr:a/b#10')).toEqual([otherRow])
    expect(index.fixRecordsOf('pr:a/b#11')).toEqual([])
  })

  it('docketship#4536: answers a subject-key lookup any case of the repo, and keeps thread ids exact', () => {
    const subject = record({ threadId: 'pr:Acme/App#9', rule: 'post-merge', key: 'abc', value: 'waiting' })
    const thread = record({ threadId: 'dk.QBC', rule: 'settle-row', key: null, value: null })
    const index = new AutomationIndex([subject, thread])
    expect(index.ofThreadsAnyCase(['pr:acme/app#9'])).toEqual([subject])
    expect(index.ofThreadsAnyCase(['PR:ACME/APP#9'])).toEqual([subject])
    expect(index.ofThreadsAnyCase(['pr:a/b#9'])).toEqual([])
    expect(index.ofThreads(['dk.QBC'])).toEqual([thread])
    expect(index.ofThreadsAnyCase(['dk.qbc'])).toEqual([])
  })
})
