// docketship#2045: prState (the table) equals prFacts (src/core/facts.ts) on every input the repo's tests give prFacts, plus a sweep. The whole result is compared:
// state, red.why, staleStatus, stackedOn, holds, mergesAt.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { describe, expect, it } from 'vitest'
import { PR_ROWS, evaluatePr, prStateName } from '../../../packages/core/src/index.ts'
import { prFacts } from '../../../src/core/facts.js'
import { DEFAULT_REPO_POLICY, type IssueFacts, type PrSnapshot, type RepoPolicy } from '../../../src/core/model.js'
import { issue as storyIssue } from '../story-table/helpers.ts'
import { now as sweepNow, pr } from './helpers.ts'
import { SWEEP_TIMEOUT_MS } from '../../helpers/sweep-timeout.ts'

interface Captured {
  pr: PrSnapshot;
  closedIssues: Array<{ state: 'open' | 'closed'; labels: string[] }>;
  policy: Pick<RepoPolicy, 'autoMerge' | 'risk' | 'mergeHold' | 'autoMergeWindowMs'>;
  mergeRefusal: string | null;
  stackedOn: number | null;
  now: string;
}

const captured: Captured[] = readFileSync(new URL('../../fixtures/pr-table/captured-pr-inputs.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Captured)

/** Row ids reached by any comparison in this file, so the last test can require every row. */
const reachedRows = new Set<string>()

const compare = (snapshot: PrSnapshot, closedIssues: IssueFacts[], policy: RepoPolicy, at: Date, mergeRefusal: string | null, stackedOn: number | null): string => {
  const code = prFacts(snapshot, closedIssues, policy, at, mergeRefusal, stackedOn)
  const { row, facts } = evaluatePr({ pr: snapshot, closedIssues, policy, mergeRefusal, stackedOn }, at)
  // isDeepStrictEqual is stricter than toEqual, so expect runs only where the cheap check finds a difference, and its verdict and diff stand (#2174).
  if (!isDeepStrictEqual(facts, code)) expect(facts).toEqual(code)
  if (prStateName(facts) !== row.to) expect(prStateName(facts)).toBe(row.to)
  reachedRows.add(row.id)
  return prStateName(code)
}

describe('prState equals prFacts', () => {
  it('on every distinct input the existing tests give prFacts (captured 2026-11-05 from tests/unit and tests/integration)', () => {
    expect(captured.length).toBeGreaterThanOrEqual(100)
    const seen = new Set<string>()
    for (const c of captured) {
      const closed = c.closedIssues.map((i, n) => storyIssue({ key: `story:o/r#${n + 1}`, number: n + 1, state: i.state, labels: i.labels }))
      seen.add(compare(c.pr, closed, { ...DEFAULT_REPO_POLICY, ...c.policy }, new Date(c.now), c.mergeRefusal, c.stackedOn))
    }
    expect(seen.size).toBeGreaterThanOrEqual(4)
  })

  // The captured set never reaches `checking` or `bad-created-at`, so these named cases do.
  it('on named cases for checking and bad-created-at', () => {
    const low: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low' }
    expect(compare(pr({ checks: 'pending' }), [], low, sweepNow, null, null)).toBe('Checking')
    expect(compare(pr({ mergeable: 'UNKNOWN' }), [], low, sweepNow, null, null)).toBe('Checking')
    expect(compare(pr({ createdAt: 'soon' }), [], { ...low, autoMerge: true }, sweepNow, null, null)).toBe('Mergeable')
    expect(reachedRows.has('checking')).toBe(true)
    expect(reachedRows.has('bad-created-at')).toBe(true)
  })

  // docketship#3983: a `heal:queue-ejected` record at the head sha reads red with its own reason, behind draft.
  it('on named cases for queue-ejected', () => {
    const low: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }
    const both = (snapshot: PrSnapshot) => {
      const code = prFacts(snapshot, [], low, sweepNow, null, null, null, true)
      const { facts } = evaluatePr({ pr: snapshot, closedIssues: [], policy: low, queueEjected: true }, sweepNow)
      expect(facts).toEqual(code)
      return code
    }
    expect(both(pr({}))).toEqual({ kind: 'red', why: ['queue-ejected'] })
    expect(both(pr({ mergeable: 'CONFLICTING' }))).toMatchObject({ kind: 'red', why: ['conflict', 'queue-ejected'] })
    expect(both(pr({ isDraft: true }))).toEqual({ kind: 'draft' })
  })

  // docketship#4085: a `heal:batch-failed` record at the head sha reads red with its own reason, behind draft.
  it('on named cases for batch-failed', () => {
    const low: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true }
    const both = (snapshot: PrSnapshot) => {
      const code = prFacts(snapshot, [], low, sweepNow, null, null, null, false, null, null, true)
      const { facts } = evaluatePr({ pr: snapshot, closedIssues: [], policy: low, batchFailed: true }, sweepNow)
      expect(facts).toEqual(code)
      return code
    }
    expect(both(pr({}))).toEqual({ kind: 'red', why: ['batch-failed'] })
    expect(both(pr({ mergeable: 'CONFLICTING' }))).toMatchObject({ kind: 'red', why: ['conflict', 'batch-failed'] })
    expect(both(pr({ isDraft: true }))).toEqual({ kind: 'draft' })
  })

  it('on every combination of the decision inputs, and every state is reached', () => {
    const since = (ms: number): string => new Date(sweepNow.getTime() - ms).toISOString()
    const closed = (n: number, labels: string[] = []): IssueFacts => storyIssue({ key: `story:o/r#${n}`, number: n, state: 'closed', labels })
    const open = (n: number): IssueFacts => storyIssue({ key: `story:o/r#${n}`, number: n, state: 'open' })
    const dims: Array<Array<{ pr?: Partial<PrSnapshot>; closed?: IssueFacts[]; refusal?: string; stackedOn?: number }>> = [
      [{}, { pr: { closes: ['story:o/r#1'] }, closed: [closed(1)] }, { pr: { closes: ['story:o/r#1'] }, closed: [open(1)] }, { pr: { closes: ['story:o/r#1'] }, closed: [] },
        { pr: { closes: ['story:o/r#1', 'story:o/r#2'] }, closed: [closed(1), open(2)] }, { pr: { closes: ['story:o/r#1'] }, closed: [closed(1, ['sensitive'])] }],
      [{}, { pr: { isDraft: true } }],
      [{}, { pr: { checks: 'failure' } }, { pr: { checks: 'pending' } }, { pr: { checks: 'none' } }, { pr: { checks: 'pending', pendingStatus: { name: 'ci', since: since(2 * 3_600_000) } } },
        { pr: { checks: 'pending', pendingStatus: { name: 'ci', since: since(60 * 60_000) } } }, { pr: { checks: 'pending', pendingStatus: { name: 'ci', since: 'never' } } },
        { pr: { checks: 'success', pendingStatus: { name: 'ci', since: since(2 * 3_600_000) } } }],
      [{}, { pr: { mergeable: 'CONFLICTING' } }, { pr: { mergeable: 'UNKNOWN' } }],
      [{}, { pr: { reviewDecision: 'CHANGES_REQUESTED' } }, { pr: { reviewDecision: 'APPROVED' } }],
      [{}, { pr: { reviewedSha: 'abc123' } }, { pr: { reviewedSha: 'old' } }],
      [{}, { pr: { labels: ['needs-review'] } }, { pr: { files: ['db/a.sql'] } }, { pr: { filesTruncated: true } }, { pr: { title: 'WIP: x' } }, { pr: { body: 'WIP https://x.test/WIP' } },
        { pr: { baseRef: 'main', headRef: 'develop' } }, { pr: { baseRef: 'main', headRef: 'pipecraft-promote/develop-to-main-1.0.0' } }, { pr: { baseRef: 'main', headRef: 'feature/x' } }],
      [{}, { refusal: 'merge refused: x' }],
      [{}, { pr: { createdAt: 'soon' } }, { pr: { createdAt: '2026-11-05T01:00:00.000Z' } }],
      [{}, { stackedOn: 4 }],
    ]
    const policies: RepoPolicy[] = [
      DEFAULT_REPO_POLICY,
      { ...DEFAULT_REPO_POLICY, risk: 'low' },
      { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true },
      { ...DEFAULT_REPO_POLICY, risk: 'low', autoMerge: true, autoMergeWindowMs: 60_000, mergeHold: { hold: ['wip', '('], holdPaths: ['**/*.sql', 'docs/*'], labels: ['sensitive'] } },
      { ...DEFAULT_REPO_POLICY, risk: 'low', mergeHold: { hold: [], holdPaths: ['**/*.sql'], labels: [] } },
    ]
    const reached = new Set<string>()
    let count = 0
    const choose = (i: number, acc: typeof dims[number]): void => {
      const dim = dims[i]
      if (dim === undefined) {
        const snapshot = pr(Object.assign({}, ...acc.map((a) => a.pr ?? {})))
        const closedIssues = acc.flatMap((a) => a.closed ?? [])
        const refusal = acc.find((a) => a.refusal !== undefined)?.refusal ?? null
        const stackedOn = acc.find((a) => a.stackedOn !== undefined)?.stackedOn ?? null
        for (const policy of policies) {
          reached.add(compare(snapshot, closedIssues, policy, sweepNow, refusal, stackedOn))
          count++
        }
        return
      }
      for (const option of dim) choose(i + 1, [...acc, option])
    }
    const assertionsBefore = expect.getState().assertionCalls
    choose(0, [])
    // #2174: a vitest expect costs about 1.4 µs, and the sweep compares about 1.4 million inputs, so expect runs only on a difference.
    expect(expect.getState().assertionCalls - assertionsBefore).toBeLessThan(10)
    expect(count).toBeGreaterThan(100_000)
    expect([...reached].sort()).toEqual([...new Set(PR_ROWS.map((r) => r.to))].sort())
  }, SWEEP_TIMEOUT_MS)

  it('reaches every one of the rows across the captured inputs, the named cases and the sweep', () => {
    expect([...reachedRows].sort()).toEqual(PR_ROWS.map((r) => r.id).sort())
  })
})

