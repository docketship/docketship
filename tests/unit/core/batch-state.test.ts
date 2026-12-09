// docketship#4083: the batch lifecycle (reqts/merge-batch.md § State machine) as a pure function over automation records.
import { describe, expect, it } from 'vitest'
import {
  AutomationRecordSchema,
  RULE_NAMES,
  type AutomationRecord,
} from '../../../src/core/model.js'
import { batchRecord, batchSubject, foldBatches, parseBatchState, step, type BatchConfig, type BatchEvent, type BatchState, type PrRef } from '../../../src/core/batch-state.js'

const MIN = 60_000
const NOW = new Date('2026-11-25T12:00:00.000Z')
const at = (offsetMs: number): string => new Date(NOW.getTime() + offsetMs).toISOString()
const pr = (n: number): PrRef => ({ number: n, headSha: `sha${n}` })
const prs = (...ns: number[]): PrRef[] => ns.map(pr)

const CONFIG: BatchConfig = { max: 4, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN, pauseAbandonMs: 6 * 60 * MIN }

const forming = (ns: number[], formedBy = at(10 * MIN)): BatchState => ({ kind: 'forming', prs: prs(...ns), formedBy })
const testing = (ns: number[], prefix = ns.length, testBy = at(45 * MIN)): BatchState => ({
  kind: 'testing', prs: prs(...ns), baseSha: 'base1', branch: 'docketship/batch/b-41', candidateSha: 'cand1', probe: { prefix }, testBy,
})
const green = (ns: number[]): BatchState => ({ kind: 'green', prs: prs(...ns), baseSha: 'base1', candidateSha: 'cand1' })
const landing = (ns: number[], landed: number[] = [], guilty: PrRef | null = null): BatchState => ({ kind: 'landing', prs: prs(...ns), baseSha: 'base1', landed, guilty })
const bisecting = (ns: number[], greenPrefix: number, redPrefix: number, probe: number, testBy = at(45 * MIN)): BatchState => ({
  kind: 'bisecting', prs: prs(...ns), baseSha: 'base1', greenPrefix, redPrefix, probe: { prefix: probe }, testBy,
})
const landed = (ns: number[], guilty: PrRef | null = null): BatchState => ({ kind: 'landed', prs: prs(...ns), guilty })
const abandoned = (ns: number[], reason: Extract<BatchState, { kind: 'abandoned' }>['reason']): BatchState => ({ kind: 'abandoned', prs: prs(...ns), reason })

const due = (n: number, over: Partial<Extract<BatchEvent, { type: 'pr-due' }>> = {}): BatchEvent => ({
  type: 'pr-due', pr: pr(n), optedIn: true, baseHasQueue: false, paused: false, openBatch: false, ...over,
})
const candidate = { baseSha: 'base1', branch: 'docketship/batch/b-41', candidateSha: 'cand1' }
const invalid = { ok: false, error: 'invalid-transition' } as const
const to = (state: BatchState) => ({ ok: true, state })

/** One row of the transition table in reqts/merge-batch.md, or one guard variant of it. `expected` is the next state or `invalid-transition`. */
interface Row {
  name: string
  from: BatchState | null
  event: BatchEvent
  now?: Date
  expected: BatchState | 'invalid-transition'
}

const clock = (offsetMs: number): Date => new Date(NOW.getTime() + offsetMs)

