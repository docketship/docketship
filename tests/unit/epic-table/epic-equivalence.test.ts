// docketship#2044: epicState (the table) equals epicDisposition (src/core/facts.ts) on every input the repo's tests give epicFacts, plus generated combinations.
// epicDisposition is private, so the comparison goes through epicFacts(...).disposition, which returns it unchanged.
// Ruling 6 changes one thing: the progress clock behind `stale`. epicFacts reads the newest child `closedAt` only; epicState also reads merged PRs and the marker `confirmedAt`.
// The clock only moves forward: a newer PR, a newer marker, or createdAt when the newest child close predates it.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { EPIC_ROWS, epicProgressAt, epicState, epicStateName, evaluateEpic, type EpicFactsInput } from '../../../packages/core/src/index.ts'
import { epicFacts } from '../../../src/core/facts.js'
import { DEFAULT_REPO_POLICY, type DataFinding, type IssueFacts, type IssueRef, type Marker, type RepoPolicy, type ReviewItem } from '../../../src/core/model.js'
import { epicIssue, now } from './helpers.ts'

interface Captured {
  issue: {
    createdAt: string; state: 'open' | 'closed'; stateReason: string | null; labels: string[]; marker: Marker | null; blockedBy: IssueRef[]; markerRefs: IssueRef[]
    reviewItems: ReviewItem[]; dataFindings: DataFinding[]; children: IssueRef[]; epicChildren: { problems: string[] } | null
  };
  epicStaleAfterMs: number;
  /** The `now` the test gave epicFacts. */
  now: string;
  /** The newest child `closedAt` the caller passed. */
  last: string | null;
}

const lines = readFileSync(new URL('../../fixtures/epic-table/captured-epic-inputs.jsonl', import.meta.url), 'utf8').trim().split('\n')
const captured: Captured[] = lines.map((l) => JSON.parse(l) as Captured)
/** A captured input holds no issue number (the tests that gave it all use `o/r#1`), so its stable id is the first 8 hex digits of the SHA-1 of its line in the fixture. */
const captureId = (line: string): string => `epic-${createHash('sha1').update(line).digest('hex').slice(0, 8)}`

interface Case { issue: IssueFacts; policy: RepoPolicy; at: Date; last: string | null; prMergedAt: string[] }

const fromCaptured = (c: Captured): Case => {
  const { epicChildren, ...rest } = c.issue
  return {
    issue: epicIssue({ ...rest, ...(epicChildren === null ? {} : { epicChildren }) }),
    policy: { ...DEFAULT_REPO_POLICY, epicStaleAfterMs: c.epicStaleAfterMs }, at: new Date(c.now), last: c.last, prMergedAt: [],
  }
}

const toInput = (c: Case): EpicFactsInput => ({ issue: c.issue, policy: c.policy, progress: { childClosedAt: c.last === null ? [] : [c.last], prMergedAt: c.prMergedAt } })

/** What the new progress clock reads that the old one (newest child close, else createdAt) did not. */
type Cause = 'merged PR newer' | 'confirmation newer' | 'child closed before createdAt'
interface Change { staleBefore: boolean; staleAfter: boolean; cause: Cause }

/** Compares one case with epicFacts. The disposition must always be equal; the stale annotation may differ only where ruling 6 reads a newer timestamp. */
function compare(c: Case): { state: string; change: Change | null } {
  const code = epicFacts(c.issue, c.policy, c.at, c.last)
  const { row, disposition, stale } = evaluateEpic(toInput(c), c.at)
  expect(disposition).toEqual(code.disposition)
  expect(epicStateName(disposition)).toBe(row.to)
  if (JSON.stringify(stale) === JSON.stringify(code.annotations.stale)) return { state: row.to, change: null }
  const clockBefore = c.last ?? c.issue.createdAt
  const clockAfter = epicProgressAt(toInput(c))
  expect(Date.parse(clockAfter), 'a stale difference needs a newer clock').toBeGreaterThan(Date.parse(clockBefore))
  // The cause is the source of the new clock: a merged PR, the marker confirmation, or createdAt (a child closed before the epic was created).
  const after = Date.parse(clockAfter)
  const cause: Cause = c.prMergedAt.some((t) => Date.parse(t) === after) ? 'merged PR newer' : c.issue.marker?.confirmedAt != null && Date.parse(c.issue.marker.confirmedAt) === after ? 'confirmation newer' : 'child closed before createdAt'
  if (cause === 'child closed before createdAt') expect(Date.parse(c.issue.createdAt), 'the clock came from createdAt').toBe(after)
  return { state: row.to, change: { staleBefore: code.annotations.stale !== null, staleAfter: stale !== null, cause } }
}