// docketship#426: both implementations read a draft's author and idle days, and flag a stale foreign draft.
describe('prState equals prFacts on a draft PR (#426)', () => {
  const low: RepoPolicy = { ...DEFAULT_REPO_POLICY, risk: 'low' }
  const both = (snapshot: PrSnapshot) => {
    const code = prFacts(snapshot, [], low, sweepNow)
    const { facts } = evaluatePr({ pr: snapshot, closedIssues: [], policy: low }, sweepNow)
    expect(facts).toEqual(code)
    return code
  }
  const daysBack = (n: number): string => new Date(sweepNow.getTime() - n * 86_400_000).toISOString()

  it('names the author and days, and flags only a foreign author idle over 7 days', () => {
    expect(both(pr({ isDraft: true, author: 'reviewer-a', lastPushAt: daysBack(30) }))).toEqual({ kind: 'draft', by: 'reviewer-a', days: 30, stale: true })
    expect(both(pr({ isDraft: true, author: 'reviewer-a', lastPushAt: daysBack(2) }))).toEqual({ kind: 'draft', by: 'reviewer-a', days: 2 })
    expect(both(pr({ isDraft: true, author: 'bot[app]', authorIsBot: true, lastPushAt: daysBack(30) }))).toEqual({ kind: 'draft', by: 'bot[app]', days: 30 })
  })
})