const TABLE: Row[] = [
  // (none) -> forming
  { name: 'none: a due PR on an opted-in repo forms a batch', from: null, event: due(1), expected: forming([1], at(10 * MIN)) },
  { name: 'none: a repo without merge_batch forms none', from: null, event: due(1, { optedIn: false }), expected: 'invalid-transition' },
  { name: 'none: a base with a queue forms none', from: null, event: due(1, { baseHasQueue: true }), expected: 'invalid-transition' },
  { name: 'none: a paused lane forms none', from: null, event: due(1, { paused: true }), expected: 'invalid-transition' },
  { name: 'none: an open batch for the repo and base forms none', from: null, event: due(1, { openBatch: true }), expected: 'invalid-transition' },
  // forming
  { name: 'forming: another due PR joins', from: forming([1]), event: due(2), expected: forming([1, 2]) },
  { name: 'forming: a PR at max does not join', from: forming([1, 2, 3, 4]), event: due(5), expected: 'invalid-transition' },
  { name: 'forming: a PR already in the batch does not join twice', from: forming([1, 2]), event: due(2), expected: 'invalid-transition' },
  { name: 'forming: the deadline with 2 PRs starts testing', from: forming([1, 2]), event: { type: 'form-closed', trigger: 'deadline', candidate }, now: clock(10 * MIN), expected: testing([1, 2], 2, at(55 * MIN)) },
  { name: 'forming: max reached starts testing before the deadline', from: forming([1, 2, 3, 4]), event: { type: 'form-closed', trigger: 'max', candidate }, expected: testing([1, 2, 3, 4], 4, at(45 * MIN)) },
  { name: 'forming: max trigger below max is invalid', from: forming([1, 2]), event: { type: 'form-closed', trigger: 'max', candidate }, expected: 'invalid-transition' },
  { name: 'forming: the deadline before formedBy is invalid', from: forming([1, 2]), event: { type: 'form-closed', trigger: 'deadline', candidate }, now: clock(9 * MIN), expected: 'invalid-transition' },
  { name: 'forming: 2 PRs and no candidate is invalid', from: forming([1, 2]), event: { type: 'form-closed', trigger: 'deadline' }, now: clock(10 * MIN), expected: 'invalid-transition' },
  { name: 'forming: the deadline with 1 PR abandons as single', from: forming([1]), event: { type: 'form-closed', trigger: 'deadline' }, now: clock(10 * MIN), expected: abandoned([1], 'single') },
  { name: 'forming: pause past pause_abandon abandons', from: forming([1, 2]), event: { type: 'paused-too-long', pausedSince: at(-6 * 60 * MIN - 1) }, expected: abandoned([1, 2], 'paused-too-long') },
  { name: 'forming: pause not past pause_abandon is invalid', from: forming([1, 2]), event: { type: 'paused-too-long', pausedSince: at(-60 * MIN) }, expected: 'invalid-transition' },
  { name: 'forming: a changed PR leaves the batch', from: forming([1, 2]), event: { type: 'pr-changed', number: 1 }, expected: forming([2]) },
  { name: 'forming: the last PR changing abandons as base-moved', from: forming([1]), event: { type: 'pr-changed', number: 1 }, expected: abandoned([1], 'base-moved') },
  { name: 'forming: a change on a PR outside the batch is invalid', from: forming([1, 2]), event: { type: 'pr-changed', number: 9 }, expected: 'invalid-transition' },
  { name: 'forming: a merge conflict while the candidate is built names the PR', from: forming([1, 2]), event: { type: 'conflict', pr: pr(2) }, expected: { ...abandoned([1, 2], 'conflict'), culprit: pr(2) } as BatchState },
  { name: 'forming: no candidate test_timeout after formedBy abandons as ci-timeout', from: forming([1, 2]), event: { type: 'timeout' }, now: clock(55 * MIN), expected: abandoned([1, 2], 'ci-timeout') },
  { name: 'forming: a timeout before formedBy plus test_timeout is invalid', from: forming([1, 2]), event: { type: 'timeout' }, now: clock(54 * MIN), expected: 'invalid-transition' },
  // testing
  { name: 'testing: batch checks pass on the candidate', from: testing([1, 2, 3]), event: { type: 'batch-checks', candidateSha: 'cand1', result: 'pass' }, expected: green([1, 2, 3]) },
  { name: 'testing: checks on another sha are invalid', from: testing([1, 2, 3]), event: { type: 'batch-checks', candidateSha: 'old', result: 'pass' }, expected: 'invalid-transition' },
  // docketship#5244: a red batch of one PR probes the base alone before it blames that PR.
  { name: 'testing: a failure at prefix 1 probes the base alone (prefix 0)', from: testing([1, 2], 1), event: { type: 'batch-checks', candidateSha: 'cand1', result: 'fail' }, expected: bisecting([1, 2], 0, 1, 0) },
  { name: 'testing: a failure at prefix 4 starts bisecting at the midpoint', from: testing([1, 2, 3, 4]), event: { type: 'batch-checks', candidateSha: 'cand1', result: 'fail' }, now: clock(5 * MIN), expected: bisecting([1, 2, 3, 4], 0, 4, 2, at(50 * MIN)) },
  { name: 'testing: a failure at prefix 3 probes prefix 1', from: testing([1, 2, 3]), event: { type: 'batch-checks', candidateSha: 'cand1', result: 'fail' }, expected: bisecting([1, 2, 3], 0, 3, 1) },
  { name: 'testing: testBy passed abandons as ci-timeout', from: testing([1, 2]), event: { type: 'timeout' }, now: clock(45 * MIN), expected: abandoned([1, 2], 'ci-timeout') },
  { name: 'testing: a timeout before testBy is invalid', from: testing([1, 2]), event: { type: 'timeout' }, now: clock(44 * MIN), expected: 'invalid-transition' },
  { name: 'testing: a merge conflict abandons as conflict', from: testing([1, 2]), event: { type: 'conflict' }, expected: abandoned([1, 2], 'conflict') },
  { name: 'testing: a pushed or closed PR abandons as base-moved', from: testing([1, 2, 3]), event: { type: 'pr-changed', number: 2 }, expected: abandoned([1, 2, 3], 'base-moved') },
  { name: 'testing: a change on a PR outside the batch is invalid', from: testing([1, 2]), event: { type: 'pr-changed', number: 9 }, expected: 'invalid-transition' },
  // green
  { name: 'green: a pushed or closed PR abandons as base-moved', from: green([1, 2]), event: { type: 'pr-changed', number: 1 }, expected: abandoned([1, 2], 'base-moved') },
  { name: 'green: landing allowed starts landing and keeps the tested sha', from: green([1, 2]), event: { type: 'land', paused: false, baseHeadSha: 'base1' }, expected: { ...landing([1, 2]), candidateSha: 'cand1' } as BatchState },
  { name: 'green: a paused lane does not land', from: green([1, 2]), event: { type: 'land', paused: true, baseHeadSha: 'base1' }, expected: 'invalid-transition' },
  { name: 'green: a moved base does not land', from: green([1, 2]), event: { type: 'land', paused: false, baseHeadSha: 'base2' }, expected: 'invalid-transition' },
  { name: 'green: a moved base abandons as base-moved', from: green([1, 2]), event: { type: 'base-head', baseHeadSha: 'base2' }, expected: abandoned([1, 2], 'base-moved') },
  { name: 'green: an unmoved base is no event', from: green([1, 2]), event: { type: 'base-head', baseHeadSha: 'base1' }, expected: 'invalid-transition' },
  { name: 'green: pause past pause_abandon abandons', from: green([1, 2]), event: { type: 'paused-too-long', pausedSince: at(-7 * 60 * MIN) }, expected: abandoned([1, 2], 'paused-too-long') },
  // landing
  { name: 'landing: the first PR merged', from: landing([1, 2, 3]), event: { type: 'pr-merged', number: 1 }, expected: landing([1, 2, 3], [1]) },
  { name: 'landing: a PR merged out of batch order is invalid', from: landing([1, 2, 3]), event: { type: 'pr-merged', number: 2 }, expected: 'invalid-transition' },
  { name: 'landing: the last PR merged ends landed', from: landing([1, 2, 3], [1, 2]), event: { type: 'pr-merged', number: 3 }, expected: landed([1, 2, 3]) },
  { name: 'landing: the last PR merged keeps the guilty PR', from: landing([1, 2], [1], pr(3)), event: { type: 'pr-merged', number: 2 }, expected: landed([1, 2], pr(3)) },
  { name: 'landing: a head change on an unmerged PR abandons as base-moved', from: landing([1, 2, 3], [1]), event: { type: 'pr-changed', number: 2 }, expected: abandoned([1, 2, 3], 'base-moved') },
  { name: 'landing: a change on a merged PR is invalid', from: landing([1, 2, 3], [1]), event: { type: 'pr-changed', number: 1 }, expected: 'invalid-transition' },
  { name: 'landing: a change on a PR outside the batch is invalid', from: landing([1, 2, 3], [1]), event: { type: 'pr-changed', number: 9 }, expected: 'invalid-transition' },
  // bisecting
  { name: 'bisecting: a green probe raises greenPrefix and probes the midpoint', from: bisecting([1, 2, 3, 4], 0, 4, 2), event: { type: 'probe-result', prefix: 2, result: 'pass' }, now: clock(5 * MIN), expected: bisecting([1, 2, 3, 4], 2, 4, 3, at(50 * MIN)) },
  { name: 'bisecting: a red probe lowers redPrefix and probes the midpoint', from: bisecting([1, 2, 3, 4, 5, 6, 7, 8], 0, 8, 4), event: { type: 'probe-result', prefix: 4, result: 'fail' }, expected: bisecting([1, 2, 3, 4, 5, 6, 7, 8], 0, 4, 2) },
  { name: 'bisecting: a red probe that closes the range lands the green prefix and blames the PR', from: bisecting([1, 2, 3, 4], 2, 4, 3), event: { type: 'probe-result', prefix: 3, result: 'fail' }, expected: landing([1, 2], [], pr(3)) },
  { name: 'bisecting: a green probe at redPrefix minus 1 lands the green prefix', from: bisecting([1, 2, 3], 1, 3, 2), event: { type: 'probe-result', prefix: 2, result: 'pass' }, expected: landing([1, 2], [], pr(3)) },
  { name: 'bisecting: a red range closing at greenPrefix 0 probes the base alone (prefix 0)', from: bisecting([1, 2, 3], 0, 3, 1), event: { type: 'probe-result', prefix: 1, result: 'fail' }, expected: bisecting([1, 2, 3], 0, 1, 0) },
  { name: 'bisecting: a green base alone blames PR 1 and lands nothing', from: bisecting([1, 2, 3], 0, 1, 0), event: { type: 'probe-result', prefix: 0, result: 'pass' }, expected: landed([], pr(1)) },
  { name: 'bisecting: a red base alone abandons as base-red and blames no PR', from: bisecting([1, 2, 3], 0, 1, 0), event: { type: 'probe-result', prefix: 0, result: 'fail' }, expected: abandoned([1, 2, 3], 'base-red') },
  { name: 'bisecting: a result for another prefix is invalid', from: bisecting([1, 2, 3, 4], 0, 4, 2), event: { type: 'probe-result', prefix: 3, result: 'pass' }, expected: 'invalid-transition' },
  { name: 'bisecting: testBy passed abandons as ci-timeout', from: bisecting([1, 2, 3, 4], 0, 4, 2), event: { type: 'timeout' }, now: clock(45 * MIN), expected: { ...abandoned([1, 2, 3, 4], 'ci-timeout'), red: true } as BatchState },
  { name: 'bisecting: a timeout before testBy is invalid', from: bisecting([1, 2, 3, 4], 0, 4, 2), event: { type: 'timeout' }, now: clock(1 * MIN), expected: 'invalid-transition' },
  // any open state
  ...(['forming', 'testing', 'green', 'landing', 'bisecting'] as const).map((kind): Row => ({
    name: `${kind}: the base gaining a merge queue abandons as queue-appeared`,
    from: { forming: forming([1, 2]), testing: testing([1, 2]), green: green([1, 2]), landing: landing([1, 2]), bisecting: bisecting([1, 2, 3, 4], 0, 4, 2) }[kind],
    event: { type: 'queue-appeared' },
    expected: abandoned(kind === 'bisecting' ? [1, 2, 3, 4] : [1, 2], 'queue-appeared'),
  })),
  ...(['forming', 'testing', 'green', 'landing', 'bisecting'] as const).map((kind): Row => ({
    name: `${kind}: the repo dropping merge_batch abandons as owner`,
    from: { forming: forming([1, 2]), testing: testing([1, 2]), green: green([1, 2]), landing: landing([1, 2]), bisecting: bisecting([1, 2, 3, 4], 0, 4, 2) }[kind],
    event: { type: 'opted-out' },
    expected: abandoned(kind === 'bisecting' ? [1, 2, 3, 4] : [1, 2], 'owner'),
  })),
  // terminal states take no event
  { name: 'landed: a queue appearing is invalid', from: landed([1, 2]), event: { type: 'queue-appeared' }, expected: 'invalid-transition' },
  { name: 'abandoned: a queue appearing is invalid', from: abandoned([1, 2], 'single'), event: { type: 'queue-appeared' }, expected: 'invalid-transition' },
]

