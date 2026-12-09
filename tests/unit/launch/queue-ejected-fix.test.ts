// docketship#3983: a PR row that reads red with `queue-ejected` is a Fix pick (one per head sha, as for a failing check), never a conflict-only one.
import { describe, expect, it } from 'vitest'
import type { AutomationRecord, Row, SubjectKey } from '../../../src/core/model.js'
import { fixDecisionsOf, fixSkipNotes, PICKED_NOTE, type FixInput } from '../../../src/launch/autostart.js'
import { prSnapshot } from '../../helpers/row-feed.js'

const REPO = 'acme/app'
const KEY: SubjectKey = `pr:${REPO}#7`
const SHA = 'sha-7'
const NOW = new Date('2026-11-12T12:00:00.000Z')

const row = (facts: unknown): Row =>
  ({ key: KEY, kind: 'pr', repo: REPO, title: KEY, url: 'https://github.com/x', state: { kind: 'idle', t3: 'ok', facts }, presentation: { section: 'needs-you', label: 'x', actions: [] }, annotations: {}, hidden: false }) as unknown as Row
const input = (facts: unknown, automation: AutomationRecord[] = []): FixInput => ({
  rows: [row(facts)],
  issues: [],
  prs: [prSnapshot(REPO, 7, { checks: 'success', mergeable: 'MERGEABLE', headSha: SHA })],
  policyOf: () => ({ autostart: { max: 2 } }) as never,
  maxThreads: Number.POSITIVE_INFINITY,
  queued: () => false,
  automation,
  launches: [],
  now: NOW,
})
const fixRecord = (key = SHA): AutomationRecord => ({ rule: 'fix', threadId: KEY, key, value: null, at: '2026-11-12T01:02:00.000Z' }) as AutomationRecord

describe('a PR the merge queue ejected, as a Fix pick', () => {
  const ejected = { kind: 'red', why: ['queue-ejected'] }

  it('is one pick at its head sha, not conflict-only, and its row note says it was picked', () => {
    const i = input(ejected)
    expect(fixDecisionsOf(i).picks).toEqual([expect.objectContaining({ key: KEY, headSha: SHA, conflictOnly: false })])
    expect(fixSkipNotes(i).get(KEY)).toBe(PICKED_NOTE)
  })

  it('is no second pick on a head sha that already has its Fix launch', () => {
    expect(fixDecisionsOf(input(ejected, [fixRecord()])).picks).toEqual([])
  })

  it('is no pick for a green row that has no red reason', () => {
    expect(fixDecisionsOf(input({ kind: 'auto', mergesAt: '2026-11-12T00:00:00.000Z' })).picks).toEqual([])
  })
})
