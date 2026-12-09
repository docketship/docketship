// docketship#3490: `mergeTries` counts the merge attempts the hub recorded at one head sha, for the "after 3 tries" the hold names.
import { describe, expect, it } from 'vitest'
import { mergeTries } from '../../../src/core/merge-spent.js'
import type { AutomationRecord } from '../../../src/core/model.js'

const record = (key: string, value: string | null, at: string, rule: AutomationRecord['rule'] = 'auto-merge'): AutomationRecord => ({ threadId: 't', rule, key, value, at })

describe('mergeTries', () => {
  it('counts the failed auto-merge records at the sha and no other record', () => {
    const records = [
      record('abc123', 'o/r#10 has checks failing', '2026-11-13T01:00:00Z'),
      record('abc123', 'o/r#10 has checks failing', '2026-11-13T01:05:00Z'),
      record('abc123', 'o/r#10 has checks failing', '2026-11-13T01:10:00Z'),
      record('def456', 'o/r#10 has checks failing', '2026-11-13T01:12:00Z'),
      record('abc123', 'x', '2026-11-13T01:13:00Z', 'fix'),
      record('abc123', null, '2026-11-13T01:14:00Z'),
    ]
    expect(mergeTries(records, 'abc123')).toBe(3)
    expect(mergeTries(records, 'zzz')).toBe(0)
  })

  it('skips a has-checks-failing record older than the newest check status, as spentMergeRecord does', () => {
    const records = [
      record('abc123', 'o/r#10 has checks failing', '2026-11-13T01:00:00Z'),
      record('abc123', 'o/r#10 has checks failing', '2026-11-13T01:20:00Z'),
      record('abc123', 'o/r#10 is not mergeable', '2026-11-13T01:05:00Z'),
    ]
    expect(mergeTries(records, 'abc123', '2026-11-13T01:10:00Z')).toBe(2)
    expect(mergeTries(records, 'abc123', null)).toBe(3)
  })
})
