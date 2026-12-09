// @vitest-environment jsdom
// A link into /needs opens on what it asks for: ?repo=, ?bucket=, ?age=, ?key=; and the decision card's PR and story numbers link to GitHub.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(() => { cleanup(); history.replaceState(null, '', '/') })

const NOW = Date.now()
const ago = (days: number): string => new Date(NOW - days * 86_400_000).toISOString()
const row = (key: string, repo: string, title: string, updatedAt: string, label = 'Question'): AttentionRow => ({
  key, kind: 'story', repo, title, url: `https://github.com/${repo}/issues/${key.split('#')[1]}`, updatedAt, checkedAt: updatedAt, threadUrl: null,
  presentation: { need: 'answer', label, primary: 'reply', actions: [{ op: 'reply' }], decision: { question: title, why: '', options: [], brief: { what: `${title}.`, why: 'Because.', evidence: 'None.', recommendation: 'Do it.', options: '' } } },
} as unknown as AttentionRow)
const rows = [
  row('story:acme/app#1', 'acme/app', 'Alpha question', ago(0.2)),
  row('story:acme/app#2', 'acme/app', 'Bravo question', ago(3)),
  row('story:acme/app#3', 'acme/app', 'Charlie question', ago(9)),
  row('story:acme/other#4', 'acme/other', 'Delta question', ago(9)),
  row('story:acme/other#5', 'acme/other', 'HIGH: Echo question', ago(1.5), 'HIGH: Echo question'),
]
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const show = (search: string, list: AttentionRow[] = rows): void => {
  history.replaceState(null, '', `/needs${search}`)
  render(<NeedsV2 loadAttention={async () => list} loadCleared={async () => []} priority={priority} act={vi.fn(async () => ({ ok: true }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} storage={memoryStorage()} />)
}
const pager = (): string => screen.getByTitle('Position in the active tab').textContent ?? ''

describe('NeedsV2 URL contract', () => {
  it('keeps every row without params', async () => {
    show('')
    await screen.findByText('HIGH: Echo question.')
    expect(pager()).toMatch(/^1\s*of 1/)
    expect(screen.getByRole('button', { name: /^DO NOW 1/ })).toBeTruthy()
    expect(screen.getByRole('status').textContent).not.toMatch(/only/i)
  })

  it('?repo= keeps one repo (case-insensitive), says so in the status line, and links to /needs to clear it', async () => {
    show('?repo=ACME/Other')
    await screen.findByText(/Delta question|Echo question/)
    expect(screen.queryByText('Alpha question.')).toBeNull()
    const status = screen.getByRole('status')
    expect(status.textContent).toMatch(/acme\/other/)
    expect(within(status).getByRole('link', { name: /clear/i }).getAttribute('href')).toBe('/needs')
  })

  it('?age= keeps one heatmap column', async () => {
    show('?age=3')
    await screen.findAllByText(/Charlie question|Delta question/)
    expect(screen.queryByText('Alpha question.')).toBeNull()
    expect(screen.queryByText('Bravo question.')).toBeNull()
    expect(pager()).toMatch(/of 2/)
  })

  it('?age= names the age in the status line and offers Show all, which links to /needs with no age', async () => {
    show('?age=3')
    await screen.findAllByText(/Charlie question|Delta question/)
    const status = screen.getByRole('status')
    expect(status.textContent).toMatch(/only waiting > 7 d/)
    expect(within(status).getByRole('link', { name: /show all/i }).getAttribute('href')).toBe('/needs')
  })

  it('Show all keeps ?repo= when both are set, and no link says Show all without ?age=', async () => {
    show('?age=3&repo=acme/other')
    await screen.findByText('Delta question.')
    expect(within(screen.getByRole('status')).getByRole('link', { name: /show all/i }).getAttribute('href')).toBe('/needs?repo=acme%2Fother')
    cleanup()
    show('?repo=acme/other')
    await screen.findByText(/Delta question|Echo question/)
    expect(within(screen.getByRole('status')).queryByRole('link', { name: /show all/i })).toBeNull()
  })

  it('?bucket= opens on that tab', async () => {
    show('?bucket=now')
    await screen.findByText('HIGH: Echo question.')
    expect(screen.getByRole('button', { name: /^DO NOW/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('?key= opens on that card at position 1 of its tab', async () => {
    show('?key=STORY:acme/app%233')
    await screen.findByText('Charlie question.')
    expect(pager()).toMatch(/^1\s*of/)
  })

  it('combines params', async () => {
    show('?repo=acme/app&age=2&key=story:acme/app%232')
    await screen.findByText('Bravo question.')
    expect(pager()).toMatch(/^1\s*of 1/)
  })
})

describe('NeedsV2 URL contract, late reads and missing cards', () => {
  // Review of #5378: the page chose its card before the orders arrived, so a Do now that only the blocked-story count earns opened on another tab.
  it('?bucket=now waits for the orders that put a row in Do now', async () => {
    const slow = {
      repos: async () => ['acme/app'],
      load: async () => { await new Promise((r) => setTimeout(r, 30)); return { stories: { a: { blockedBy: ['acme/app#2'] }, b: { blockedBy: ['acme/app#2'] } } } },
      save: async () => { throw new Error('none') },
    }
    history.replaceState(null, '', '/needs?bucket=now')
    render(<NeedsV2 loadAttention={async () => rows.slice(0, 3)} loadCleared={async () => []} priority={slow as never} act={vi.fn(async () => ({ ok: true }))} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} storage={memoryStorage()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^DO NOW 1/ }).getAttribute('aria-pressed')).toBe('true'))
  })

  it('?key= naming a card that is not waiting says so', async () => {
    show('?key=story:acme/app%2399')
    await screen.findByText(/Alpha question|Echo question|Bravo question|Charlie question|Delta question/)
    expect(screen.getByTestId('v2-needs-missing-key').textContent).toContain('story:acme/app#99 has no card waiting on you')
  })
})

describe('Needs tab counts', () => {
  // Review of #5387: the status line left fix cards out of Do now and the tab still counted them, so "DO NOW 2" sat beside "1 do now".
  it('leaves fix cards out of a tab count, as the status line does', async () => {
    const red = row('story:acme/app#9', 'acme/app', 'HIGH: red PR', ago(0.2), 'HIGH: red PR')
    const fixRow = { ...red, presentation: { ...red.presentation, need: 'fix' } } as AttentionRow
    show('', [rows[4]!, fixRow])
    await screen.findByText('HIGH: Echo question.')
    expect(screen.getByRole('button', { name: /^DO NOW 1/ })).toBeTruthy()
  })
})

describe('decision card header links', () => {
  it('links the PR number and the story number to GitHub', async () => {
    const r = row('pr:acme/app#2326', 'acme/app', 'Merge PR #2326?', ago(1))
    ;(r as unknown as { presentation: { decision?: { approved?: unknown } } }).presentation.decision = {
      ...(r.presentation.decision as object), approved: { head: 'MERGE · PR #2326 (story #2322)', meta: 'asked 11-20', tone: 'ask', chips: [], steps: [], options: [] },
    } as never
    show('', [r])
    const pr = await screen.findByRole('link', { name: /PR #2326/ })
    expect(pr.getAttribute('href')).toBe('https://github.com/acme/app/pull/2326')
    expect(screen.getByRole('link', { name: /STORY #2322/ }).getAttribute('href')).toBe('https://github.com/acme/app/issues/2322')
  })
})
