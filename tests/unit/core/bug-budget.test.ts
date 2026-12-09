// docketship#2954: a bug carries a tier with a time budget; the home lists it only when it is past budget, its fix failed, or it stops something.
import { describe, expect, it } from 'vitest'
import { BUDGET_MS, bugList, bugView, failedFixes, foldLine, isBug, retierLabels, tierOf } from '../../../src/core/bug-budget.js'
import type { IssueFacts } from '../../../src/core/model.js'

const NOW = Date.parse('2026-11-10T00:00:00Z')
const DAY = 86_400_000
const agoDays = (days: number): string => new Date(NOW - days * DAY).toISOString()

describe('bugView', () => {
  it('shows a broken bug 8 days old with an over bar', () => {
    expect(bugView({ tier: 'broken', createdAt: agoDays(8), failedFixes: 0 }, NOW)).toEqual({ show: true, used: 8 / 7, bar: 'over' })
  })

  it('hides a broken bug 2 days old', () => {
    expect(bugView({ tier: 'broken', createdAt: agoDays(2), failedFixes: 0 }, NOW)).toMatchObject({ show: false, bar: 'ok' })
  })

  it('hides a rough edge at 90 days: no budget, no bar', () => {
    expect(bugView({ tier: 'rough', createdAt: agoDays(90), failedFixes: 0 }, NOW)).toEqual({ show: false, used: null, bar: 'ok' })
  })

  it('reads a bug with no tier as broken', () => {
    expect(bugView({ tier: null, createdAt: agoDays(8), failedFixes: 0 }, NOW)).toMatchObject({ show: true, bar: 'over' })
  })

  it('shows a 2-day bug that has 2 failed fixes', () => {
    expect(bugView({ tier: 'broken', createdAt: agoDays(2), failedFixes: 2 }, NOW)).toMatchObject({ show: true, bar: 'ok' })
  })

  it('shows a stops-project bug 26 hours old with an over bar', () => {
    const createdAt = new Date(NOW - 26 * 3_600_000).toISOString()
    expect(bugView({ tier: 'stops-project', createdAt, failedFixes: 0 }, NOW)).toMatchObject({ show: true, bar: 'over' })
  })

  it('shows both top tiers at once, however young', () => {
    expect(bugView({ tier: 'stops-all', createdAt: agoDays(0), failedFixes: 0 }, NOW)).toMatchObject({ show: true, bar: 'ok' })
    expect(bugView({ tier: 'stops-project', createdAt: agoDays(0), failedFixes: 0 }, NOW)).toMatchObject({ show: true, bar: 'ok' })
  })

  it('turns the bar orange at 70% of the budget and red at 100%', () => {
    const at = (fraction: number) => bugView({ tier: 'broken', createdAt: new Date(NOW - fraction * BUDGET_MS.broken).toISOString(), failedFixes: 0 }, NOW).bar
    expect(at(0.69)).toBe('ok')
    expect(at(0.7)).toBe('warn')
    expect(at(0.99)).toBe('warn')
    expect(at(1)).toBe('over')
  })
})

describe('tierOf and isBug', () => {
  it('reads the one tier:* label, and null when there is none', () => {
    expect(tierOf(['bug', 'tier:stops-all'])).toBe('stops-all')
    expect(tierOf(['bug', 'tier:rough'])).toBe('rough')
    expect(tierOf(['bug'])).toBeNull()
    expect(tierOf(['tier:unknown'])).toBeNull()
  })

  it('takes the most severe tier when a thread set two', () => {
    expect(tierOf(['tier:rough', 'tier:stops-project'])).toBe('stops-project')
  })

  it('treats an issue labelled bug as a bug', () => {
    expect(isBug(['bug'])).toBe(true)
    expect(isBug(['story', 'approved'])).toBe(false)
  })
})

describe('failedFixes', () => {
  const issue = 'story:o/r#7'
  const fix = (threadId: string, createdAt: string, subjectKey = issue) => ({ threadId, subjectKey, kind: 'fix' as const, createdAt })
  const settled = (threadId: string, settledAt: string | null) => ({ threadId, settledAt })

  it('counts a Fix launch whose thread settled with no merged PR naming the issue', () => {
    const launches = [fix('t1', agoDays(3)), fix('t2', agoDays(2))]
    const threads = [settled('t1', agoDays(3)), settled('t2', agoDays(2))]
    expect(failedFixes(launches, threads, [], issue)).toBe(2)
  })

  it('does not count a thread that is still running', () => {
    expect(failedFixes([fix('t1', agoDays(1))], [settled('t1', null)], [], issue)).toBe(0)
  })

  it('does not count a Fix launch whose thread settled and a PR naming the issue merged after the launch', () => {
    const merged = [{ closes: [issue], mergedAt: agoDays(1) }]
    expect(failedFixes([fix('t1', agoDays(2))], [settled('t1', agoDays(1))], merged, issue)).toBe(0)
  })

  it('counts a launch whose merged PR landed before it (an earlier fix that did not hold)', () => {
    const merged = [{ closes: [issue], mergedAt: agoDays(5) }]
    expect(failedFixes([fix('t1', agoDays(2))], [settled('t1', agoDays(1))], merged, issue)).toBe(1)
  })

  it('ignores launches of other kinds and of other issues, and a PR that names another issue', () => {
    const launches = [{ ...fix('t1', agoDays(2)), kind: 'start' as const }, fix('t2', agoDays(2), 'story:o/r#8'), fix('t3', agoDays(2))]
    const threads = [settled('t1', agoDays(2)), settled('t2', agoDays(2)), settled('t3', agoDays(2))]
    expect(failedFixes(launches, threads, [{ closes: ['story:o/r#8'], mergedAt: agoDays(1) }], issue)).toBe(1)
  })

  it('does not count a launch whose thread the store does not list', () => {
    expect(failedFixes([fix('t1', agoDays(2))], [], [], issue)).toBe(0)
  })
})

