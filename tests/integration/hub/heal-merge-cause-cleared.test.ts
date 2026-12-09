// docketship#5010: the `merge-cause-cleared` check writes its own `heal:merge-cause-cleared` record, so it hands each written record to `HubHeal.escalate`. This file is the test the filed story names (`testOf`).
import { describe, expect, it } from 'vitest'
import { createMergeRefusalClear } from '../../../packages/hub/src/merge-refusal-clear.ts'
import type { HealRepair } from '../../../src/core/heal.ts'
import { MERGE_CLEARED_RULE } from '../../../src/core/merge-refusal.ts'
import type { AutomationRecord, Row } from '../../../src/core/model.ts'
import { healRig, STORY_REPO } from '../../helpers/hub-heal-rig.js'

const REPO = 'acme/app'
const H = 3_600_000
const shaOf = (n: number): string => `${n}`.repeat(20).slice(0, 40)
const raw = (n: number): string => `Command failed: gh pr merge ${n} --auto GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)`

function heldPrs(numbers: readonly number[], refusedAt: string): { refusals: AutomationRecord[]; rows: Row[] } {
  const refusals = numbers.map((n) => ({ threadId: `pr:${REPO}#${n}`, rule: 'auto-merge', key: shaOf(n), value: raw(n), at: refusedAt, messageId: null, status: 'sent' }) as AutomationRecord)
  const rows = numbers.map((n) => ({ key: `pr:${REPO}#${n}`, kind: 'pr', repo: REPO, state: { kind: 'idle', facts: { kind: 'needs-review', holds: ['merge refused: auto-merge is off for the repo'], refusal: { sha: shaOf(n), tries: 1 } } } }) as unknown as Row)
  return { refusals, rows }
}

describe('merge-refusal-clear hands each record it wrote to the heal', () => {
  it('calls escalate once per written record, after the write, with the record\'s subject, sha and command id', async () => {
    const r = await healRig()
    const { refusals, rows } = heldPrs([31, 32], new Date(r.clock.now.getTime() - H).toISOString())
    const order: string[] = []
    const repairs: HealRepair[] = []
    const clear = createMergeRefusalClear({
      recordsOf: (subject) => [...refusals, ...r.ledger.ledger().automation].filter((x) => x.threadId === subject),
      readAutoMergeAllowed: async () => true,
      record: async (rec, commandId) => {
        order.push(`record:${commandId}`)
        await r.writer.record(commandId, rec)
      },
      afterWrite: () => r.ledger.settle(),
      escalate: async (repair) => {
        order.push(`escalate:${repair.commandId}`)
        repairs.push(repair)
      },
      now: () => r.clock.now.getTime(),
      newId: (() => {
        let n = 0
        return () => `mc-${++n}`
      })(),
      warn: (m) => void r.warns.push(m),
    })
    clear.sync(rows)
    await clear.settled()
    expect(order).toEqual(['record:mc-1', 'escalate:mc-1', 'record:mc-2', 'escalate:mc-2'])
    expect(repairs.map((x) => [x.subject, x.invariant, x.cause])).toEqual([
      [`pr:${REPO}#31`, 'merge-cause-cleared', shaOf(31)],
      [`pr:${REPO}#32`, 'merge-cause-cleared', shaOf(32)],
    ])
    expect((await r.heals('merge-cause-cleared')).map((x) => x.rule)).toEqual([MERGE_CLEARED_RULE, MERGE_CLEARED_RULE])
  })

  it('does not escalate a record whose write failed, and still writes the next PR\'s record', async () => {
    const r = await healRig()
    const { refusals, rows } = heldPrs([41, 42], new Date(r.clock.now.getTime() - H).toISOString())
    const repairs: HealRepair[] = []
    const clear = createMergeRefusalClear({
      recordsOf: (subject) => [...refusals, ...r.ledger.ledger().automation].filter((x) => x.threadId === subject),
      readAutoMergeAllowed: async () => true,
      record: async (rec, commandId) => {
        if (rec.threadId === `pr:${REPO}#41`) throw new Error('store down')
        await r.writer.record(commandId, rec)
      },
      afterWrite: () => r.ledger.settle(),
      escalate: async (repair) => void repairs.push(repair),
      now: () => r.clock.now.getTime(),
      newId: (() => {
        let n = 0
        return () => `mc-${++n}`
      })(),
      warn: (m) => void r.warns.push(m),
    })
    clear.sync(rows)
    await clear.settled()
    expect(repairs.map((x) => x.subject)).toEqual([`pr:${REPO}#42`])
    expect(r.warns.some((w) => w.includes(`writing the record for pr:${REPO}#41 failed: store down`))).toBe(true)
  })

  it('files a story whose Done when names this test file', async () => {
    const r = await healRig()
    const { refusals, rows } = heldPrs([51, 52, 53], new Date(r.clock.now.getTime() - H).toISOString())
    const clear = createMergeRefusalClear({
      recordsOf: (subject) => [...refusals, ...r.ledger.ledger().automation].filter((x) => x.threadId === subject),
      readAutoMergeAllowed: async () => true,
      record: (rec, commandId) => r.writer.record(commandId, rec),
      afterWrite: () => r.ledger.settle(),
      escalate: (repair) => r.heal.escalate(repair),
      now: () => r.clock.now.getTime(),
      newId: (() => {
        let n = 0
        return () => `mc-${++n}`
      })(),
      warn: (m) => void r.warns.push(m),
    })
    clear.sync(rows)
    await clear.settled()
    expect(r.gh.creates()[0]?.slice(0, 4)).toEqual(['issue', 'create', '--repo', STORY_REPO])
    expect(r.gh.issues).toHaveLength(1)
    expect(r.gh.issues[0]?.body).toContain('- test: tests/integration/hub/heal-merge-cause-cleared.test.ts')
    expect(r.gh.issues[0]?.body).toContain(`pr:${REPO}#53`)
  })
})
