// docketship#4071 (reqts/lessons.md § State machine): `deriveLesson` turns a lesson row, the ledger and policy into a state and its next deadline; `presentLesson` gives each state a section, label and actions.
import { describe, expect, it, vi } from 'vitest'
import {
  DAY_MS, DEFAULT_LESSON_POLICY, deriveLesson, presentLesson,
  type LessonLedger, type LessonPolicy, type LessonRowFacts, type LessonState,
} from '../../src/core/lesson.js'

const T0 = Date.UTC(2026, 10, 24, 12, 0, 0)
const NOW = T0 + 10 * DAY_MS
const PR = { repo: 'docketship/docketship', number: 4100, url: 'https://github.com/docketship/docketship/pull/4100' }

const row = (over: Partial<LessonRowFacts> = {}): LessonRowFacts => ({
  state: 'active', seen: 1, helped: 0, harmed: 0, createdAt: T0, lastUsedAt: T0 + DAY_MS, distinctThreads: 1, distinctStories: 0, ...over,
})
const NO_LEDGER: LessonLedger = { promotion: null, supersededBy: null, retired: null }
const derive = (facts: LessonRowFacts, ledger: LessonLedger = NO_LEDGER, now = NOW, policy: LessonPolicy = DEFAULT_LESSON_POLICY) => deriveLesson(facts, ledger, policy, now)

describe('deriveLesson: proposed', () => {
  it('stays proposed with seen 1 and a deadline 30 days after creation', () => {
    const out = derive(row({ state: 'proposed', seen: 1, lastUsedAt: null }))
    expect(out.state).toEqual({ kind: 'proposed', seen: 1 })
    expect(out.storedState).toBe('proposed')
    expect(out.deadlineAt).toBe(T0 + 30 * DAY_MS)
  })

  it('becomes active when seen is 2 from two distinct threads', () => {
    const out = derive(row({ state: 'proposed', seen: 2, distinctThreads: 2, lastUsedAt: null }))
    expect(out.state.kind).toBe('active')
    expect(out.storedState).toBe('active')
  })

  it('stays proposed when seen is 2 but both sightings came from one thread', () => {
    const out = derive(row({ state: 'proposed', seen: 2, distinctThreads: 1, lastUsedAt: null }))
    expect(out.state.kind).toBe('proposed')
  })

  it('retires as idle at the 30-day deadline with no second sighting', () => {
    const out = derive(row({ state: 'proposed', lastUsedAt: null }), NO_LEDGER, T0 + 30 * DAY_MS)
    expect(out.state).toEqual({ kind: 'retired', why: 'idle', at: T0 + 30 * DAY_MS })
    expect(out.storedState).toBe('retired')
    expect(out.deadlineAt).toBeNull()
  })
})

describe('deriveLesson: active', () => {
  it('stays active with the idle deadline 90 days after last use', () => {
    const out = derive(row({ helped: 2, lastUsedAt: T0 + 2 * DAY_MS }))
    expect(out.state).toEqual({ kind: 'active', helped: 2, harmed: 0, lastUsedAt: T0 + 2 * DAY_MS })
    expect(out.deadlineAt).toBe(T0 + 92 * DAY_MS)
  })

  it('counts the idle deadline from creation when the lesson was never used', () => {
    const out = derive(row({ lastUsedAt: null }))
    expect(out.deadlineAt).toBe(T0 + 90 * DAY_MS)
  })

  it('retires as idle once last use is 90 days old', () => {
    const out = derive(row({ lastUsedAt: T0 }), NO_LEDGER, T0 + 90 * DAY_MS)
    expect(out.state).toEqual({ kind: 'retired', why: 'idle', at: T0 + 90 * DAY_MS })
    expect(out.storedState).toBe('retired')
  })

  it('is promotable at 5 helped over 3 stories with 0 harmed', () => {
    const out = derive(row({ helped: 5, distinctStories: 3 }))
    expect(out.state).toEqual({ kind: 'promotable', helped: 5, harmed: 0 })
    expect(out.storedState).toBe('active')
  })

  it.each([
    ['4 helped', { helped: 4, distinctStories: 3 }],
    ['5 helped over 2 stories', { helped: 5, distinctStories: 2 }],
    ['5 helped, 1 harmed', { helped: 5, distinctStories: 3, harmed: 1 }],
  ])('is not promotable at %s', (_name, over) => {
    expect(derive(row(over)).state.kind).toBe('active')
  })

  it('applies a policy override of the promotion numbers', () => {
    const policy: LessonPolicy = { promoteAfter: { helped: 2, stories: 1 } }
    expect(derive(row({ helped: 2, distinctStories: 1 }), NO_LEDGER, NOW, policy).state.kind).toBe('promotable')
    expect(derive(row({ helped: 2, distinctStories: 1 })).state.kind).toBe('active')
  })

  it('retires as harmed at harmed 3, helped 5', () => {
    const out = derive(row({ helped: 5, harmed: 3, distinctStories: 3 }))
    expect(out.state).toEqual({ kind: 'retired', why: 'harmed', at: NOW })
    expect(out.storedState).toBe('retired')
    expect(out.deadlineAt).toBeNull()
  })

  it('stays active at harmed 3, helped 7 (3 x 2 < 7)', () => {
    expect(derive(row({ helped: 7, harmed: 3 })).state.kind).toBe('active')
  })

  it('stays active at harmed 2, helped 0 (fewer than 3 harmed)', () => {
    expect(derive(row({ helped: 0, harmed: 2 })).state.kind).toBe('active')
  })
})

