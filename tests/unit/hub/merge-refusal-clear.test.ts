// docketship#4067: the hub writes one `heal:merge-cause-cleared` record for a held PR whose refusal cause cleared (the repo now allows auto-merge). The repo setting is read once
// per repo per interval; a failed read writes nothing.
import { describe, expect, it } from 'vitest'
import { createMergeRefusalClear } from '../../../packages/hub/src/merge-refusal-clear.ts'
import { MERGE_CLEARED_RULE } from '../../../src/core/merge-refusal.ts'
import type { AutomationRecord, Row } from '../../../src/core/model.ts'

const SHA = 'bce6faa01dea383c55747557e4953d2451446814'
const RAW = `Command failed: gh pr merge 1882 --auto GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)`
const KEY = 'pr:acme/app#1882'
const refusal: AutomationRecord = { threadId: KEY, rule: 'auto-merge', key: SHA, value: RAW, at: '2026-11-06T10:00:00.000Z', messageId: null, status: 'sent' } as AutomationRecord
const heldRow = { key: KEY, kind: 'pr', repo: 'acme/app', state: { kind: 'idle', facts: { kind: 'needs-review', holds: ['merge refused: auto-merge is off for the repo'], refusal: { sha: SHA, tries: 1 } } } } as unknown as Row

function harness(over: { allowed?: boolean | null; records?: AutomationRecord[]; readFails?: boolean } = {}) {
  const written: AutomationRecord[] = []
  const reads: string[] = []
  const clock = { now: Date.parse('2026-11-23T09:00:00.000Z') }
  const clear = createMergeRefusalClear({
    recordsOf: () => [...(over.records ?? [refusal]), ...written],
    readAutoMergeAllowed: async (repo) => { reads.push(repo); if (over.readFails === true) throw new Error('gh down'); return over.allowed ?? true },
    record: async (r) => { written.push(r) },
    now: () => clock.now,
    newId: () => 'cmd-1',
    warn: () => {},
  })
  return { clear, written, reads, clock }
}

describe('createMergeRefusalClear', () => {
  it('writes one clear record at the head sha when the repo now allows auto-merge', async () => {
    const h = harness()
    h.clear.sync([heldRow])
    await h.clear.settled()
    expect(h.written).toHaveLength(1)
    expect(h.written[0]).toMatchObject({ threadId: KEY, rule: MERGE_CLEARED_RULE, key: SHA, at: '2026-11-23T09:00:00.000Z' })
    expect(JSON.parse(h.written[0]!.value!)).toEqual({ refusal: RAW, refusedAt: '2026-11-06T10:00:00.000Z' })
  })

  it('writes nothing while the repo still disallows auto-merge, and nothing when the read fails', async () => {
    const off = harness({ allowed: false })
    off.clear.sync([heldRow])
    await off.clear.settled()
    expect(off.written).toEqual([])
    const down = harness({ readFails: true })
    down.clear.sync([heldRow])
    await down.clear.settled()
    expect(down.written).toEqual([])
  })

  it('writes once for a sha: a second sync after the write adds no record', async () => {
    const h = harness()
    h.clear.sync([heldRow])
    await h.clear.settled()
    h.clock.now += 10 * 60_000
    h.clear.sync([heldRow])
    await h.clear.settled()
    expect(h.written).toHaveLength(1)
  })

  it('reads a repo once per interval however many rows sync', async () => {
    const h = harness({ allowed: false })
    h.clear.sync([heldRow])
    h.clear.sync([heldRow])
    await h.clear.settled()
    expect(h.reads).toEqual(['acme/app'])
  })

  it('ignores a PR row with no refusal stamp', async () => {
    const h = harness()
    h.clear.sync([{ ...heldRow, state: { kind: 'idle', facts: { kind: 'needs-review', holds: ['touches infra/**'] } } } as unknown as Row])
    await h.clear.settled()
    expect(h.reads).toEqual([])
  })
})
