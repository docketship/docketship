// docketship#3266: every needs-you row the present step builds offers `discuss`, whichever facts kind or work state put it there.
import { describe, expect, it } from 'vitest'
import { present } from '../../../src/core/present.js'
import { DEFAULT_REPO_POLICY, type BusyWork, type Facts, type PresentAnnotations, type RowState, type SubjectKind } from '../../../src/core/model.js'
import { busyCases, idleCases } from '../../fixtures/row-states.js'

const none: PresentAnnotations = { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false }
const SUBJECTS: readonly SubjectKind[] = ['story', 'epic', 'pr', 'env']
const factsUnderWork = (kind: SubjectKind): Facts =>
  kind === 'pr' ? { kind: 'draft' } : kind === 'env' ? { kind: 'env-red', branch: 'develop', sha: 'abcdef0123' } : { kind: 'ready' }

const states: Array<{ name: string; state: RowState; kind: SubjectKind }> = [
  ...idleCases().map((c) => ({ name: `idle ${c.name}`, kind: c.subject, state: { kind: 'idle', facts: c.facts, t3: 'ok' } as RowState })),
  ...busyCases().flatMap((c: { name: string; work: BusyWork }) => SUBJECTS.map((kind) => ({ name: `${kind} busy ${c.name}`, kind, state: { kind: 'busy', work: c.work, facts: factsUnderWork(kind) } as RowState }))),
]

describe('docketship#3266: discuss on every needs-you row', () => {
  const needsYou = states.map((s) => ({ ...s, p: present(s.state, none, DEFAULT_REPO_POLICY, { kind: s.kind }) })).filter((s) => s.p.section === 'needs-you')

  it('the fixtures reach needs-you rows of every facts kind and work state', () => {
    expect(needsYou.length).toBeGreaterThan(20)
  })

  it.each(needsYou.map((s) => [s.name, s.p] as const))('%s lists discuss', (_name, p) => {
    expect(p.actions.map((a) => a.op)).toContain('discuss')
    expect(p.actions.find((a) => a.op === 'discuss')?.disabled).toBeUndefined()
  })

  it('lists discuss once, in the thread group, on a row that already offers Thread on this', () => {
    const p = present({ kind: 'idle', facts: { kind: 'needs-owner', need: 'answer', detail: 'which db?' }, t3: 'ok' }, none, DEFAULT_REPO_POLICY, { kind: 'story' })
    expect(p.actions.filter((a) => a.op === 'discuss')).toHaveLength(1)
    const ops = p.actions.map((a) => a.op)
    expect(ops.indexOf('discuss')).toBeLessThan(ops.indexOf('close'))
  })

  it('lists discuss on no row outside needs-you', () => {
    const outside = states.map((s) => present(s.state, none, DEFAULT_REPO_POLICY, { kind: s.kind })).filter((p) => p.section !== 'needs-you')
    expect(outside.length).toBeGreaterThan(20)
    for (const p of outside) expect(p.actions.map((a) => a.op)).not.toContain('discuss')
  })
})

// Live, 2026-12-04: a PR row asked the owner "Merge this PR?" from a busy PR row whose actions were open, reply, settle, discuss and open-issue, so the card had no way to reach the PR it asked about.
describe('Open PR on every PR row that asks the owner', () => {
  const prNeeds = states.filter((s) => s.kind === 'pr').map((s) => ({ ...s, p: present(s.state, none, DEFAULT_REPO_POLICY, { kind: 'pr' }) })).filter((s) => s.p.section === 'needs-you')

  it('the fixtures reach busy and idle PR rows in needs-you', () => {
    expect(prNeeds.some((s) => s.state.kind === 'busy')).toBe(true)
    expect(prNeeds.some((s) => s.state.kind === 'idle')).toBe(true)
  })

  it.each(prNeeds.map((s) => [s.name, s.p] as const))('%s lists open-pr', (_name, p) => {
    expect(p.actions.map((a) => a.op)).toContain('open-pr')
  })
})