describe('deriveLesson: promoting and terminal states', () => {
  const promoting = row({ state: 'promoting', helped: 5, distinctStories: 3 })
  const SINCE = NOW - 3 * DAY_MS

  it('stays promoting with a deadline 14 days after the Promote click', () => {
    const out = derive(promoting, { ...NO_LEDGER, promotion: { pr: PR, since: SINCE, outcome: 'open', rulePath: null } })
    expect(out.state).toEqual({ kind: 'promoting', pr: PR, since: SINCE, deadline: SINCE + 14 * DAY_MS })
    expect(out.deadlineAt).toBe(SINCE + 14 * DAY_MS)
    expect(out.storedState).toBe('promoting')
  })

  it('becomes promoted when the rule PR merged', () => {
    const out = derive(promoting, { ...NO_LEDGER, promotion: { pr: PR, since: SINCE, outcome: 'merged', rulePath: '.claude/rules/x.md' } })
    expect(out.state).toEqual({ kind: 'promoted', pr: PR, rulePath: '.claude/rules/x.md' })
    expect(out.storedState).toBe('promoted')
    expect(out.deadlineAt).toBeNull()
  })

  it('returns to active with its counters when the rule PR closed unmerged', () => {
    const out = derive(promoting, { ...NO_LEDGER, promotion: { pr: PR, since: SINCE, outcome: 'closed', rulePath: null } })
    expect(out.state.kind).toBe('promotable')
    expect(out.storedState).toBe('active')
  })

  it('returns to promotable, marked stale, 14 days after the click with no merge', () => {
    const since = NOW - 14 * DAY_MS
    const out = derive(promoting, { ...NO_LEDGER, promotion: { pr: PR, since, outcome: 'open', rulePath: null } })
    expect(out.state).toEqual({ kind: 'promotable', helped: 5, harmed: 0, stalePr: PR })
    expect(out.storedState).toBe('active')
  })

  it('treats a promoting row with no promotion record as active', () => {
    expect(derive(promoting).storedState).toBe('active')
  })

  it('keeps superseded and retired terminal, with no deadline', () => {
    const sup = derive(row({ state: 'superseded' }), { ...NO_LEDGER, supersededBy: { by: 'L-9', at: T0 + DAY_MS } })
    expect(sup.state).toEqual({ kind: 'superseded', by: 'L-9', at: T0 + DAY_MS })
    expect(sup.deadlineAt).toBeNull()
    const ret = derive(row({ state: 'retired' }), { ...NO_LEDGER, retired: { why: 'owner', at: T0 + 2 * DAY_MS } })
    expect(ret.state).toEqual({ kind: 'retired', why: 'owner', at: T0 + 2 * DAY_MS })
    expect(ret.deadlineAt).toBeNull()
  })
})

describe('deriveLesson: clock', () => {
  it('reads no clock and returns every deadline as an integer instant', () => {
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => { throw new Error('Date.now() called in core') })
    try {
      const cases: Array<[LessonRowFacts, LessonLedger]> = [
        [row({ state: 'proposed', lastUsedAt: null }), NO_LEDGER],
        [row({ lastUsedAt: T0 }), NO_LEDGER],
        [row({ state: 'promoting' }), { ...NO_LEDGER, promotion: { pr: PR, since: NOW - DAY_MS, outcome: 'open', rulePath: null } }],
      ]
      for (const [facts, ledger] of cases) {
        const { deadlineAt } = derive(facts, ledger)
        expect(Number.isInteger(deadlineAt)).toBe(true)
      }
    } finally {
      spy.mockRestore()
    }
  })

  it('gives the same answer for the same now', () => {
    const facts = row({ helped: 2 })
    expect(derive(facts)).toEqual(derive(facts))
  })
})

describe('presentLesson', () => {
  // One state per LessonState kind; the table fails to compile when a kind is missing.
  const STATES: Record<LessonState['kind'], LessonState> = {
    proposed: { kind: 'proposed', seen: 1 },
    active: { kind: 'active', helped: 1, harmed: 0, lastUsedAt: T0 },
    promotable: { kind: 'promotable', helped: 5, harmed: 0 },
    promoting: { kind: 'promoting', pr: PR, since: T0, deadline: T0 + 14 * DAY_MS },
    promoted: { kind: 'promoted', pr: PR, rulePath: '.claude/rules/x.md' },
    superseded: { kind: 'superseded', by: 'L-9', at: T0 },
    retired: { kind: 'retired', why: 'idle', at: T0 },
  }

  it.each(Object.entries(STATES))('returns a section, label and action list for %s', (_kind, state) => {
    const out = presentLesson(state, 'Run the guard before push')
    expect(['needs-you', 'waiting', 'lessons-page']).toContain(out.section)
    expect(out.label.length).toBeGreaterThan(0)
    expect(Array.isArray(out.actions)).toBe(true)
  })

  it('puts promotable in needs-you / promote with the four spec actions', () => {
    const out = presentLesson(STATES.promotable, 'Run the guard before push')
    expect(out).toMatchObject({ section: 'needs-you', need: 'promote', label: 'Promote to rule: Run the guard before push', actions: ['promote', 'retire', 'open-lesson', 'open-evidence'] })
  })

  it('puts promoting in waiting with Open PR', () => {
    expect(presentLesson(STATES.promoting, 't')).toMatchObject({ section: 'waiting', label: 'Rule PR open: #4100', actions: ['open-pr'] })
  })

  it('lists proposed and active only on the Lessons page', () => {
    expect(presentLesson(STATES.proposed, 't').section).toBe('lessons-page')
    expect(presentLesson(STATES.active, 't').section).toBe('lessons-page')
  })

  it('labels a stale promote PR', () => {
    const out = presentLesson({ kind: 'promotable', helped: 5, harmed: 0, stalePr: PR }, 'T')
    expect(out.label).toBe('Promote PR stale: T')
  })
})
