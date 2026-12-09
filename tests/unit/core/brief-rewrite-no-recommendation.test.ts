// docketship#3795: an idle story card with no pick and no recommendation goes to its thread through the brief-rewrite pass.
import { describe, expect, it } from 'vitest'
import { pickBriefRewrites } from '../../../src/core/brief-rewrite.ts'
import type { Row } from '../../../src/core/model.ts'

const REPO = 'acme/widgets'
const ASK = 'Review this story: the thread asks for a look at the schema change'
const rowOf = (n: number, need: string, decision: Record<string, unknown> | undefined): Row =>
  ({
    key: `story:${REPO}#${n}`,
    kind: 'story',
    repo: REPO,
    state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need, detail: ASK } },
    presentation: { section: 'needs-you', actions: [{ op: 'thread-on-this' }], ...(decision === undefined ? {} : { decision: { question: ASK, why: 'w', options: [], ...decision } }) },
  }) as unknown as Row
const pick = (rows: Row[]) => pickBriefRewrites({ rows, issues: [], automation: [], queued: () => false })

describe('pickBriefRewrites for a card with no recommendation (#3795)', () => {
  it('sends an idle story review card with no pick and no brief to its thread', () => {
    const picks = pick([rowOf(1, 'review', {})])
    expect(picks.map((p) => p.key)).toEqual([`story:${REPO}#1`])
    expect(picks[0]?.problems.join(' ')).toMatch(/no pick and no recommendation/)
  })

  it('leaves a card that carries a pick or a recommendation, a task card, and the approval cards alone', () => {
    expect(pick([rowOf(1, 'review', { pick: 'verify' })])).toEqual([])
    expect(pick([rowOf(2, 'review', { recommendation: 'Review. The diff is 3 files.' })])).toEqual([])
    expect(pick([rowOf(3, 'review', { task: { step: 'Run the migration' } })])).toEqual([])
    expect(pick([rowOf(4, 'approve', {})])).toEqual([])
  })

  it('leaves an answer card to the recommendation-write rule', () => {
    expect(pick([rowOf(5, 'answer', {})])).toEqual([])
  })

  it('leaves a card to the retry rule that owns it, and a repo outside autostart', () => {
    const row = rowOf(7, 'done-claimed', {})
    expect(pickBriefRewrites({ rows: [row], issues: [], automation: [], queued: () => false, owned: new Set([row.key]) })).toEqual([])
    expect(pickBriefRewrites({ rows: [row], issues: [], automation: [], queued: () => false, gated: () => false })).toEqual([])
    expect(pickBriefRewrites({ rows: [row], issues: [], automation: [], queued: () => false, gated: () => true })).toHaveLength(1)
  })

  it('spends one try per question: the same question is picked once', () => {
    const [first] = pick([rowOf(6, 'review', {})])
    const spent = [{ threadId: `story:${REPO}#6`, rule: 'brief-rewrite', key: first!.fingerprint, value: null, at: '2026-11-18T10:00:00.000Z' }]
    expect(pickBriefRewrites({ rows: [rowOf(6, 'review', {})], issues: [], automation: spent as never, queued: () => false })).toEqual([])
  })
})
