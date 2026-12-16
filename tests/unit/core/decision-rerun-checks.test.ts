// docketship#4067: a red PR whose failing check's workflow changed on the base branch after the check ran offers "Re-run checks" first, and says why in plain words.
import { describe, expect, it } from 'vitest'
import { decisionFor, prDecisionInput } from '../../../src/core/decision.js'
import type { Presentation, PrSnapshot, RowState } from '../../../src/core/model.js'

const snap = { number: 1149, headSha: 'b'.repeat(40), checks: 'failure', files: ['src/a.ts'], filesTruncated: false, createdAt: '2026-11-06T10:00:00Z', closes: [] } as unknown as PrSnapshot
const pr = prDecisionInput(snap, [])
const stale = { check: 'hygiene', changedAt: '2026-11-21T09:00:00.000Z' }
const pres = (ops: string[]): Presentation => ({ section: 'needs-you', need: 'fix', label: 'Red: checks failing', actions: ops.map((op) => ({ op })) }) as unknown as Presentation
const red = { kind: 'idle', facts: { kind: 'red', why: ['checks'], failing: [{ name: 'hygiene' }] }, t3: 'ok' } as unknown as RowState
const busy = { kind: 'busy', work: { kind: 'ended', thread: { threadId: 't' }, ending: { kind: 'waiting-on', pr: null, text: 'merge hold on PR #1149', wait: { kind: 'james' }, limit: null }, draining: false }, facts: { kind: 'red', why: ['checks'], failing: [{ name: 'hygiene' }] } } as unknown as RowState

describe('a red PR whose checker changed since the check ran', () => {
  it.each([['idle', red], ['busy and waiting on the owner', busy]] as const)('%s: Re-run checks is the first option and the pick', (_name, state) => {
    const d = decisionFor(state, pres(['fix', 'close-pr', 'rerun-checks']), { pr, staleChecker: stale, fixNote: 'Fix ended WAITING ON james: merge hold on PR #1149' })
    expect(d.options[0]).toMatchObject({ op: 'rerun-checks', label: 'Re-run checks' })
    expect(d.pick).toBe('rerun-checks')
    expect(d.question).toBe('#1149 fails `hygiene`. Re-run it on the new checker?')
    expect(d.why).toContain('predates a change to the checker on the base branch (11-21)')
    expect(d.recommendation).toMatch(/^Re-run checks\./)
  })
  // docketship#284: the After this line names the picked Re-run checks, never Fix again.
  it.each([['idle', red], ['busy and waiting on the owner', busy]] as const)('%s: After this names Re-run checks, not Fix again', (_name, state) => {
    const d = decisionFor(state, pres(['fix', 'close-pr', 'rerun-checks']), { pr, staleChecker: stale, fixNote: 'Fix ended WAITING ON james: merge hold on PR #1149', draft: { storyOutcome: 'The check reads the new checker.' } })
    expect(d.recommendationRead?.insight?.after).toEqual(['After Re-run checks: the hub re-runs the failing checks at the PR head.'])
  })
  it('keeps the other options after it', () => {
    const d = decisionFor(red, pres(['fix', 'close-pr', 'rerun-checks']), { pr, staleChecker: stale })
    expect(d.options.map((o) => o.op)).toEqual(['rerun-checks', 'fix', 'close-pr'])
  })
  it('offers nothing new when the row carries no rerun action', () => {
    const d = decisionFor(red, pres(['fix', 'close-pr']), { pr, staleChecker: stale })
    expect(d.options.map((o) => o.op)).not.toContain('rerun-checks')
  })
  it('is unchanged without a stale checker', () => {
    const d = decisionFor(red, pres(['fix', 'close-pr', 'rerun-checks']), { pr })
    expect(d.options[0]!.op).not.toBe('rerun-checks')
  })
})
