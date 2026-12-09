// @vitest-environment jsdom
// docketship#2954: the bug list shows each listed bug's tier, budget bar, fix state and a re-tier link, then one fold line for the rest.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bugList } from '../../src/core/bug-budget.js'
import type { IssueFacts } from '../../src/core/model.js'
import { BugListView } from '../../src/page/components/bug-list.js'
import { pageCss } from '../helpers/page-css.js'

const NOW = Date.parse('2026-11-10T00:00:00Z')
const DAY = 86_400_000
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString()
const bug = (number: number, createdAt: string, labels: string[] = ['bug']): IssueFacts =>
  ({ key: `story:o/r#${number}`, repo: 'o/r', number, kind: 'story', title: `bug ${number}`, url: `https://github.com/o/r/issues/${number}`, state: 'open', stateReason: null, createdAt, closedAt: null, labels }) as IssueFacts
const listOf = (issues: IssueFacts[], launches: Array<{ threadId: string; subjectKey: string; kind: string; createdAt: string }> = [], threads: Array<{ threadId: string; settledAt: string | null }> = []) =>
  bugList({ issues, launches, threads, mergedPrs: [], now: NOW })

afterEach(cleanup)

describe('BugListView', () => {
  const issues = [bug(1, ago(8)), bug(2, ago(0), ['bug', 'tier:stops-all']), bug(3, ago(3)), bug(4, ago(3)), bug(5, ago(20), ['bug', 'tier:rough']), bug(6, ago(1)), { ...bug(7, ago(1)), state: 'closed', stateReason: 'completed', closedAt: ago(0) } as IssueFacts]
  const launches = [{ threadId: 't3', subjectKey: 'story:o/r#3', kind: 'fix', createdAt: ago(2) }, { threadId: 't4', subjectKey: 'story:o/r#3', kind: 'fix', createdAt: ago(1) }]
  const threads = [{ threadId: 't3', settledAt: ago(2) }, { threadId: 't4', settledAt: ago(1) }]

  it('lists each bug with its tier, age, fix state and a re-tier link', () => {
    render(<BugListView list={listOf(issues, launches, threads)} now={NOW} onRetier={() => undefined} />)
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(rows[0]!.textContent).toContain('bug 2')
    expect(rows[0]!.textContent).toContain('stops everything')
    expect(rows[1]!.textContent).toContain('bug 1')
    expect(rows[1]!.textContent).toContain('broken')
    expect(rows[1]!.textContent).toContain('8 d')
    expect(rows[2]!.textContent).toContain('fix failed ×2')
    for (const row of rows) expect(within(row).getByRole('button', { name: /re-tier/i })).toBeTruthy()
  })

  // The owner, 2026-11-25: the rows named no repo and repeated "(default)" and "no fix yet" on every line.
  it('names the repo on each row and drops the text every row repeats', () => {
    render(<BugListView list={listOf([bug(1, ago(8))])} now={NOW} onRetier={() => undefined} />)
    const row = screen.getByRole('listitem')
    expect(within(row).getByRole('link').textContent).toBe('r#1 bug 1')
    expect(row.textContent).not.toContain('(default)')
    expect(row.textContent).not.toContain('no fix yet')
  })

  it('reads a flagged-card title as the card it flags', () => {
    const flagged = { ...bug(9, ago(8)), title: 'Flagged card: acme/widgets#1602 Asking: PR #1602 makes test-db run once' } as IssueFacts
    render(<BugListView list={listOf([flagged])} now={NOW} onRetier={() => undefined} />)
    expect(screen.getByRole('link').textContent).toBe('r#9 card widgets#1602 rendered wrong: Asking: PR #1602 makes test-db run once')
  })

  it('colours the budget bar orange from 70% and red from 100%', () => {
    const { container } = render(<BugListView list={listOf([bug(1, ago(8)), bug(2, ago(50 / 1440), ['bug', 'tier:stops-all']), bug(3, ago(0), ['bug', 'tier:stops-all'])])} now={NOW} onRetier={() => undefined} />)
    expect(container.querySelectorAll('.bug-bar-over')).toHaveLength(1)
    expect(container.querySelectorAll('.bug-bar-warn')).toHaveLength(1)
    expect(container.querySelectorAll('.bug-bar-ok')).toHaveLength(1)
  })

  it('draws the fold line for the bugs inside budget', () => {
    render(<BugListView list={listOf(issues, launches, threads)} now={NOW} onRetier={() => undefined} />)
    expect(screen.getByText('3 more inside budget · found 5, fixed 1 this week')).toBeTruthy()
  })

  it('shows no fold line when every bug is listed, and no list when none is', () => {
    const { container } = render(<BugListView list={listOf([bug(1, ago(8))])} now={NOW} onRetier={() => undefined} />)
    expect(container.textContent).not.toContain('inside budget')
    cleanup()
    const empty = render(<BugListView list={listOf([bug(1, ago(1))])} now={NOW} onRetier={() => undefined} />)
    expect(empty.container.querySelector('ul')).toBeNull()
    expect(empty.container.textContent).toContain('1 more inside budget')
  })

  it('re-tier opens the four tiers and calls onRetier with the one picked', () => {
    const onRetier = vi.fn()
    render(<BugListView list={listOf([bug(1, ago(8))])} now={NOW} onRetier={onRetier} />)
    fireEvent.click(screen.getByRole('button', { name: /re-tier/i }))
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['stops everything', 'stops a project', 'broken feature', 'rough edge'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'rough edge' }))
    expect(onRetier).toHaveBeenCalledWith(expect.objectContaining({ number: 1 }), 'rough')
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0)
  })

  it('ships the bar colours in the page css', () => {
    const css = pageCss()
    for (const name of ['.bug-bar-ok', '.bug-bar-warn', '.bug-bar-over']) expect(css).toContain(name)
  })
})
