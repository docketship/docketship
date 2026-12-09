// docketship#4678: the pick of the closed stories still parked with a post-merge question. Each merge sha earns one fix thread.
import { describe, expect, it } from 'vitest'
import { postMergeQuestion } from '../../../src/core/park-question.js'
import { pickPostMergeFixes } from '../../../src/core/post-merge-fix.js'
import type { AutomationRecord, Row } from '../../../src/core/model.js'

const REPO = 'acme/widgets'
const question = (pr: number, sha: string) => postMergeQuestion({ repo: REPO, pr, sha, what: '3 failed runs' }).text
const closedRow = (n: number, detail: string, over: { onClosed?: boolean; state?: string } = {}): Row =>
  ({ key: `story:${REPO}#${n}`, kind: 'story', repo: REPO, state: { kind: over.state ?? 'idle', t3: 'ok', facts: { kind: 'needs-owner', need: 'answer', detail, ...(over.onClosed === false ? {} : { onClosed: true }) } } }) as unknown as Row
const fixed = (pr: number, sha: string): AutomationRecord => ({ threadId: `pr:${REPO}#${pr}`, rule: 'post-merge-fix', key: sha, value: 'launched', at: '2026-11-28T09:00:00.000Z' })
const pick = (rows: Row[], automation: AutomationRecord[] = [], over: { gated?: boolean; queued?: boolean } = {}) =>
  pickPostMergeFixes({ rows, automation, queued: () => over.queued ?? false, gated: () => over.gated ?? true })

describe('pickPostMergeFixes', () => {
  it('picks a closed story that asks the post-merge question, with the PR, sha and what the run ended with', () => {
    expect(pick([closedRow(7, question(50, 'sha-a'))])).toEqual([{ key: `story:${REPO}#7`, repo: REPO, pr: 50, sha: 'sha-a', what: '3 failed runs' }])
  })

  it('skips a merge sha that already has a post-merge-fix record', () => {
    expect(pick([closedRow(7, question(50, 'sha-a'))], [fixed(50, 'sha-a')])).toEqual([])
  })

  it('picks a sha once when two stories name it', () => {
    expect(pick([closedRow(7, question(50, 'sha-a')), closedRow(8, question(50, 'sha-a'))]).map((p) => p.key)).toEqual([`story:${REPO}#7`])
  })

  it('skips an open story, a question of another kind, an ungated repo and a queued row', () => {
    expect(pick([closedRow(7, question(50, 'sha-a'), { onClosed: false })])).toEqual([])
    expect(pick([closedRow(7, 'Should a thread work out why this story stopped moving, then carry on?')])).toEqual([])
    expect(pick([closedRow(7, question(50, 'sha-a'))], [], { gated: false })).toEqual([])
    expect(pick([closedRow(7, question(50, 'sha-a'))], [], { queued: true })).toEqual([])
  })
})