/** The (state kind, event type) pairs the table lists. Every other pair must return invalid-transition. */
const LISTED = new Set([
  'none/pr-due',
  'forming/pr-due', 'forming/form-closed', 'forming/paused-too-long', 'forming/queue-appeared',
  'forming/pr-changed', 'forming/conflict', 'forming/timeout', 'forming/opted-out',
  'testing/batch-checks', 'testing/timeout', 'testing/conflict', 'testing/queue-appeared', 'testing/pr-changed', 'testing/opted-out',
  'green/land', 'green/base-head', 'green/paused-too-long', 'green/queue-appeared', 'green/pr-changed', 'green/opted-out',
  'landing/pr-merged', 'landing/pr-changed', 'landing/queue-appeared', 'landing/opted-out',
  'bisecting/probe-result', 'bisecting/timeout', 'bisecting/queue-appeared', 'bisecting/opted-out',
])

const STATES: Record<string, BatchState | null> = {
  none: null, forming: forming([1, 2]), testing: testing([1, 2, 3, 4]), green: green([1, 2]), landing: landing([1, 2]),
  bisecting: bisecting([1, 2, 3, 4], 0, 4, 2), landed: landed([1, 2]), abandoned: abandoned([1, 2], 'single'),
}

const EVENTS: Record<string, BatchEvent> = {
  'pr-due': due(9),
  'form-closed': { type: 'form-closed', trigger: 'deadline', candidate },
  'batch-checks': { type: 'batch-checks', candidateSha: 'cand1', result: 'pass' },
  'probe-result': { type: 'probe-result', prefix: 2, result: 'pass' },
  timeout: { type: 'timeout' },
  conflict: { type: 'conflict' },
  land: { type: 'land', paused: false, baseHeadSha: 'base1' },
  'base-head': { type: 'base-head', baseHeadSha: 'base2' },
  'pr-merged': { type: 'pr-merged', number: 1 },
  'pr-changed': { type: 'pr-changed', number: 1 },
  'queue-appeared': { type: 'queue-appeared' },
  'opted-out': { type: 'opted-out' },
  'paused-too-long': { type: 'paused-too-long', pausedSince: at(-7 * 60 * MIN) },
}