/** Every captured input where ruling 6 changes `stale`, by stable id (see captureId). Update it when the fixture grows and a new input appears here. */
const RULING_6_CAPTURED: Array<{ id: string; cause: Cause }> = [{ id: 'epic-22dff20f', cause: 'confirmation newer' }]

describe('epicState equals epicDisposition', () => {
  it('on every distinct input the existing tests give epicFacts (captured 2026-11-05 from tests/unit and tests/integration)', () => {
    expect(captured.length).toBeGreaterThanOrEqual(300)
    const seen = new Set<string>()
    const changes: Array<{ id: string; cause: Cause }> = []
    for (const [i, c] of captured.entries()) {
      const { state, change } = compare(fromCaptured(c))
      seen.add(state)
      if (change !== null) changes.push({ id: captureId(lines[i] as string), cause: change.cause })
    }
    expect(seen.size).toBeGreaterThanOrEqual(8)
    // Ruling 6 changes a captured input only where the clock moves forward, and then only `stale`; the named list is the PR body's list.
    expect(changes).toEqual(RULING_6_CAPTURED)
  })

  it('on a stride through every combination of the decision inputs, and every base state is reached', () => {
    const open: IssueRef = { ref: 'o/r#2', state: 'open' }
    const closedRef: IssueRef = { ref: 'o/r#2', state: 'closed' }
    const m = (over: Partial<Marker>): Marker => ({ status: 'ready', rawStatus: 'ready', reason: null, until: null, confirmedAt: null, ...over })
    const waiting = (refs: string[], over: Partial<Marker> = {}): Marker => m({ status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #children (thread t1)', refs, ...over })
    const dims: Array<Array<Partial<IssueFacts>>> = [
      [
        {}, { state: 'closed' }, { state: 'closed', stateReason: 'NOT_PLANNED' }, { state: 'closed', reviewItems: [{ text: 'x', referencePath: null }] },
        { reviewItems: [{ text: 'x', referencePath: null }], marker: m({ status: 'done', rawStatus: 'done' }) },
        { reviewItems: [{ text: 'x', referencePath: null }], marker: m({ status: 'dropped', rawStatus: 'dropped' }) }, { marker: m({ status: 'done', rawStatus: 'done' }) },
      ],
      [{}, { marker: m({ status: 'deferred', rawStatus: 'deferred', until: '2026-11-10' }) }, { marker: m({ status: 'deferred', rawStatus: 'deferred', until: '2026-11-01' }) },
        { marker: m({ status: 'deferred', rawStatus: 'deferred', until: 'soon' }) }, { marker: m({ status: 'deferred', rawStatus: 'deferred' }) }],
      [{}, { labels: ['on-hold'] }, { dataFindings: [{ code: 'cycle', text: 'c' }] }],
      [
        {}, { marker: m({ status: 'blocked', rawStatus: 'blocked', reason: 'w' }) }, { marker: m({ status: 'blocked', rawStatus: 'blocked', reason: 'w', refs: ['o/r#2'] }), markerRefs: [open] },
        { marker: m({ status: 'blocked', rawStatus: 'blocked', reason: 'w', refs: ['o/r#2'] }), markerRefs: [closedRef] },
        { marker: m({ status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #2 (thread t1)', refs: ['o/r#2'] }), markerRefs: [open] },
        { marker: m({ status: 'blocked', rawStatus: 'blocked', reason: 'WAITING ON #2 (thread t1)', refs: ['o/r#2'] }), markerRefs: [closedRef] },
        { marker: waiting(['o/r#2']), children: [open], epicChildren: { problems: [] } }, { marker: waiting(['o/r#2']), children: [closedRef], epicChildren: { problems: [] } },
        { marker: waiting(['o/r#2']), children: [open, { ref: 'o/r#3', state: 'open' }], epicChildren: { problems: [] } }, { marker: waiting(['o/r#2']), children: [open] },
        { marker: waiting(['o/r#2']), children: [open], epicChildren: { problems: ['no ## Stories'] } }, { marker: waiting(['O/R#2']), children: [open], epicChildren: { problems: [] } },
      ],
      [{}, { blockedBy: [open] }, { blockedBy: [closedRef] }],
      [{}, { marker: m({ status: 'needs-input', rawStatus: 'needs-input', reason: 'ask' }) }, { marker: m({ status: 'needs-input', rawStatus: 'needs-input' }) }],
      [{}, { labels: ['proposed'] }],
      [{}, { children: [open] }, { children: [closedRef] }, { children: [closedRef, { ref: 'o/r#3', state: 'open' }] }],
      [{}, { createdAt: '2026-09-01T00:00:00.000Z' }],
    ]
    // A marker is one field, so a dimension's marker replaces the earlier one; the progress dimensions below never touch the marker status.
    const clocks: Array<{ last: string | null; confirmedAt: string | null }> = [
      { last: null, confirmedAt: null }, { last: '2026-10-01T00:00:00.000Z', confirmedAt: null }, { last: '2026-11-04T00:00:00.000Z', confirmedAt: null },
      { last: '2026-10-01T00:00:00.000Z', confirmedAt: '2026-11-03T00:00:00.000Z' }, { last: null, confirmedAt: '2026-10-20T00:00:00.000Z' },
    ]
    const policies: RepoPolicy[] = [DEFAULT_REPO_POLICY, { ...DEFAULT_REPO_POLICY, epicStaleAfterMs: 2 * 24 * 60 * 60_000 }]
    const merge = (parts: Array<Partial<IssueFacts>>): Partial<IssueFacts> => {
      const out: Partial<IssueFacts> = {}
      for (const part of parts) {
        const labels = [...(out.labels ?? []), ...(part.labels ?? [])]
        Object.assign(out, part, { labels })
      }
      return out
    }
    const choose = (i: number, acc: Array<Partial<IssueFacts>>, hit: (parts: Array<Partial<IssueFacts>>) => void): void => {
      const dim = dims[i]
      if (dim === undefined) return hit(acc)
      for (const option of dim) choose(i + 1, [...acc, option], hit)
    }
    const reached = new Set<string>()
    const prCases: string[][] = [[], ['2026-11-04T12:00:00.000Z'], ['2026-09-15T00:00:00.000Z']]
    // The full product is large; every STRIDE-th input (a prime, so it cycles through every dimension) is compared.
    const STRIDE = 101
    let seen = 0
    let count = 0
    let changed = 0
    const byCause = new Map<Cause, number>()
    choose(0, [], (parts) => {
      for (const policy of policies) {
        for (const clock of clocks) {
          for (const prMergedAt of prCases) {
            if (seen++ % STRIDE !== 0) continue
            const base = merge(parts)
            const marker = base.marker === undefined || base.marker === null ? null : { ...base.marker, confirmedAt: clock.confirmedAt ?? base.marker.confirmedAt }
            const withClock = clock.confirmedAt !== null && marker === null ? { ...base, marker: m({ status: 'active', rawStatus: 'active', confirmedAt: clock.confirmedAt }) } : { ...base, marker }
            const { state, change } = compare({ issue: epicIssue(withClock), policy, at: now, last: clock.last, prMergedAt })
            reached.add(state)
            if (change !== null) {
              changed++
              byCause.set(change.cause, (byCause.get(change.cause) ?? 0) + 1)
            }
            count++
          }
        }
      }
    })
    expect(count).toBeGreaterThan(5000)
    // Every cause is exercised, and the groups account for every changed input.
    expect([...byCause.keys()].sort()).toEqual(['child closed before createdAt', 'confirmation newer', 'merged PR newer'])
    expect([...byCause.values()].reduce((a, b) => a + b, 0)).toBe(changed)
    const produced = new Set(EPIC_ROWS.filter((r) => r.phase === 'base').map((r) => r.to))
    expect([...reached].sort()).toEqual([...produced].sort())
  })

  it('epicState returns the same disposition as evaluateEpic', () => {
    const c = fromCaptured(captured[0] as Captured)
    expect(epicState(toInput(c), c.at).disposition).toEqual(evaluateEpic(toInput(c), c.at).disposition)
  })

  // docketship#3494: the table's marker hold carries the status comment's stamp, as the facts function does.
  it('on a marker hold stamped with the status comment that wrote it', () => {
    const at = '2026-11-13T03:00:00Z'
    const issue = epicIssue({ marker: { status: 'blocked', rawStatus: 'blocked', reason: 'w', until: null, confirmedAt: null }, markerBy: { login: 'alex', at } })
    const c: Case = { issue, policy: DEFAULT_REPO_POLICY, at: now, last: null, prMergedAt: [] }
    compare(c)
    expect(evaluateEpic(toInput(c), c.at).disposition).toEqual({ kind: 'held', why: { code: 'marker', text: 'w', by: 'alex', at } })
  })
})
