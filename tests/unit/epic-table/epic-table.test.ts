// docketship#2044: one ordered row list decides an epic's state. Each row carries its trigger, event, guard text, predicate and declared state.
import { describe, expect, it } from 'vitest'
import { EPIC_ROWS, EPIC_STATES, epicState, epicStateName, evaluateEpic } from '../../../packages/core/src/index.ts'
import { at, claimed, epicIssue, facts, marker, now, policy, ref, ROW_INPUT } from './helpers.ts'

const KINDS = new Set(['op', 'webhook', 'sweep', 't3', 'tick', 'ending'])

describe('epic rows', () => {
  it('has 15 rows: 13 base rows in docs/architecture/state-machines.md order, then the done-claimed and verify-close overrides', () => {
    expect(EPIC_ROWS.map((r) => r.id)).toEqual([
      'closed-items', 'closed-dropped', 'closed-done', 'deferred', 'held-on-hold', 'held-data', 'blocked-marker-held', 'blocked-marker-blocked',
      'blocked-by', 'answer', 'proposed', 'verify', 'ready', 'done-claimed', 'verify-close',
    ])
    expect(EPIC_ROWS.filter((r) => r.phase === 'override').map((r) => r.id)).toEqual(['done-claimed', 'verify-close'])
    expect(EPIC_ROWS[EPIC_ROWS.length - 1]?.phase).toBe('override')
  })

  it('gives every row a trigger kind, an event, and a guard text that is safe as a Mermaid edge label', () => {
    for (const r of EPIC_ROWS) {
      expect(KINDS.has(r.trigger), r.id).toBe(true)
      expect(r.event.length, r.id).toBeGreaterThan(0)
      expect(r.guard, r.id).toMatch(/^[^:;"{}\n]+$/)
      expect(EPIC_STATES, r.id).toContain(r.to)
    }
  })

  it('declares every state in EPIC_STATES as the `to` of some row', () => {
    expect([...new Set(EPIC_ROWS.map((r) => r.to))].sort()).toEqual([...EPIC_STATES].sort())
  })

  it('has a minimal input for every row, and no stray inputs', () => {
    expect(Object.keys(ROW_INPUT).sort()).toEqual(EPIC_ROWS.map((r) => r.id).sort())
  })

  for (const [i, row] of EPIC_ROWS.entries()) {
    it(`${row.id}: its predicate matches its minimal input, no earlier row does, and the result is ${row.to}`, () => {
      const input = ROW_INPUT[row.id]
      if (input === undefined) throw new Error(`no input for ${row.id}`)
      for (const earlier of row.phase === 'base' ? EPIC_ROWS.slice(0, i) : []) {
        if (earlier.phase === 'base') expect(earlier.when(input, now), `${earlier.id} must not match the input of ${row.id}`).toBeNull()
      }
      const result = evaluateEpic(input, now)
      expect(result.row.id).toBe(row.id)
      expect(epicStateName(result.disposition)).toBe(row.to)
      expect(epicState(input, now).disposition).toEqual(result.disposition)
      if (row.phase === 'base') {
        const direct = row.when(input, now)
        expect(direct).not.toBeNull()
        if (direct !== null) expect(epicStateName(direct)).toBe(row.to)
      }
    })
  }
})

describe('epicState', () => {
  const waiting = (refs: string[]) => marker({ status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #children (thread t1)', refs })

  it('a hold beats a proposed label, and a proposed label beats a verify', () => {
    expect(epicStateName(epicState(facts({ labels: ['proposed', 'on-hold'] }), now).disposition)).toBe('HeldOnHold')
    expect(epicStateName(epicState(facts({ labels: ['proposed'], children: [ref(2, 'closed')] }), now).disposition)).toBe('Proposed')
  })

  it('an epic has no external hold: a policy hold label leaves it Ready', () => {
    const p = policy({ holds: [{ labels: ['ext'], unless: null, waitingOn: 'outside' }] })
    expect(epicStateName(epicState(facts({ labels: ['ext'] }, p), now).disposition)).toBe('Ready')
  })

  it('a WAITING ON #children marker is Blocked while a child is open and the child list matches the marker refs', () => {
    const f = facts({ marker: waiting(['o/r#2', 'o/r#3']), children: [ref(2, 'open'), ref(3, 'closed')], epicChildren: { problems: [] } })
    expect(epicState(f, now).disposition).toEqual({ kind: 'blocked', refs: ['o/r#2'] })
  })

  it('a WAITING ON #children marker is HeldMarker when the children were not read, have a problem, or changed', () => {
    const base = { marker: waiting(['o/r#2']), children: [ref(2, 'open')] }
    expect(epicState(facts(base), now).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'sub-issues not read' } })
    expect(epicState(facts({ ...base, epicChildren: { problems: ['no ## Stories'] } }), now).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'no ## Stories' } })
    expect(epicState(facts({ ...base, children: [ref(2, 'open'), ref(3, 'open')], epicChildren: { problems: [] } }), now).disposition)
      .toEqual({ kind: 'held', why: { code: 'marker', text: 'epic children changed; reconfirm the wait' } })
  })

  it('a WAITING ON #children marker falls through to Verify once every child is closed', () => {
    const f = facts({ marker: waiting(['o/r#9']), children: [ref(2, 'closed')], epicChildren: { problems: [] } })
    expect(epicStateName(epicState(f, now).disposition)).toBe('Verify')
  })

  it('a deferred marker holds through the until day and reads ready the day after', () => {
    const f = facts({ marker: marker({ status: 'deferred', rawStatus: 'deferred', until: '2026-11-05' }) })
    expect(epicStateName(epicState(f, new Date(2026, 10, 5, 23, 59, 59)).disposition)).toBe('Deferred')
    expect(epicStateName(epicState(f, new Date(2026, 10, 6, 0, 0, 0)).disposition)).toBe('Ready')
  })

  it('the done-claimed override applies to a Ready epic, holds autoClose off with a hold, and skips a launch that followed', () => {
    expect(epicState(facts({}, policy(), { doneClaim: claimed }), now).disposition).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true })
    expect(epicState(facts({}, policy(), { doneClaim: { ...claimed, hold: 'risk is high' } }), now).disposition).toEqual({
      kind: 'needs-owner', need: 'done-claimed', detail: 'the last build thread ended as finished; held for James: risk is high',
    })
    expect(epicStateName(epicState({ ...at('Ready'), doneClaim: { ...claimed, launchedLater: true } }, now).disposition)).toBe('Ready')
    expect(epicStateName(epicState({ ...at('Proposed'), doneClaim: claimed }, now).disposition)).toBe('Proposed')
  })

  it('throws for a story, which is not an epic', () => {
    expect(() => epicState({ issue: epicIssue({ kind: 'story', key: 'story:o/r#1' }), policy: policy(), progress: { childClosedAt: [], prMergedAt: [] } }, now)).toThrow(/story/)
  })
})
