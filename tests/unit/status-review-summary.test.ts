// The nightly review page's words: what the hub did, with a link to each subject, and nothing to press.
import { describe, expect, it } from 'vitest'
import { reviewSummary } from '../../src/core/status-review-summary.ts'

const repair = (kind: string, n: number, result = 'repaired') => ({ repair: kind, subject: `story:acme/app#${n}`, result })
const text = (report: Parameters<typeof reviewSummary>[0]): string[] => reviewSummary(report).map((l) => l.text)

describe('reviewSummary', () => {
  it('says what was closed, retried and filed, and links each one', () => {
    const lines = reviewSummary({ stalls: [], repairs: [repair('settleFinished', 1), repair('settleReplaced', 2), repair('retryStart', 3), repair('retryStart', 4, 'failed')], stories: ['https://github.com/docketship/docketship/issues/9'] })
    expect(lines.map((l) => l.text)).toEqual(['Closed 2 finished threads', 'Retried 1 start that had failed', 'Filed 1 story to fix a repeating problem', '1 start failed again; the next review retries it'])
    expect(lines[0]?.links).toEqual([{ label: 'app #1', url: 'https://github.com/acme/app/issues/1' }, { label: 'app #2', url: 'https://github.com/acme/app/issues/2' }])
    expect(lines[2]?.links).toEqual([{ label: 'docketship #9', url: 'https://github.com/docketship/docketship/issues/9' }])
  })

  it('names the question it raised, and counts a story listed twice once', () => {
    const approval = [1, 2, 3].map((n) => ({ kind: 'needs-approval', subject: `story:acme/app#${n}` }))
    const waiting = [{ kind: 'owner-blocker', subject: 'story:acme/app#8' }, { kind: 'owner-step-waiting', subject: 'story:acme/app#8' }]
    expect(text({ stalls: [...approval, { kind: 'needs-approval', subject: 'story:acme/tool#1' }, ...waiting] })).toEqual([
      'Asked one question in Needs you: 3 ready stories in app are not approved',
      '1 other ready story is not approved',
      '1 story waiting on you was already in Needs you',
    ])
  })

  it('says so on a quiet night', () => {
    expect(text({ stalls: [], repairs: [], stories: [] })).toEqual(['Nothing needed fixing'])
  })
})
