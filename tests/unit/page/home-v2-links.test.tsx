// @vitest-environment jsdom
// Home links: the Stalled epic name and its "waits on #N" refs open GitHub, a Stalled row click opens only a live thread, the Needs you heatmap and By repo
// panel link to /needs, /scorecard and /rows, and the Finishing NEEDS tag opens the story's card in Needs you.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HomeV2, StalledText } from '../../../src/page/v2/home-v2.js'
import type { EnvView } from '../../../packages/hub/src/env-service.ts'
import { v2Env, v2Props, v2Rows } from '../../helpers/home-v2-props.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

const wide = (): void => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
}

const waitingRow = {
  key: 'acme/app#1', name: 'Epic one', cause: 'waiting', tag: 'WAITING', tone: 'amber', button: 'Second look', press: { kind: 'discuss' },
  detail: 'PR #91 · waits on #3527 → other/lib#8', prRef: 'acme/app#91', line: { epic: { ref: 'acme/app#1', name: 'Epic one' } },
} as unknown as Parameters<typeof StalledText>[0]['row']

describe('Stalled row text', () => {
  it('links the epic name to its GitHub issue in a new tab', () => {
    render(<StalledText row={waitingRow} />)
    const link = within(screen.getByTestId('v2-stalled-title')).getByRole('link', { name: 'Epic one' })
    expect(link.getAttribute('href')).toBe('https://github.com/acme/app/issues/1')
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('links each "waits on" ref to its issue, in the row\'s repo unless the ref names another', () => {
    render(<StalledText row={waitingRow} />)
    const meta = within(screen.getByTestId('v2-stalled-meta'))
    expect(meta.getByRole('link', { name: '#3527' }).getAttribute('href')).toBe('https://github.com/acme/app/issues/3527')
    expect(meta.getByRole('link', { name: 'other/lib#8' }).getAttribute('href')).toBe('https://github.com/other/lib/issues/8')
    expect(meta.getByRole('link', { name: 'PR #91' }).getAttribute('href')).toBe('https://github.com/acme/app/pull/91')
  })

  it('leaves the name plain on a row with no epic line', () => {
    const { line: _line, ...held } = waitingRow
    render(<StalledText row={held as typeof waitingRow} />)
    expect(within(screen.getByTestId('v2-stalled-title')).queryByRole('link')).toBeNull()
  })
})

describe('Stalled row click', () => {
  it('starts no thread when the row has none, and says so in its tooltip', async () => {
    const briefs: string[] = []
    render(<HomeV2 {...v2Props({ askWhy: async (brief) => (briefs.push(brief), { threadId: 't1' }) })} />)
    const row = await waitFor(() => within(screen.getByTestId('v2-stalled')).getByTestId('v2-stalled-row'))
    expect(row.getAttribute('title') ?? '').not.toMatch(/start a thread/i)
    fireEvent.click(row)
    expect(briefs).toEqual([])
  })

  it('still opens the live thread when there is one', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    render(<HomeV2 {...v2Props({ loadRows: async () => v2Rows({ threadUrl: 'https://t3.example/thread/9' }) })} />)
    const row = await waitFor(() => within(screen.getByTestId('v2-stalled')).getByTestId('v2-stalled-row'))
    expect(row.getAttribute('title')).toBe('Click to open its live thread.')
    fireEvent.click(row)
    expect(open).toHaveBeenCalledWith('https://t3.example/thread/9', '_blank', 'noreferrer')
  })
})

describe('Needs you heatmap links', () => {
  const heat = async (): Promise<HTMLElement> => await waitFor(() => {
    const table = screen.getByTestId('v2-needs-you').querySelector('table.v2-heat') as HTMLElement | null
    if (table === null || table.querySelectorAll('a').length === 0) throw new Error('no links yet')
    return table
  })

  it('links each non-zero cell to its bucket and age, each row total to its bucket, each column total to its age and the grand total to /needs', async () => {
    wide()
    render(<HomeV2 {...v2Props()} />)
    const links = [...(await heat()).querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '')
    expect(links.filter((h) => /^\/needs\?bucket=[a-z-]+&age=\d$/.test(h)).length).toBeGreaterThan(0)
    expect(links.filter((h) => /^\/needs\?bucket=[a-z-]+$/.test(h)).length).toBeGreaterThan(0)
    expect(links.filter((h) => /^\/needs\?age=\d$/.test(h)).length).toBeGreaterThan(0)
    expect(links).toContain('/needs')
    for (const a of (await heat()).querySelectorAll('a')) expect(Number(a.textContent)).toBeGreaterThan(0)
  })

  it('says in each linked cell\'s tooltip where the click goes, naming its kind and age', async () => {
    wide()
    render(<HomeV2 {...v2Props()} />)
    const cells = [...(await heat()).querySelectorAll('td')].filter((td) => /^\/needs\?bucket=[a-z-]+&age=\d$/.test(td.querySelector('a')?.getAttribute('href') ?? ''))
    expect(cells.length).toBeGreaterThan(0)
    for (const td of cells) {
      const [, bucket, age] = /bucket=([a-z-]+)&age=(\d)/.exec(td.querySelector('a')!.getAttribute('href')!)!
      const kind = (td.parentElement!.querySelector('th')!.textContent ?? '').toLowerCase()
      const label = (td.closest('table')!.querySelectorAll('thead th')[Number(age) + 1] as HTMLElement).getAttribute('title')!.replace('Waiting ', '')
      expect(bucket).toBeTruthy()
      expect(td.getAttribute('title')).toBe(`${td.textContent} ${kind} waiting ${label}. Click to open ${td.textContent === '1' ? 'it' : 'them'} on Needs you.`)
    }
  })

  it('says in each linked total\'s tooltip where the click goes', async () => {
    wide()
    render(<HomeV2 {...v2Props()} />)
    const totals = [...(await heat()).querySelectorAll('td')].filter((td) => td.querySelector('a') !== null && !/bucket=[a-z-]+&age=\d/.test(td.querySelector('a')!.getAttribute('href')!))
    expect(totals.length).toBeGreaterThan(0)
    for (const td of totals) expect(td.getAttribute('title')).toMatch(new RegExp(`^${td.textContent} .*\\. Click to open ${td.textContent === '1' ? 'it' : 'them'} on Needs you\\.$`))
  })
})

describe('By repo links', () => {
  const env = { ...v2Env, releases: [{ repo: 'acme/app', blocker: 'develop CI red' }] } as unknown as EnvView

  it('links the repo name to its scorecard and the release cell to its rows', async () => {
    wide()
    render(<HomeV2 {...v2Props({ loadEnv: async () => env })} />)
    const panel = await waitFor(() => within(screen.getByTestId('v2-by-repo')))
    const repo = await waitFor(() => panel.getByRole('link', { name: 'app' }))
    expect(repo.getAttribute('href')).toBe('/scorecard?repo=acme%2Fapp')
    const held = panel.getAllByRole('link').filter((a) => /held/.test(a.textContent ?? '')).map((a) => a.getAttribute('href'))
    expect(held).toEqual(['/rows', '/rows?repo=acme%2Fapp'])
  })
})

describe('Finishing NEEDS tag', () => {
  it('opens the story\'s card in Needs you and says so', async () => {
    wide()
    const order = {
      order: { repo: 'o/alpha', version: 1, epics: [{ epic: 'o/alpha#10', stories: ['o/alpha#11'] }] },
      epics: { 'o/alpha#10': { number: 10, title: 'EPIC: Ship the thing', url: 'https://github.com/o/alpha/issues/10', phase: 'build', closed: [] } },
      stories: { 'o/alpha#11': { number: 11, title: 'last', url: 'https://github.com/o/alpha/issues/11', labels: [], epic: 'o/alpha#10', blockedBy: [], state: 'ready', note: null } },
      cycles: [],
      closing: [{ epic: 'o/alpha#10', percent: 90, stories: [{ story: 'o/alpha#11', blocker: { kind: 'question' } }] }],
    }
    render(<HomeV2 {...v2Props({ priority: { repos: async () => ['o/alpha'], load: async () => order as never, save: async () => order as never } })} />)
    const tag = await screen.findByRole('link', { name: /^NEEDS / })
    expect(tag.getAttribute('href')).toBe('/needs?key=story%3Ao%2Falpha%2311')
    expect(tag.getAttribute('title')).toContain("Opens #11's card in Needs you.")
    expect(tag.getAttribute('target')).toBeNull()
  })
})
