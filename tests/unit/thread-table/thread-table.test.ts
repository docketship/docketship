// docketship#2053: one ordered row list decides a subject's thread state. Each row carries its trigger, event, guard text, predicate and declared state.
import { describe, expect, it } from 'vitest'
import { THREAD_ROWS, THREAD_STATES, evaluateThread, threadState, threadStateName } from '../../../packages/core/src/index.ts'
import { DEFAULT_BUDGETS, NO_STORIES_HEADING } from '../../../src/core/model.js'
import { ago, facts, finishedWith, launch, msg, MIN, now, nudge, ROW_INPUT, run, thread } from './helpers.ts'

const KINDS = new Set(['op', 'webhook', 'sweep', 't3', 'tick', 'ending'])

describe('thread rows', () => {
  it('has 30 rows in evaluation order, the last one matching any facts', () => {
    expect(THREAD_ROWS).toHaveLength(30)
    expect(THREAD_ROWS.map((r) => r.id)).toEqual(Object.keys(ROW_INPUT))
    expect(THREAD_ROWS[THREAD_ROWS.length - 1]?.id).toBe('none')
  })

  it('gives every row a trigger kind, an event, and a guard text that is safe as a Mermaid edge label', () => {
    for (const r of THREAD_ROWS) {
      expect(KINDS.has(r.trigger), r.id).toBe(true)
      expect(r.event.length, r.id).toBeGreaterThan(0)
      expect(r.guard, r.id).toMatch(/^[^:;"{}\n]+$/)
      expect(THREAD_STATES, r.id).toContain(r.to)
    }
  })

  it('declares every state in THREAD_STATES as the `to` of some row', () => {
    expect([...new Set(THREAD_ROWS.map((r) => r.to))].sort()).toEqual([...THREAD_STATES].sort())
  })

  for (const [i, row] of THREAD_ROWS.entries()) {
    it(`${row.id}: its predicate matches its minimal input, no earlier row does, and the result is ${row.to}`, () => {
      const input = ROW_INPUT[row.id]
      if (input === undefined) throw new Error(`no input for ${row.id}`)
      for (const earlier of THREAD_ROWS.slice(0, i)) expect(earlier.when(input, now), `${earlier.id} must not match the input of ${row.id}`).toBeNull()
      const result = evaluateThread(input, now)
      expect(result.row.id).toBe(row.id)
      expect(threadStateName(result.work)).toBe(row.to)
      expect(threadState(input, now)).toEqual(result.work)
      const direct = row.when(input, now)
      expect(direct).not.toBeNull()
      if (direct !== null) expect(threadStateName(direct)).toBe(row.to)
    })
  }
})

describe('threadState', () => {
  it('a typed report classifies before the prose parsers: a settled report beats a WAITING ON line', () => {
    const f = facts([finishedWith('WAITING ON JAMES: x')], { issue: { parked: [], labels: [], report: { state: 'settled' } } })
    expect(threadStateName(threadState(f, now))).toBe('ReportedDone')
  })

  it('the prose fallback runs when no report exists: the same WAITING ON line reads Waiting', () => {
    expect(threadStateName(threadState(facts([finishedWith('WAITING ON JAMES: x')]), now))).toBe('Waiting')
  })

  it('a report with a waitsOn login waits on that person; a ref alone waits on the merge; neither waits on James', () => {
    const wait = (report: { waitsOn?: string; ref?: string }) => {
      const w = threadState(facts([finishedWith('ok')], { issue: { parked: [], labels: [], report: { state: 'waiting', ...report } } }), now)
      return w.kind === 'ended' && w.ending.kind === 'waiting-on' ? w.ending.wait : null
    }
    expect(wait({ waitsOn: 'bob' })).toEqual({ kind: 'person', login: 'bob' })
    expect(wait({ ref: '#7' })).toEqual({ kind: 'merge', ref: '#7', trigger: 'close' })
    expect(wait({})).toEqual({ kind: 'james' })
  })

  it('a failed run beats a typed report', () => {
    const f = facts([thread({ runs: [run('failed')], messages: [msg()] })], { issue: { parked: [], labels: [], report: { state: 'settled' } } })
    expect(threadStateName(threadState(f, now))).toBe('Errored')
  })

  it('a newer failed launch replaces an errored ending, but not a quota ending', () => {
    const failed = launch({ errorCode: 't3-rejected', createdAt: ago(MIN) })
    const errored = facts([thread({ runs: [run('failed', { error: 'boom' })], createdAt: ago(30 * MIN) })], { launches: [failed] })
    expect(threadStateName(threadState(errored, now))).toBe('Errored')
    const newer = facts([thread({ runs: [run('failed', { error: 'boom' })], createdAt: ago(30 * MIN) })], { launches: [launch({ errorCode: 'internal', createdAt: ago(MIN) })] })
    expect(threadStateName(threadState(newer, now))).toBe('LaunchFailed')
    const quota = facts([thread({ runs: [run('failed', { error: 'You hit your weekly limit' })], createdAt: ago(30 * MIN) })], { launches: [launch({ errorCode: 'internal', createdAt: ago(MIN) })] })
    expect(threadStateName(threadState(quota, now))).toBe('ErroredQuota')
  })

  // docketship#4319: the table skips both stall rows for facts from a failed environment read, as `work()` does.
  it.each([
    ['stalled-quiet-running', 'Working'],
    ['stalled-quiet-delegating', 'Delegating'],
    ['stalled-first-reply', 'Starting'],
  ])('the %s input read from a failed environment read is %s, not Stalled', (row, state) => {
    const input = ROW_INPUT[row]
    if (input === undefined) throw new Error(`no input for ${row}`)
    const bound = input.bound.map((t) => ({ ...t, lastGoodAt: ago(MIN) }))
    expect(threadStateName(threadState(facts(bound), now))).toBe(state)
  })

  it('a nudge past the cap ends the nudging: Silent turns Missing', () => {
    const t = finishedWith('ok')
    const nudges = [nudge(t.threadId, ago(30_000)), nudge(t.threadId, ago(20_000))]
    expect(threadStateName(threadState(facts([t], { automation: nudges.slice(0, 1) }), now))).toBe('Silent')
    expect(threadStateName(threadState(facts([t], { automation: nudges }), now))).toBe('Missing')
    expect(DEFAULT_BUDGETS.nudgeCap).toBe(2)
  })

  it('a dropped nudge, or a thread on a remote environment this bridge did not launch, reads Missing', () => {
    const t = finishedWith('ok')
    const newest = t.messages[0]
    const dropped = { threadId: t.threadId, rule: 'nudge' as const, key: newest?.id ?? null, value: null, at: ago(10_000), status: 'dropped' as const }
    expect(threadStateName(threadState(facts([t], { automation: [dropped] }), now))).toBe('Missing')
    expect(threadStateName(threadState(facts([t], { foreignThreads: new Set([t.threadId]) }), now))).toBe('Missing')
  })

  it('an epic that waits on children with filed children reads Waiting; any other issue reads a Question naming the problem', () => {
    const t = finishedWith('WAITING ON #children')
    const epic = { parked: [], labels: [], kind: 'epic' as const, epicChildren: { problems: [] }, children: [{ ref: 'o/r#2', state: 'open' as const }] }
    expect(threadStateName(threadState(facts([t], { issue: epic }), now))).toBe('Waiting')
    const w = threadState(facts([t], { issue: { ...epic, children: [] } }), now)
    expect(w.kind === 'ended' && w.ending.kind === 'question' ? w.ending.text : null).toBe('no children filed')
  })

  // docketship#4615: `no ## Stories heading` must not turn an epic's real WAITING ON #children into a question the card shows as the thread's ask.
  it('a missing ## Stories heading does not end an epic wait on children; a real child problem still asks', () => {
    const t = finishedWith('WAITING ON #children')
    const epic = { parked: [], labels: [], kind: 'epic' as const, epicChildren: { problems: [NO_STORIES_HEADING] }, children: [{ ref: 'o/r#2', state: 'open' as const }] }
    expect(threadStateName(threadState(facts([t], { issue: epic }), now))).toBe('Waiting')
    const real = { ...epic, epicChildren: { problems: ['sub-issue list is incomplete'] } }
    const w = threadState(facts([t], { issue: real }), now)
    expect(w.kind === 'ended' && w.ending.kind === 'question' ? w.ending.text : null).toBe('sub-issue list is incomplete')
  })
})
