// docketship#3477: which `auto-merge` records at a head sha spend it. A `has checks failing` record counts toward the cap of three only while no check status at that sha is newer than the record.
import { describe, expect, it } from 'vitest'
import { spentMergeRecord } from '../../src/core/merge-spent.js'
import type { AutomationRecord } from '../../src/core/model.js'

const SHA = 'a'.repeat(40)
const at = (minute: number): string => new Date(Date.UTC(2026, 10, 13, 17, minute)).toISOString()
const failing = (minute: number): AutomationRecord => ({ rule: 'auto-merge', key: SHA, value: 'merge refused: #7 has checks failing', at: at(minute) }) as AutomationRecord
const THREE_RED = [failing(0), failing(1), failing(2)]

describe('spentMergeRecord', () => {
  it('spends the sha at the third `has checks failing` record when no status carries a time', () => {
    expect(spentMergeRecord(THREE_RED.slice(0, 2), SHA)).toBeNull()
    expect(spentMergeRecord(THREE_RED, SHA)).toEqual(THREE_RED[2])
  })

  it('keeps the sha spent while the newest status is no newer than the oldest of the three records', () => {
    expect(spentMergeRecord(THREE_RED, SHA, at(0))).toEqual(THREE_RED[2])
    expect(spentMergeRecord(THREE_RED, SHA, at(-5))).toEqual(THREE_RED[2])
  })

  it('offers the sha again once a status turns green after the third red attempt', () => {
    expect(spentMergeRecord(THREE_RED, SHA, at(3))).toBeNull()
  })

  it('counts only the records the newest status is not newer than', () => {
    // The status at minute 1 is newer than the record at minute 0, so two records count: the sha is not spent.
    expect(spentMergeRecord(THREE_RED, SHA, at(1))).toBeNull()
    const four = [...THREE_RED, failing(4)]
    expect(spentMergeRecord(four, SHA, at(3))).toBeNull()
    expect(spentMergeRecord([...four, failing(5), failing(6)], SHA, at(3))).toEqual(failing(6))
  })

  it('spends the sha at once for a `sent`, `ok` or other failure record, whatever the status time', () => {
    const ok: AutomationRecord = { rule: 'auto-merge', key: SHA, value: null, at: at(0) } as AutomationRecord
    const conflict: AutomationRecord = { rule: 'auto-merge', key: SHA, value: 'merge refused: #7 has a merge conflict', at: at(0) } as AutomationRecord
    expect(spentMergeRecord([ok], SHA, at(9))).toEqual(ok)
    expect(spentMergeRecord([conflict], SHA, at(9))).toEqual(conflict)
  })

  it('reads an unparseable status time as no time', () => {
    expect(spentMergeRecord(THREE_RED, SHA, 'not a date')).toEqual(THREE_RED[2])
  })
})