describe('foldLine', () => {
  it('reads the count of bugs inside budget, then what was found and fixed this week', () => {
    expect(foldLine({ hidden: 14, found: 9, fixed: 11 })).toBe('14 more inside budget · found 9, fixed 11 this week')
  })

  it('returns null when nothing is folded', () => {
    expect(foldLine({ hidden: 0, found: 3, fixed: 2 })).toBeNull()
  })
})

describe('bugList', () => {
  const bug = (number: number, createdAt: string, over: Partial<IssueFacts> = {}): IssueFacts =>
    ({ key: `story:o/r#${number}`, repo: 'o/r', number, kind: 'story', title: `bug ${number}`, url: `https://github.com/o/r/issues/${number}`, state: 'open', stateReason: null, createdAt, closedAt: null, labels: ['bug'], ...over }) as IssueFacts
  const input = (issues: IssueFacts[], extra: Partial<Parameters<typeof bugList>[0]> = {}) => ({ issues, launches: [], threads: [], mergedPrs: [], now: NOW, ...extra })

  it('lists a bug past budget, a stops-all bug and a bug with a failed fix, and folds the rest', () => {
    const issues = [
      bug(1, agoDays(8)),
      bug(2, agoDays(2)),
      bug(3, agoDays(0), { labels: ['bug', 'tier:stops-all'] }),
      bug(4, agoDays(2)),
      bug(5, agoDays(90), { labels: ['bug', 'tier:rough'] }),
    ]
    const launches = [{ threadId: 't4', subjectKey: 'story:o/r#4', kind: 'fix', createdAt: agoDays(1) }, { threadId: 't5', subjectKey: 'story:o/r#4', kind: 'fix', createdAt: agoDays(1) }]
    const threads = [{ threadId: 't4', settledAt: agoDays(1) }, { threadId: 't5', settledAt: agoDays(1) }]
    const list = bugList(input(issues, { launches, threads }))
    expect(list.listed.map((b) => b.number)).toEqual([3, 1, 4])
    expect(list.hidden).toBe(2)
    expect(list.listed.find((b) => b.number === 4)).toMatchObject({ failedFixes: 2, fixState: 'fix failed ×2', view: { bar: 'ok' } })
    expect(list.listed.find((b) => b.number === 1)).toMatchObject({ tier: 'broken', tierSet: false, fixState: 'no fix yet', view: { bar: 'over' } })
  })

  it('orders the listed bugs by tier, then by age', () => {
    const issues = [bug(1, agoDays(9)), bug(2, agoDays(20)), bug(3, agoDays(1), { labels: ['bug', 'tier:stops-project'] })]
    expect(bugList(input(issues)).listed.map((b) => b.number)).toEqual([3, 2, 1])
  })

  it('counts bugs found and fixed in the last 7 days; a closed bug is never listed or folded', () => {
    const issues = [
      bug(1, agoDays(3)),
      bug(2, agoDays(30), { state: 'closed', stateReason: 'completed', closedAt: agoDays(2) }),
      bug(3, agoDays(5), { state: 'closed', stateReason: 'completed', closedAt: agoDays(1) }),
      bug(4, agoDays(40), { state: 'closed', stateReason: 'completed', closedAt: agoDays(20) }),
      bug(5, agoDays(4), { state: 'closed', stateReason: 'not_planned', closedAt: agoDays(1) }),
      { ...bug(6, agoDays(1)), labels: ['story'] },
    ]
    const list = bugList(input(issues))
    expect(list.found).toBe(3)
    expect(list.fixed).toBe(2)
    expect(list.hidden).toBe(1)
    expect(list.listed).toEqual([])
  })

  it('counts a bug closed with the mirror\'s upper-case reason COMPLETED as fixed (the mirror adapter upper-cases GitHub\'s state_reason)', () => {
    const list = bugList(input([bug(1, agoDays(5), { state: 'closed', stateReason: 'COMPLETED', closedAt: agoDays(1) }), bug(2, agoDays(5), { state: 'closed', stateReason: 'NOT_PLANNED', closedAt: agoDays(1) })]))
    expect(list.fixed).toBe(1)
  })

  it('marks a bug whose Fix thread is still running as fixing', () => {
    const launches = [{ threadId: 't1', subjectKey: 'story:o/r#1', kind: 'fix', createdAt: agoDays(0) }]
    const list = bugList(input([bug(1, agoDays(8))], { launches, threads: [{ threadId: 't1', settledAt: null }] }))
    expect(list.listed[0]?.fixState).toBe('fixing')
  })
})

describe('retierLabels', () => {
  it('removes every other tier label and adds the new one', () => {
    expect(retierLabels(['bug', 'tier:rough', 'tier:broken'], 'stops-all')).toEqual({ add: ['tier:stops-all'], remove: ['tier:rough', 'tier:broken'] })
  })

  it('adds nothing when the issue already carries only that tier', () => {
    expect(retierLabels(['bug', 'tier:broken'], 'broken')).toEqual({ add: [], remove: [] })
  })

  it('adds the tier to a bug with no tier label', () => {
    expect(retierLabels(['bug'], 'rough')).toEqual({ add: ['tier:rough'], remove: [] })
  })
})