describe('batch-state step: the transition table', () => {
  it.each(TABLE.map((row) => [row.name, row] as const))('%s', (_name, row) => {
    const now = row.now ?? NOW
    const result = step(row.from, row.event, now, CONFIG)
    expect(result).toEqual(row.expected === 'invalid-transition' ? invalid : to(row.expected))
  })

  it('every (state, event) pair the table does not list returns invalid-transition', () => {
    const unlisted: string[] = []
    for (const [stateName, state] of Object.entries(STATES)) {
      for (const [eventName, event] of Object.entries(EVENTS)) {
        if (LISTED.has(`${stateName}/${eventName}`)) continue
        unlisted.push(`${stateName}/${eventName}`)
        expect(step(state, event, new Date(NOW.getTime() + 1000 * 60 * MIN), CONFIG), `${stateName}/${eventName}`).toEqual(invalid)
      }
    }
    // 8 states x 13 events = 104 pairs.
    expect(unlisted.length).toBe(8 * 13 - LISTED.size)
  })

  it('the table rows cover every listed pair', () => {
    const covered = new Set(TABLE.map((row) => `${row.from?.kind ?? 'none'}/${row.event.type}`).filter((pair) => LISTED.has(pair)))
    expect([...LISTED].filter((pair) => !covered.has(pair))).toEqual([])
  })

  it('walks a batch of 4 with PR 3 red through bisecting to landed', () => {
    let state: BatchState | null = null
    const run = (event: BatchEvent, now: Date = NOW): void => {
      const result = step(state, event, now, CONFIG)
      if (!result.ok) throw new Error(`invalid ${event.type} from ${state?.kind ?? 'none'}`)
      state = result.state
    }
    run(due(1))
    run(due(2))
    run(due(3))
    run(due(4))
    run({ type: 'form-closed', trigger: 'max', candidate })
    run({ type: 'batch-checks', candidateSha: 'cand1', result: 'fail' })
    run({ type: 'probe-result', prefix: 2, result: 'pass' })
    run({ type: 'probe-result', prefix: 3, result: 'fail' })
    expect(state).toEqual(landing([1, 2], [], pr(3)))
    run({ type: 'pr-merged', number: 1 })
    run({ type: 'pr-merged', number: 2 })
    expect(state).toEqual(landed([1, 2], pr(3)))
  })
})

