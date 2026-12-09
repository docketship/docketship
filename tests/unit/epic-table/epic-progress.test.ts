// docketship#2044, ruling 6 (docs/architecture/state-machines.md section 8, row 6; reqts/inbox-9-epic-states.md:24): an epic's progress clock is the newest of
// a child's closedAt, a merged PR's mergedAt and a marker's confirmedAt, else the epic's createdAt. The stale annotation reads that clock.
import { describe, expect, it } from 'vitest'
import { epicProgressAt, epicState } from '../../../packages/core/src/index.ts'
import { epicIssue, marker, now, policy } from './helpers.ts'

const DAY = 24 * 60 * 60_000
const iso = (daysAgo: number): string => new Date(now.getTime() - daysAgo * DAY).toISOString()
const p = policy({ epicStaleAfterMs: 14 * DAY })
const input = (over: Parameters<typeof epicIssue>[0], progress: { childClosedAt?: string[]; prMergedAt?: string[] }) => ({
  issue: epicIssue({ createdAt: iso(40), ...over }), policy: p, progress: { childClosedAt: progress.childClosedAt ?? [], prMergedAt: progress.prMergedAt ?? [] },
})

describe('epic progress clock (ruling 6)', () => {
  it('is createdAt when nothing has progressed', () => {
    expect(epicProgressAt(input({}, {}))).toBe(iso(40))
  })

  it('uses createdAt when no child closed and the marker confirmedAt is older than createdAt', () => {
    const m = marker({ status: 'active', rawStatus: 'active', confirmedAt: iso(50) })
    expect(epicProgressAt(input({ marker: m }, {}))).toBe(iso(40))
    expect(epicState(input({ marker: m }, {}), now).stale).toEqual({ since: iso(40) })
  })

  it('takes the newest child closedAt', () => {
    expect(epicProgressAt(input({}, { childClosedAt: [iso(30), iso(20), iso(25)] }))).toBe(iso(20))
  })

  it('goes stale after epicStaleAfterMs with only an old child close', () => {
    expect(epicState(input({}, { childClosedAt: [iso(20)] }), now).stale).toEqual({ since: iso(20) })
  })

  it('a merged PR refreshes progress: an epic stale on child closes is not stale once a PR merged recently', () => {
    expect(epicState(input({}, { childClosedAt: [iso(20)] }), now).stale).not.toBeNull()
    const refreshed = epicState(input({}, { childClosedAt: [iso(20)], prMergedAt: [iso(1)] }), now)
    expect(refreshed.stale).toBeNull()
    expect(epicProgressAt(input({}, { childClosedAt: [iso(20)], prMergedAt: [iso(1)] }))).toBe(iso(1))
  })

  it('a marker confirmedAt refreshes progress', () => {
    const m = marker({ status: 'active', rawStatus: 'active', confirmedAt: iso(2) })
    const refreshed = epicState(input({ marker: m }, { childClosedAt: [iso(20)] }), now)
    expect(refreshed.stale).toBeNull()
    expect(epicProgressAt(input({ marker: m }, { childClosedAt: [iso(20)] }))).toBe(iso(2))
  })

  it('an older PR or marker leaves the newer child close as the clock', () => {
    const m = marker({ status: 'active', rawStatus: 'active', confirmedAt: iso(30) })
    expect(epicProgressAt(input({ marker: m }, { childClosedAt: [iso(5)], prMergedAt: [iso(9)] }))).toBe(iso(5))
  })

  it('stale applies to Ready, Blocked and Answer, and to no other state', () => {
    const old = { createdAt: iso(40) }
    expect(epicState(input(old, {}), now).stale).toEqual({ since: iso(40) })
    expect(epicState(input({ ...old, blockedBy: [{ ref: 'o/r#2', state: 'open' }] }, {}), now).stale).toEqual({ since: iso(40) })
    expect(epicState(input({ ...old, marker: marker({ status: 'needs-input', rawStatus: 'needs-input' }) }, {}), now).stale).toEqual({ since: iso(40) })
    expect(epicState(input({ ...old, labels: ['proposed'] }, {}), now).stale).toBeNull()
    expect(epicState(input({ ...old, labels: ['on-hold'] }, {}), now).stale).toBeNull()
    expect(epicState(input({ ...old, children: [{ ref: 'o/r#2', state: 'closed' }] }, {}), now).stale).toBeNull()
  })
})
