// docketship#318: the pure builder of the nightly review's morning card. The integration test (tests/integration/hub/status-review-card.test.ts) drives the card through `GET /api/rows`; this file covers
// the age text and the kinds the card counts as owner steps.
import { describe, expect, it } from 'vitest'
import { statusReviewCardRows, type CardReport } from '../../packages/hub/src/rows/status-review-card.ts'

const DUE = '2026-12-22T09:00:00.000Z'
const ago = (ms: number): string => new Date(Date.parse(DUE) - ms).toISOString()
const HOUR = 60 * 60_000
const stall = (kind: string, n: number, since?: string) => ({ kind, subject: `story:acme/app#${n}`, ...(since === undefined ? {} : { since }), detail: `acme/app#${n} waits`, clears: 'the owner step' })
const why = (report: CardReport): string => statusReviewCardRows([report], [])[0]?.presentation.decision?.why ?? ''

describe('statusReviewCardRows', () => {
  it('reads an age under a day in hours and an owner step with no recorded start as "age not recorded", listed last', () => {
    const text = why({ dueAt: DUE, kind: 'report', stalls: [stall('owner-step-waiting', 1), stall('owner-blocker', 2, ago(5 * HOUR)), stall('after-merge-step', 3, ago(30 * HOUR))] })
    const lines = text.split('\n').filter((l) => l.startsWith('- '))
    expect(lines.map((l) => l.split(':')[0])).toEqual(['- 1 day', '- 5 hours', '- age not recorded'])
  })

  it('counts owner-blocker, owner-step-waiting and after-merge-step as owner steps and no other kind', () => {
    const rows = statusReviewCardRows([{ dueAt: DUE, kind: 'report', stalls: [stall('stale-review', 1, ago(HOUR)), stall('checks-disagree', 2, ago(HOUR)), stall('thread-superseded', 3, ago(HOUR))] }], [])
    expect(rows).toEqual([])
    expect(why({ dueAt: DUE, kind: 'report', stalls: [stall('owner-blocker', 4, ago(HOUR))] })).toContain('1 owner step, oldest first')
  })

  it('picks the newest report by due instant, whatever order the reports arrive in', () => {
    const older: CardReport = { dueAt: '2026-12-21T09:00:00.000Z', kind: 'report', stalls: [stall('owner-blocker', 1, ago(HOUR))] }
    const newer: CardReport = { dueAt: DUE, kind: 'report', stalls: [stall('owner-blocker', 2, ago(HOUR))] }
    expect(statusReviewCardRows([newer, older], [])[0]?.presentation.decision?.why).toContain('acme/app#2')
    expect(statusReviewCardRows([older, newer], [])[0]?.presentation.decision?.why).toContain('acme/app#2')
  })
})