const record = (id: string, state: BatchState, atMs: number, over: Partial<AutomationRecord> = {}): AutomationRecord =>
  batchRecord('acme/app', 'develop', id, state, at(atMs), over)

describe('batch-state fold', () => {
  const ordered = [
    record('b-41', forming([1]), 0),
    record('b-41', forming([1, 2]), 1 * MIN),
    record('b-41', testing([1, 2]), 2 * MIN),
    record('b-41', green([1, 2]), 3 * MIN),
  ]

  it('folds each batch id apart and skips records of other rules and unreadable values', () => {
    const other: AutomationRecord = { threadId: 'story:acme/app#1', rule: 'nudge', key: 'b-41', value: null, at: at(9 * MIN) }
    const unreadable = record('b-41', green([1]), 8 * MIN, { value: '{"kind":"nope"}' })
    const second = record('b-42', abandoned([5], 'single'), 4 * MIN)
    const folds = foldBatches([...ordered, other, unreadable, second])
    expect(folds.map((f) => [f.id, f.state.kind])).toEqual([['b-41', 'green'], ['b-42', 'abandoned']])
  })

  it('writes a record whose subject is batch:<repo>:<base>:<id> and whose value is the state JSON', () => {
    const r = record('b-41', testing([1, 2]), 0)
    expect(r.rule).toBe('batch')
    expect(r.threadId).toBe(batchSubject('acme/app', 'develop', 'b-41'))
    expect(r.threadId).toBe('batch:acme/app:develop:b-41')
    expect(r.key).toBe('b-41')
    expect(parseBatchState(r.value)).toEqual(testing([1, 2]))
  })

  it('parseBatchState returns null for null, bad JSON and a shape the state type does not allow', () => {
    expect(parseBatchState(null)).toBeNull()
    expect(parseBatchState('{')).toBeNull()
    expect(parseBatchState(JSON.stringify({ kind: 'abandoned', prs: [], reason: 'bored' }))).toBeNull()
    expect(parseBatchState(JSON.stringify({ kind: 'bisecting', prs: prs(1, 2), baseSha: 'b' }))).toBeNull()
  })

  it('round-trips every state kind through its record', () => {
    for (const state of [forming([1, 2]), testing([1, 2]), green([1, 2]), landing([1, 2], [1], pr(3)), bisecting([1, 2, 3, 4], 0, 4, 2), landed([1], pr(2)), abandoned([1], 'owner'), { ...abandoned([1, 2], 'conflict'), culprit: pr(2) } as BatchState, { ...abandoned([1, 2], 'ci-timeout'), red: true } as BatchState, { ...landing([1, 2]), candidateSha: 'cand1' } as BatchState]) {
      expect(parseBatchState(record('b-1', state, 0).value)).toEqual(state)
    }
  })
})

describe('the batch rule', () => {
  it('is in the rule list', () => {
    expect(RULE_NAMES).toContain('batch')
  })

  it('is accepted by AutomationRecordSchema as a record', () => {
    const parsed = AutomationRecordSchema.safeParse(record('b-41', forming([1, 2]), 0))
    expect(parsed.success).toBe(true)
  })
})
