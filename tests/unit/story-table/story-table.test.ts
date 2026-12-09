// docketship#2035: one ordered row list decides a story's state. Each row carries its trigger, event, guard text, predicate and declared state;
// these tests keep the label and the behavior of a row from differing.
import { describe, expect, it } from 'vitest'
import { STORY_ROWS, STORY_STATES, UNDELIVERED_WAKE_REASON, evaluateStory, storyState, storyStateName } from '../../../packages/core/src/index.ts'
import { UNDELIVERED_WAKE_REASON as SRC_WAKE_REASON } from '../../../src/core/model.js'
import { at, claimed, facts, issue, marker, now, policy, ROW_INPUT } from './helpers.ts'

const KINDS = new Set(['op', 'webhook', 'sweep', 't3', 'tick', 'ending'])

describe('story rows', () => {
  it('has 23 rows: 21 base rows in docs/architecture/state-machines.md order, then the claimed-in-review and done-claimed overrides', () => {
    expect(STORY_ROWS.map((r) => r.id)).toEqual([
      'closed-items', 'closed-dropped', 'closed-done', 'deferred', 'held-untrusted-author', 'held-external', 'held-on-hold', 'held-data', 'blocked-marker-held', 'blocked-marker-blocked',
      'blocked-by', 'owner-inputs', 'decision-over-review', 'in-review', 'approve', 'answer', 'review', 'repro', 'define', 'stopped', 'ready', 'claimed-in-review', 'done-claimed',
    ])
    expect(STORY_ROWS.filter((r) => r.phase === 'override').map((r) => r.id)).toEqual(['claimed-in-review', 'done-claimed'])
    expect(STORY_ROWS[STORY_ROWS.length - 1]?.phase).toBe('override')
  })

  it('gives every row a trigger kind, an event, and a guard text that is safe as a Mermaid edge label', () => {
    for (const r of STORY_ROWS) {
      expect(KINDS.has(r.trigger), r.id).toBe(true)
      expect(r.event.length, r.id).toBeGreaterThan(0)
      expect(r.guard, r.id).toMatch(/^[^:;"{}\n]+$/)
      expect(STORY_STATES, r.id).toContain(r.to)
    }
  })

  it('declares every state in STORY_STATES as the `to` of some row', () => {
    expect([...new Set(STORY_ROWS.map((r) => r.to))].sort()).toEqual([...STORY_STATES].sort())
  })

  it('has a minimal input for every row, and no stray inputs', () => {
    expect(Object.keys(ROW_INPUT).sort()).toEqual(STORY_ROWS.map((r) => r.id).sort())
  })

  for (const [i, row] of STORY_ROWS.entries()) {
    it(`${row.id}: its predicate matches its minimal input, no earlier row does, and the result is ${row.to}`, () => {
      const input = ROW_INPUT[row.id]
      if (input === undefined) throw new Error(`no input for ${row.id}`)
      // The override row sits on a Ready or Stopped base state, so only base rows are checked against earlier base rows.
      for (const earlier of row.phase === 'base' ? STORY_ROWS.slice(0, i) : []) {
        if (earlier.phase === 'base') expect(earlier.when(input, now), `${earlier.id} must not match the input of ${row.id}`).toBeNull()
      }
      const result = evaluateStory(input, now)
      expect(result.row.id).toBe(row.id)
      expect(storyStateName(result.disposition)).toBe(row.to)
      expect(storyState(input, now)).toEqual(result.disposition)
      if (row.phase === 'base') {
        const direct = row.when(input, now)
        expect(direct).not.toBeNull()
        if (direct !== null) expect(storyStateName(direct)).toBe(row.to)
      }
    })
  }
})

describe('storyState', () => {
  it('a hold beats an open question (ruling 2, blocked decides before answer)', () => {
    expect(storyStateName(storyState(facts({ parked: ['q'], blockedBy: [{ ref: 'o/r#2', state: 'open' }] }), now))).toBe('Blocked')
  })

  it('the done-claimed override applies to ready and stopped, and a hold keeps autoClose off', () => {
    expect(storyState(facts({}, policy(), claimed), now)).toMatchObject({ kind: 'needs-owner', need: 'done-claimed', autoClose: true })
    expect(storyState(facts({}, policy(), { ...claimed, hold: 'the story scope risk is high' }), now)).toEqual({
      kind: 'needs-owner', need: 'done-claimed', detail: 'the last build thread ended as finished; held for James: the story scope risk is high',
    })
    expect(storyStateName(storyState({ ...at('Stopped'), doneClaim: claimed }, now))).toBe('DoneClaimed')
    expect(storyStateName(storyState({ ...at('Ready'), doneClaim: { ...claimed, launchedLater: true } }, now))).toBe('Ready')
    expect(storyStateName(storyState({ ...at('Stopped'), doneClaim: { ...claimed, launchedLater: true } }, now))).toBe('DoneClaimed')
    expect(storyStateName(storyState({ ...at('Define'), doneClaim: claimed }, now))).toBe('Define')
    expect(storyStateName(storyState({ ...at('Ready'), doneClaim: { ...claimed, idle: false } }, now))).toBe('Ready')
  })

  // docketship#4861: prediction#2599 read done-claimed while PR #3011, which closes it, was open; a `wake undelivered` marker had made it Ready.
  it('the claimed-in-review override reads a done claim on a wake-undelivered story with an open closing PR as in-review', () => {
    const wake = { marker: marker({ reason: UNDELIVERED_WAKE_REASON }), closingPrs: [{ repo: 'o/r', number: 7, url: 'https://github.com/o/r/pull/7' }] }
    expect(storyStateName(storyState(facts(wake), now))).toBe('Ready')
    expect(evaluateStory(facts(wake, policy(), claimed), now)).toMatchObject({ row: { id: 'claimed-in-review' }, disposition: { kind: 'in-review', prs: [{ number: 7 }] } })
    expect(storyStateName(storyState(facts(wake, policy(), { ...claimed, launchedLater: true }), now))).toBe('Ready')
    expect(storyStateName(storyState(facts(wake, policy(), { ...claimed, settledDone: false }), now))).toBe('Ready')
  })

  it('a deferred marker holds through the until day and reads ready the day after', () => {
    const f = facts({ marker: marker({ status: 'deferred', rawStatus: 'deferred', until: '2026-11-05' }) })
    expect(storyStateName(storyState(f, new Date(2026, 10, 5, 23, 59, 59)))).toBe('Deferred')
    expect(storyStateName(storyState(f, new Date(2026, 10, 6, 0, 0, 0)))).toBe('Ready')
  })

  it('throws for an epic, which is not a story', () => {
    expect(() => storyState({ issue: issue({ kind: 'epic', key: 'epic:o/r#1' }), policy: policy() }, now)).toThrow(/epic/)
  })

  it('keeps its own copy of the undelivered-wake reason, equal to the one in src/core/model.ts', () => {
    expect(UNDELIVERED_WAKE_REASON).toBe(SRC_WAKE_REASON)
  })
})
