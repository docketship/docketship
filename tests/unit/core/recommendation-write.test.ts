// reqts/no-invented-pick.md: the pure pick of the `recommendation-write` launch rule.
import { describe, expect, it } from 'vitest'
import { hashOf } from '../../../src/core/hash.ts'
import { pickRecommendationWrites, type RecommendationWriteInput } from '../../../src/core/recommendation-write.ts'
import type { AutomationRecord, Row } from '../../../src/core/model.ts'

const REPO = 'acme/widgets'
const ASK = 'Has a mechanical engineer reviewed the new L2L channel diameters?'
const rowOf = (n: number, over: Record<string, unknown> = {}, detail = ASK): Row =>
  ({ key: `story:${REPO}#${n}`, kind: 'story', repo: REPO, state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer', detail } }, presentation: { section: 'needs-you', actions: [], decision: { question: detail, why: 'w', options: [] } }, ...over }) as unknown as Row
const pick = (over: Partial<RecommendationWriteInput> = {}) =>
  pickRecommendationWrites({ rows: [rowOf(1)], automation: [], queued: () => false, gated: () => true, parkedAnswerKeys: new Set(), ...over })
const withDecision = (decision: Record<string, unknown>): Row => rowOf(1, { presentation: { section: 'needs-you', actions: [], decision: { question: ASK, why: 'w', options: [], ...decision } } })

describe('pickRecommendationWrites', () => {
  it('picks an idle story answer row whose card has no recommendation, keyed by the question fingerprint', () => {
    expect(pick()).toEqual([{ key: `story:${REPO}#1`, fingerprint: hashOf(ASK) }])
  })

  it('skips a row whose card carries a recommendation or a brief Recommendation', () => {
    expect(pick({ rows: [withDecision({ recommendation: 'Answer. x' })] })).toEqual([])
    expect(pick({ rows: [withDecision({ brief: { what: 'w', why: 'y', evidence: 'e', recommendation: 'Wait.', options: 'o' } })] })).toEqual([])
  })

  // docketship#4512: a closed story's post-merge question is the owner's card; no thread starts on a closed story.
  it('skips a closed story whose escalated post-merge question the card asks', () => {
    const closed = rowOf(2)
    ;(closed.state as unknown as { facts: Record<string, unknown> }).facts.onClosed = true
    expect(pick({ rows: [closed] })).toEqual([])
  })

  it('picks a row whose brief Recommendation is empty', () => {
    expect(pick({ rows: [withDecision({ brief: { what: 'w', why: 'y', evidence: 'e', recommendation: ' ', options: 'o' } })] })).toHaveLength(1)
  })

  it('skips a busy row, a PR row, a non-answer need, a queued row, an ungated repo and a recorded fingerprint', () => {
    const busy = rowOf(2, { state: { kind: 'busy', t3: 'ok', work: { kind: 'working' }, facts: { kind: 'needs-owner', need: 'answer', detail: ASK } } })
    const pr = rowOf(3, { kind: 'pr', key: `pr:${REPO}#3` })
    const define = rowOf(4, { state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'define', detail: ASK } } })
    expect(pick({ rows: [busy, pr, define] })).toEqual([])
    expect(pick({ queued: () => true })).toEqual([])
    expect(pick({ gated: () => false })).toEqual([])
    const rec = { threadId: `story:${REPO}#1`, rule: 'recommendation-write', key: hashOf(ASK), value: 'launched', at: '2026-11-18T10:00:00.000Z' } as AutomationRecord
    expect(pick({ automation: [rec] })).toEqual([])
  })

  it('leaves a row the parked-answer rule is picking to that rule', () => {
    expect(pick({ parkedAnswerKeys: new Set([`story:${REPO}#1`]) })).toEqual([])
  })

  it('skips a row with no decision', () => {
    expect(pick({ rows: [rowOf(1, { presentation: { section: 'needs-you', actions: [] } })] })).toEqual([])
  })
})
