// reqts/parked-answer-pass.md: the pure pick of the `parked-answer` launch rule. An idle story whose parked question is not owner-only goes back to its story as an Answer launch.
import { describe, expect, it } from 'vitest'
import { OWNER_ONLY_DEFAULT } from '../../../src/core/answer-pass.ts'
import { hashOf } from '../../../src/core/hash.ts'
import { setOwner } from '../../../src/core/owner.ts'
import { PARKED_ANSWER_TEXT, pickParkedAnswers, type ParkedAnswerInput } from '../../../src/core/parked-answer.ts'
import type { AutomationRecord, Row } from '../../../src/core/model.ts'

const REPO = 'acme/widgets'
const QUESTION = 'Which backoff should the retry use, 1 s or 2 s?'
const rowOf = (n: number, detail: string, over: Record<string, unknown> = {}): Row =>
  ({ key: `story:${REPO}#${n}`, kind: 'story', repo: REPO, state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer', detail } }, ...over }) as unknown as Row
const pick = (over: Partial<ParkedAnswerInput> = {}) =>
  pickParkedAnswers({ rows: [rowOf(1, QUESTION)], automation: [], queued: () => false, gated: () => true, ownerOnlyOf: () => undefined, ruleVersionOf: () => 'v1', ...over })
const record = (key: string, fingerprint: string): AutomationRecord => ({ threadId: key, rule: 'parked-answer', key: fingerprint, value: 'launched', at: '2026-11-18T10:00:00.000Z' }) as AutomationRecord

describe('pickParkedAnswers', () => {
  it('picks a question again under a new rule version, and once per version', () => {
    const spent = record(`story:${REPO}#1`, hashOf(`${QUESTION}\u0000v1`))
    expect(pick({ automation: [spent] })).toEqual([])
    expect(pick({ automation: [spent], ruleVersionOf: () => 'v2' })).toEqual([{ key: `story:${REPO}#1`, fingerprint: hashOf(`${QUESTION}\u0000v2`) }])
    expect(pick({ automation: [spent, record(`story:${REPO}#1`, hashOf(`${QUESTION}\u0000v2`))], ruleVersionOf: () => 'v2' })).toEqual([])
  })

  it('picks an idle story with a parked question outside the owner-only list, keyed by the question fingerprint', () => {
    expect(pick()).toEqual([{ key: `story:${REPO}#1`, fingerprint: hashOf(`${QUESTION}\u0000v1`) }])
  })

  it.each([
    ['spend', 'Buy the larger plan for $200 a month?'],
    ['mech-eng', 'Owner-only: mech-eng\nShould the bracket use 6061 or 7075?'],
  ])('skips an owner-only %s question', (_kind, detail) => {
    expect(pick({ rows: [rowOf(1, detail)] })).toEqual([])
  })

  // reqts/answer-pass-reads-tag.md: prediction#764. The thread tagged the parked question `architecture`; the text matches no pattern.
  it.each([
    ['a leading class tag', 'Architecture. Create a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?'],
    ['an Owner-only line below the ask', 'Create a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?\nOwner-only: architecture'],
    ['the owner-name-only spelling', 'Avery-only: architecture\nCreate a key pair, a firewall rule and an IAM role in the dev AWS account. Yes, create them?'],
  ])('skips a question the thread tagged with an owner-only class: %s', (_shape, detail) => {
    // The owner-name spelling reads the first word of the install owner's name (src/core/owner.ts); a placeholder owner keeps the real name out of the tree.
    const previous = setOwner({ login: 'avery-o', name: 'Avery Owner' })
    try {
      expect(pick({ rows: [rowOf(1, detail)] })).toEqual([])
      expect(pick({ rows: [rowOf(1, detail)], ownerOnlyOf: () => ['spend'] })).toHaveLength(1)
    } finally {
      setOwner(previous)
    }
  })

  it('reads the repo owner-only list when one is given', () => {
    expect(pick({ ownerOnlyOf: () => ['backoff'] })).toEqual([])
    expect(pick({ rows: [rowOf(1, 'Buy the larger plan for $200 a month?')], ownerOnlyOf: () => ['epic-closure'] })).toHaveLength(1)
    expect(OWNER_ONLY_DEFAULT).toContain('spend')
  })

  // docketship#380: a parked merge hold went back to #131's thread as "yours to decide", with the default "re-run hygiene, then merge". A merge hold is the owner's call.
  it.each([
    ['an Owner-only line', 'Owner-only: merge hold\nPR #140 touches infra/**. Merge it, or keep holding?'],
    ['a leading class tag', 'Merge hold. PR #140 touches infra/**; the default is to re-run hygiene, then merge.'],
    ['the spelling merge_hold', 'PR #140 matches a merge_hold path (infra/**). Merge anyway?'],
    ['a hyphen and mixed case', 'Merge-Hold on PR #140: merge it now?'],
  ])('skips a parked merge hold: %s', (_shape, detail) => {
    expect(pick({ rows: [rowOf(1, detail)] })).toEqual([])
    expect(pick({ rows: [rowOf(1, detail)], ownerOnlyOf: () => ['spend'] })).toEqual([])
  })

  it.each(['', 'needs-decision label', 'Needs input', 'open question.', 'approve?', 'Approve spec'])('skips the stand-in or approval ask "%s"', (detail) => {
    expect(pick({ rows: [rowOf(1, detail)] })).toEqual([])
  })

  it('skips a busy row, a non-story row and a row whose facts are not an answer ask', () => {
    const busy = rowOf(1, QUESTION, { state: { kind: 'busy', t3: 'ok', work: { kind: 'working' }, facts: { kind: 'needs-owner', need: 'answer', detail: QUESTION } } })
    const pr = rowOf(2, QUESTION, { kind: 'pr', key: `pr:${REPO}#2` })
    const approve = rowOf(3, QUESTION, { state: { kind: 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'approve', detail: QUESTION } } })
    expect(pick({ rows: [busy, pr, approve] })).toEqual([])
  })

  it('skips a queued row, a repo outside the autostart gate, and a fingerprint already recorded', () => {
    expect(pick({ queued: () => true })).toEqual([])
    expect(pick({ gated: () => false })).toEqual([])
    expect(pick({ automation: [record(`story:${REPO}#1`, hashOf(`${QUESTION}\u0000v1`))] })).toEqual([])
  })

  it('picks again when the story parks a different question, and ignores another story\'s record', () => {
    expect(pick({ automation: [record(`story:${REPO}#1`, hashOf('An older question?\u0000v1'))] })).toHaveLength(1)
    expect(pick({ automation: [record(`story:${REPO}#9`, hashOf(`${QUESTION}\u0000v1`))] })).toHaveLength(1)
  })

  // docketship#4512: a closed story's post-merge question is the owner's card; no Answer thread starts on a closed story.
  it('skips a closed story whose escalated post-merge question the card asks', () => {
    const closed = rowOf(2, QUESTION, {})
    ;(closed.state as unknown as { facts: Record<string, unknown> }).facts.onClosed = true
    expect(pick({ rows: [closed] })).toEqual([])
  })

  it('carries the instruction text of the spec', () => {
    expect(PARKED_ANSWER_TEXT).toContain('This question is not on the owner-only list, so it is yours to decide.')
    expect(PARKED_ANSWER_TEXT).toContain('under `## Guesses`')
  })
})
