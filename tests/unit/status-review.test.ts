// docketship#303: the daily status review reads the hub's held state and lists stalls no single row shows. Pure: the test builds the state and calls `reviewStalls`.
import { describe, expect, it } from 'vitest'
import { reviewStalls, STATUS_REVIEW_DEPENDENTS_MIN, type StatusReviewRow } from '../../src/core/status-review.ts'
import type { IssueFacts, PrSnapshot } from '../../src/core/model.ts'
import { issue, pr, iso, MIN } from '../helpers/runtime-fixtures.ts'

const REPO = 'acme/app'
const NOW = new Date(iso(0))
const DAY = 24 * 60 * MIN

const story = (number: number, over: Partial<IssueFacts> = {}): IssueFacts =>
  issue({ key: `story:${REPO}#${number}`, number, title: `Story ${number}`, url: `https://github.com/${REPO}/issues/${number}`, ...over })

const storyRow = (number: number, section: StatusReviewRow['presentation']['section']): StatusReviewRow => ({
  key: `story:${REPO}#${number}`,
  kind: 'story',
  state: { kind: 'idle', t3: 'ok', facts: { kind: 'ready' } },
  presentation: { section },
})

const prRow = (number: number, why: Array<'checks' | 'conflict'>): StatusReviewRow => ({
  key: `pr:${REPO}#${number}`,
  kind: 'pr',
  state: { kind: 'idle', t3: 'ok', facts: { kind: 'red', why } },
  presentation: { section: 'needs-you' },
})

const prOf = (number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ key: `pr:${REPO}#${number}`, number, url: `https://github.com/${REPO}/pull/${number}`, ...over })

/** The fixture of the Done-when: an owner-waiting story with 3 dependents, a stale MoSCoW review, a checks-failing row that GitHub reads clean, and a ready story idle for two days. */
function fixture() {
  const blocker = story(10, { labels: ['needs-decision'], parked: ['Which store?'] })
  const dependents = [11, 12, 13].map((n) => story(n, { blockedBy: [{ ref: `${REPO}#10`, state: 'open' }] }))
  const idle = story(20, { updatedAt: iso(-2 * DAY) })
  const staleReview = prOf(30, { headSha: 'b'.repeat(40), reviewedSha: 'a'.repeat(40), checks: 'failure', failingChecks: [{ name: 'moscow-review', signature: 'FAILURE' }] })
  const disagree = prOf(31, { checks: 'success', failingChecks: [], checkContexts: [{ name: 'test', conclusion: 'SUCCESS', state: null }] })
  return {
    now: NOW,
    issues: [blocker, ...dependents, idle],
    prs: [staleReview, disagree],
    rows: [storyRow(10, 'needs-you'), ...[11, 12, 13].map((n) => storyRow(n, 'waiting')), storyRow(20, 'ready'), prRow(30, ['checks']), prRow(31, ['checks'])],
  }
}

describe('reviewStalls', () => {
  it('lists each of the four stall kinds by subject key, with the count of stories a blocker holds', () => {
    const stalls = reviewStalls(fixture())
    expect(stalls.map((s) => [s.kind, s.subject])).toEqual([
      ['owner-blocker', `story:${REPO}#10`],
      ['stale-review', `pr:${REPO}#30`],
      ['checks-disagree', `pr:${REPO}#31`],
      ['ready-no-thread', `story:${REPO}#20`],
    ])
    const blocker = stalls[0]
    expect(blocker?.held).toBe(3)
    expect(blocker?.detail).toContain('3 stories')
    expect(blocker?.detail).toContain(`${REPO}#11`)
  })

  it('names the step that clears each stall', () => {
    const [blocker, review, checks, ready] = reviewStalls(fixture())
    expect(blocker?.clears).toBe(`answer the parked question on https://github.com/${REPO}/issues/10`)
    expect(review?.clears).toContain('Review')
    expect(checks?.clears).toContain('rerun-checks')
    expect(ready?.clears).toContain('Start')
  })

  it('reports nothing for a blocker that holds fewer than the minimum, a review of the current head, a red row with a failing check, or a ready story under 24 hours', () => {
    const f = fixture()
    expect(STATUS_REVIEW_DEPENDENTS_MIN).toBe(2)
    const calm = {
      now: NOW,
      issues: [f.issues[0]!, f.issues[1]!, story(20, { updatedAt: iso(-23 * 60 * MIN) })],
      prs: [
        prOf(30, { headSha: 'a'.repeat(40), reviewedSha: 'a'.repeat(40), failingChecks: [{ name: 'moscow-review', signature: 'FAILURE' }] }),
        prOf(31, { checks: 'failure', failingChecks: [{ name: 'test', signature: 'FAILURE' }] }),
      ],
      rows: f.rows,
    }
    expect(reviewStalls(calm)).toEqual([])
  })

  it('ignores a blocker that is not waiting on the owner', () => {
    const f = fixture()
    const stalls = reviewStalls({ ...f, issues: [story(10), ...f.issues.slice(1)], rows: [storyRow(10, 'waiting'), ...f.rows.slice(1)] })
    expect(stalls.map((s) => s.kind)).not.toContain('owner-blocker')
  })

  it('does not count a closed dependent', () => {
    const f = fixture()
    const closed = [11, 12, 13].map((n) => story(n, { state: 'closed', blockedBy: [{ ref: `${REPO}#10`, state: 'open' }] }))
    const stalls = reviewStalls({ ...f, issues: [f.issues[0]!, ...closed] })
    expect(stalls.map((s) => s.kind)).not.toContain('owner-blocker')
  })

  it('groups a ready story by why it has not started: no label asks the owner, a named wait lists nothing, and no reason at all is a defect', () => {
    const idle = (n: number) => story(n, { updatedAt: iso(-2 * DAY) })
    const stalls = reviewStalls({
      now: NOW, prs: [], issues: [1, 2, 3, 4].map(idle), rows: [1, 2, 3, 4].map((n) => storyRow(n, 'ready')),
      readyNotes: new Map([[`${REPO}#1`, 'not approved'], [`${REPO}#2`, 'slots full'], [`${REPO}#3`, null]]),
    })
    expect(stalls.map((s) => [s.kind, s.subject])).toEqual([['needs-approval', `story:${REPO}#1`], ['ready-no-thread', `story:${REPO}#3`]])
  })

  it('lists a failed start with its failure code, and leaves a disabled provider to the owner', () => {
    const failed = (n: number, why: 'internal' | 'config-blocked'): StatusReviewRow => ({ ...storyRow(n, 'needs-you'), state: { kind: 'busy', facts: { kind: 'ready' }, work: { kind: 'failed', launch: { threadId: `t${n}`, kind: 'start' }, why, at: iso(-DAY) } } })
    const stalls = reviewStalls({ now: NOW, prs: [], issues: [story(1), story(2)], rows: [failed(1, 'internal'), failed(2, 'config-blocked')] })
    expect(stalls).toEqual([expect.objectContaining({ kind: 'start-failed', subject: `story:${REPO}#1`, repair: 'retry', failure: 'internal' })])
  })
})
