// @vitest-environment jsdom
// docketship#2980: the page passes BugListView the hub's bug list and a re-tier handler. A re-tier posts the tier to the hub and reads the list again; a failed one says why.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bugList } from '../../src/core/bug-budget.js'
import type { IssueFacts } from '../../src/core/model.js'
import type { BugApi } from '../../src/page/bug-api.js'
import { BugSection } from '../../src/page/components/bug-section.js'

const NOW = Date.parse('2026-11-10T00:00:00Z')
const DAY = 86_400_000
const bug = (number: number, days: number, labels: string[] = ['bug']): IssueFacts =>
  ({ key: `story:o/r#${number}`, repo: 'o/r', number, kind: 'story', title: `bug ${number}`, url: `https://github.com/o/r/issues/${number}`, state: 'open', stateReason: null, createdAt: new Date(NOW - days * DAY).toISOString(), closedAt: null, labels }) as IssueFacts
const list = bugList({ issues: [bug(1, 8), bug(2, 0, ['bug', 'tier:stops-all'])], launches: [], threads: [], mergedPrs: [], now: NOW })

afterEach(cleanup)

describe('BugSection', () => {
  it('reads the list for its repo and renders it through BugListView', async () => {
    const api: BugApi = { load: vi.fn(async () => list), retier: vi.fn(async () => undefined) }
    render(<BugSection repo="o/r" api={api} now={() => NOW} />)
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2))
    expect(api.load).toHaveBeenCalledWith('o/r')
  })

  it('posts the picked tier for the bug, then reads the list again', async () => {
    const api: BugApi = { load: vi.fn(async () => list), retier: vi.fn(async () => undefined) }
    render(<BugSection repo="o/r" api={api} now={() => NOW} />)
    const rows = await screen.findAllByRole('listitem')
    fireEvent.click(within(rows[1]!).getByRole('button', { name: /re-tier/i }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'rough edge' }))
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(2))
    expect(api.retier).toHaveBeenCalledWith(expect.objectContaining({ number: 1 }), 'o/r', 'rough')
  })

  it('says why a re-tier failed and does not read the list again', async () => {
    const api: BugApi = { load: vi.fn(async () => list), retier: vi.fn(async () => { throw new Error('GitHub did not take it') }) }
    render(<BugSection repo="o/r" api={api} now={() => NOW} />)
    const rows = await screen.findAllByRole('listitem')
    fireEvent.click(within(rows[0]!).getByRole('button', { name: /re-tier/i }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'broken feature' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Re-tier of #2 failed: GitHub did not take it')
    expect(api.load).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when the hub has no list to give', async () => {
    const api: BugApi = { load: vi.fn(async () => { throw new Error('503') }), retier: vi.fn(async () => undefined) }
    const { container } = render(<BugSection repo="o/r" api={api} now={() => NOW} />)
    await waitFor(() => expect(api.load).toHaveBeenCalled())
    expect(container.textContent).toBe('')
  })
})
