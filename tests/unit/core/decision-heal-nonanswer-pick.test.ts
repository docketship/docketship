// reqts/no-invented-pick.md (non-answer cards): the hub states a pick only with the fact behind it; otherwise the card has no pick and no recommendation.
import { describe, expect, it } from 'vitest'
import { decisionFor } from '../../../src/core/decision.js'
import type { Decision, Presentation, RowState } from '../../../src/core/model.js'

const pres = (label: string, ops: string[]): Presentation => ({ section: 'needs-you', label, actions: ops.map((op) => ({ op })) } as unknown as Presentation)
const state = (s: unknown): RowState => s as RowState
const STAND_IN = /gave no recommendation|card's default|settle no pick|takes the card's first/i
const rec = (d: Decision): string => d.recommendation ?? ''

describe('a card with a fact behind its pick states the fact', () => {
  it('pr #1995 closing-closed: the rebase pick names the closed story and what the thread checks', () => {
    const s = state({ kind: 'idle', facts: { kind: 'closing-closed', closed: [{ ref: 'o/r#847', reason: 'COMPLETED', at: '2026-10-21T18:27:49Z' }] } })
    const d = decisionFor(s, pres('closing stories closed', ['close-pr', 'open-pr', 'thread-on-this']))
    expect(d.pick).toBe('thread-on-this')
    expect(rec(d)).toMatch(/^Rebase, fix and merge\. /)
    expect(rec(d)).toContain('#847')
    expect(rec(d)).not.toMatch(STAND_IN)
  })

  it('pr #1995 closing-closed with no rebase button: no pick and no recommendation', () => {
    const s = state({ kind: 'idle', facts: { kind: 'closing-closed', closed: [{ ref: 'o/r#847', reason: null, at: null }] } })
    const d = decisionFor(s, pres('closing stories closed', ['close-pr', 'open-pr']))
    expect(d.pick).toBeUndefined()
    expect(d.recommendation).toBeUndefined()
  })

  it('pr #2241 red PR whose thread asked for a merge: the pick says CI is red', () => {
    const s = state({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'waiting-on', text: 'Ready to merge' } }, facts: { kind: 'red', why: ['checks'], failing: [{ name: 'lint', line: null }] } })
    const d = decisionFor(s, pres('Waiting', ['reply', 'settle']))
    expect(d.pick).toBe('reply')
    expect(rec(d)).toMatch(/^Fix the checks, then ask again\. /)
    expect(rec(d)).toMatch(/red/)
    expect(rec(d)).not.toMatch(STAND_IN)
  })

  it('an idle red PR whose Fix failed to launch: the Fix pick says its checks fail', () => {
    const s = state({ kind: 'idle', facts: { kind: 'red', why: ['checks'], failing: [{ name: 'lint', line: null }] } })
    const d = decisionFor(s, pres('Red: lint', ['fix', 'close-pr']), { fixNote: 'Fix thread failed to start' })
    expect(d.pick).toBe('fix')
    expect(rec(d)).toMatch(/fail|red/)
    expect(rec(d)).not.toMatch(STAND_IN)
  })

  it('a red env row keeps its Fix pick and states the failing head', () => {
    const s = state({ kind: 'idle', facts: { kind: 'env-red', branch: 'develop', sha: 'abcdef1234567' } })
    const d = decisionFor(s, pres('develop is red', ['fix']))
    expect(d.pick).toBe('fix')
    expect(rec(d)).toContain('develop fails its checks at abcdef1')
    expect(rec(d)).not.toMatch(STAND_IN)
  })

  it('a held PR with no brief keeps Start review and states CI and the diff size', () => {
    const s = state({ kind: 'idle', facts: { kind: 'needs-review', holds: ['src/a.ts'] } })
    const pr = { headSha: 'abcdef1234567', checks: 'success', files: ['src/a.ts'], filesTruncated: false, holdPaths: ['src/**'], createdAt: '2026-11-18T00:00:00Z', closes: [] }
    const d = decisionFor(s, pres('Held', ['merge', 'review', 'close-pr']), { pr: pr as never })
    expect(d.pick).toBe('review')
    expect(rec(d)).toMatch(/^Start review\. CI is green at abcdef1/)
    expect(rec(d)).not.toMatch(STAND_IN)
  })
})

describe('a card with no fact behind a default has no pick and no recommendation', () => {
  const none = (s: RowState, p: Presentation): void => {
    const d = decisionFor(s, p)
    expect(d.pick).toBeUndefined()
    expect(d.recommendation).toBeUndefined()
    expect(d.brief).toBeUndefined()
  }

  it('story #1360 a busy thread question: no Reply default', () => {
    none(state({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'question', text: 'Which region should the bucket live in?' } }, facts: { kind: 'ready' } }), pres('Asked', ['reply', 'settle']))
  })

  it('story #2011 and #589 need=approve: no Approve default', () => {
    none(state({ kind: 'idle', facts: { kind: 'needs-owner', need: 'approve', detail: '' } }), pres('Approve', ['approve', 'open-issue']))
  })

  it('story #2225 a thread that claims done: no Settle default', () => {
    none(state({ kind: 'busy', work: { kind: 'ended', ending: { kind: 'claims-done' } }, facts: { kind: 'ready' } }), pres('Done?', ['settle', 'reply']))
  })

  it('story #885 a busy story answer card: no pick, like an idle one', () => {
    const ask = 'Has a mechanical engineer reviewed the new L2L channel diameters?'
    none(state({ kind: 'busy', work: { kind: 'running' }, facts: { kind: 'needs-owner', need: 'answer', detail: ask } }), pres(ask, ['answer', 'close']))
  })

  it('a define card: no card default', () => {
    none(state({ kind: 'idle', facts: { kind: 'needs-owner', need: 'define', detail: 'no ## Done when section' } }), pres('Define', ['start-new', 'open-issue']))
  })
})
