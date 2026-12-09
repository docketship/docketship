// docketship#2045: one ordered row list decides a PR's state. Each row carries its trigger, event, guard text, predicate and declared state;
// these tests keep the label and the behavior of a row from differing.
import { describe, expect, it } from 'vitest'
import { PR_ROWS, PR_STATES, evaluatePr, prState, prStateName } from '../../../packages/core/src/index.ts'
import { closedIssue, facts, lowRisk, now, openIssue, ROW_INPUT } from './helpers.ts'

const KINDS = new Set(['op', 'webhook', 'sweep', 't3', 'tick', 'ending'])

describe('pr rows', () => {
  it('has 9 rows in facts.ts prFacts order', () => {
    expect(PR_ROWS.map((r) => r.id)).toEqual(['closing-closed', 'draft', 'red', 'checking', 'reviewed', 'needs-review', 'no-auto-merge', 'bad-created-at', 'auto'])
  })

  it('gives every row a trigger kind, an event, and a guard text that is safe as a Mermaid edge label', () => {
    for (const r of PR_ROWS) {
      expect(KINDS.has(r.trigger), r.id).toBe(true)
      expect(r.event.length, r.id).toBeGreaterThan(0)
      expect(r.guard, r.id).toMatch(/^[^:;"{}\n]+$/)
      expect(PR_STATES, r.id).toContain(r.to)
    }
  })

  it('declares every state in PR_STATES as the `to` of some row', () => {
    expect([...new Set(PR_ROWS.map((r) => r.to))].sort()).toEqual([...PR_STATES].sort())
  })

  it('has a minimal input for every row, and no stray inputs', () => {
    expect(Object.keys(ROW_INPUT).sort()).toEqual(PR_ROWS.map((r) => r.id).sort())
  })

  for (const [i, row] of PR_ROWS.entries()) {
    it(`${row.id}: its predicate matches its minimal input, no earlier row does, and the result is ${row.to}`, () => {
      const input = ROW_INPUT[row.id]
      if (input === undefined) throw new Error(`no input for ${row.id}`)
      for (const earlier of PR_ROWS.slice(0, i)) expect(earlier.when(input, now), `${earlier.id} must not match the input of ${row.id}`).toBeNull()
      const result = evaluatePr(input, now)
      expect(result.row.id).toBe(row.id)
      expect(prStateName(result.facts)).toBe(row.to)
      expect(prState(input, now)).toEqual(result.facts)
      const direct = row.when(input, now)
      expect(direct).not.toBeNull()
      if (direct !== null) expect(prStateName(direct)).toBe(row.to)
    })
  }
})

describe('prState', () => {
  it('draft outranks red', () => {
    expect(prState(facts({ isDraft: true, checks: 'failure' }), now)).toEqual({ kind: 'draft' })
  })

  it('closing-closed needs every closing issue present and closed', () => {
    const p = lowRisk()
    expect(prState(facts({ closes: ['story:o/r#5', 'story:o/r#6'], checks: 'failure' }, p, [closedIssue(5), openIssue(6)]), now)).toEqual({ kind: 'red', why: ['checks'] })
    expect(prState(facts({ closes: ['story:o/r#5'], isDraft: true }, p, []), now)).toEqual({ kind: 'draft' })
    expect(prState(facts({ closes: [] }, p, []), now)).toEqual({ kind: 'mergeable' })
  })

  it('red lists every reason that applies, in order, with the stale status and stackedOn', () => {
    const since = new Date(now.getTime() - 61 * 60_000).toISOString()
    const input = facts({ checks: 'pending', pendingStatus: { name: 'ci/x', since } }, lowRisk(), [], { stackedOn: 4 })
    expect(prState(input, now)).toEqual({ kind: 'red', why: ['stale-status'], staleStatus: { name: 'ci/x', since }, stackedOn: 4 })
    const all = facts({ checks: 'failure', mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED' })
    expect(prState(all, now)).toEqual({ kind: 'red', why: ['checks', 'conflict', 'changes-requested'], base: 'develop' })
  })

  it('(#3488) red names each failing check with its first output line, and the base a conflict names', () => {
    const failingChecks = [{ name: 'docketship/done-when', signature: 'FAILURE' }, { name: 'build', signature: 'FAILURE' }]
    const input = facts({ checks: 'failure', mergeable: 'CONFLICTING', baseRef: 'story/3448-x', failingChecks, doneWhenLine: 'sh: GET: command not found' })
    expect(prState(input, now)).toEqual({
      kind: 'red', why: ['checks', 'conflict'], base: 'story/3448-x',
      failing: [{ name: 'docketship/done-when', line: 'sh: GET: command not found' }, { name: 'build', line: null }],
    })
    expect(prState(facts({ checks: 'failure', failingChecks: [] }), now)).toEqual({ kind: 'red', why: ['checks'] })
  })

  it('a pending status of exactly one hour is not stale, and an unparseable since is not stale', () => {
    const edge = new Date(now.getTime() - 60 * 60_000).toISOString()
    expect(prState(facts({ checks: 'pending', pendingStatus: { name: 'ci/x', since: edge } }), now)).toEqual({ kind: 'checking' })
    expect(prState(facts({ checks: 'pending', pendingStatus: { name: 'ci/x', since: 'never' } }), now)).toEqual({ kind: 'checking' })
  })

  it('mergeable UNKNOWN reads checking, and a reviewed head skips every hold', () => {
    expect(prState(facts({ mergeable: 'UNKNOWN' }), now)).toEqual({ kind: 'checking', uncomputed: true })
    expect(prState(facts({ reviewedSha: 'abc123', labels: ['needs-review'] }, lowRisk({ risk: 'high' })), now)).toEqual({ kind: 'mergeable' })
    expect(prState(facts({ reviewedSha: 'old', labels: ['needs-review'] }), now)).toEqual({ kind: 'needs-review', holds: ['needs-review label'] })
  })

  it('a recorded merge refusal reads as one more hold, after the own holds', () => {
    expect(prState(facts({}, lowRisk(), [], { mergeRefusal: 'merge refused: x' }), now)).toEqual({ kind: 'needs-review', holds: ['merge refused: x'] })
    expect(prState(facts({ labels: ['needs-review'] }, lowRisk(), [], { mergeRefusal: 'merge refused: x' }), now)).toEqual({ kind: 'needs-review', holds: ['needs-review label', 'merge refused: x'] })
  })

  it('auto carries mergesAt = createdAt + the window and stays auto after it', () => {
    const created = '2026-11-05T01:00:00.000Z'
    const input = facts({ createdAt: created }, lowRisk({ autoMerge: true, autoMergeWindowMs: 6 * 3_600_000 }))
    expect(prState(input, now)).toEqual({ kind: 'auto', mergesAt: '2026-11-05T07:00:00.000Z' })
    expect(prState(input, new Date('2026-11-09T00:00:00.000Z'))).toEqual({ kind: 'auto', mergesAt: '2026-11-05T07:00:00.000Z' })
  })

  it('names the holds: path globs, truncation, hold regex, invalid regex, story label, risk, promotion and no CI', () => {
    const p = lowRisk({ promotionBranch: 'main', mergeHold: { hold: ['(', 'WIP'], holdPaths: ['**/*.sql', 'docs/*'], labels: ['sensitive'] } })
    const input = facts({ title: 'WIP thing', files: ['db/a.sql', 'docs/x.md'], filesTruncated: true, closes: ['story:o/r#5'], checks: 'none', baseRef: 'main', headRef: 'pipecraft-promote/develop-to-main-1.2.3' }, { ...p, risk: 'some' }, [{ ...openIssue(5), labels: ['sensitive'] }])
    expect(prState(input, now)).toEqual({
      kind: 'needs-review',
      holds: ['file list truncated', 'touches **/*.sql', 'touches docs/*', 'invalid hold pattern: (', 'hold: WIP', 'story label sensitive', 'risk some', 'develop -> main', 'no CI'],
    })
  })
})
