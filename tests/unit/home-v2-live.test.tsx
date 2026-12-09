// @vitest-environment jsdom
// docketship#5081: the /v2 home against live-length data: no filled bands, one-line labels, first-name tag, ellipsized Stalled rows, a whole release note, Reverted in ink at 0.
import { readFileSync } from 'node:fs'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnvView } from '../../packages/hub/src/env-service.ts'
import { HomeV2, movingTableOf, StalledRows, StalledText } from '../../src/page/v2/home-v2.js'
import { byRepoView, fleetView, type StalledRow, machineLabel, needsTag, poolLabels, qualityView } from '../../src/page/v2/model.js'
import type { ScorecardDay } from '../../src/core/scorecard.js'
import './../helpers/test-owner.js'

afterEach(cleanup)

const env: EnvView = {
  owner: { login: 'example-owner', name: 'Jane Doe' },
  machines: [{ machine: 'HOST-A.local', state: 'ok', loadOne: 1, maxLoad: 12, cores: 4, loadPerCore: 0.2, cpuBusy: 0.5, freeMemoryPct: 40, slots: { total: 4, busy: 1, reserved: 0, waiting: 0 } }],
  machinesDown: [], reserveSlots: 0, chips: [], ci: [], releases: [], develop: [],
  series: { days: [], repos: [] },
  workLeft: { days: null, estimate: false, addEpicBy: null, epics: [], repos: [] },
}

describe('machine and owner labels', () => {
  it('drops a .local suffix from a machine name and keeps the full name for the hover', () => {
    expect(machineLabel('HOST-A.local')).toBe('HOST-A')
    const m = fleetView(env, null, null).machines[0]
    expect(m).toMatchObject({ name: 'HOST-A', full: 'HOST-A.local' })
  })
  it('reads NEEDS plus the first word of the owner name, uppercased', () => {
    expect(needsTag('Jane Doe')).toBe('NEEDS JANE')
    expect(needsTag('jane')).toBe('NEEDS JANE')
  })
})

describe('Stalled rows', () => {
  it('keeps an 80-character title and a long detail to one ellipsized line each', () => {
    const name = 'N'.repeat(80)
    render(<StalledText row={{ key: 'k', name, cause: 'ci-red', tag: 'CI RED', tone: 'red', detail: `PR #1 · ${'x'.repeat(120)} failing`, button: 'Retry CI', press: { kind: 'discuss' } }} />)
    for (const id of ['v2-stalled-title', 'v2-stalled-meta']) {
      const el = screen.getByTestId(id)
      expect(el.style.whiteSpace).toBe('nowrap')
      expect(el.style.overflow).toBe('hidden')
      expect(el.style.textOverflow).toBe('ellipsis')
    }
    expect(screen.getByTestId('v2-stalled-title').textContent).toBe(name)
  })
})

// docketship#3700: a Stalled row's `PR #N` is a link to the PR, and the row tooltip names it as `owner/repo#N`.
describe('Stalled row PR link and button outcome', () => {
  const row = (over: Partial<StalledRow> = {}): StalledRow => ({ key: 'acme/app#2', name: 'Checkout', cause: 'ci-red', tag: 'CI RED', tone: 'red', detail: 'PR #4522 \u00b7 test-app failing', button: 'Retry CI', press: { kind: 'row', key: 'pr:acme/app#4522', op: 'rerun-checks' }, prRef: 'acme/app#4522', ...over })
  const noop = (): void => undefined

  it('renders PR #N as a link to the PR and names owner/repo#N in the row tooltip', () => {
    render(<StalledText row={row()} />)
    const link = screen.getByRole('link', { name: 'PR #4522' })
    expect(link.getAttribute('href')).toBe('https://github.com/acme/app/pull/4522')
    expect(link.closest('span[title]')?.getAttribute('title')).toContain('acme/app#4522')
    expect(screen.getByTestId('v2-stalled-meta').textContent).toBe('CI RED \u00b7 PR #4522 \u00b7 test-app failing')
  })
  it('links a PR in another repo, whose detail names the repo', () => {
    render(<StalledText row={row({ detail: 'PR other/lib#9 \u00b7 build failing', prRef: 'other/lib#9' })} />)
    expect(screen.getByRole('link', { name: 'PR other/lib#9' }).getAttribute('href')).toBe('https://github.com/other/lib/pull/9')
  })
  it('renders no link on a row with no PR', () => {
    render(<StalledText row={row({ cause: 'waiting', tag: 'WAITING', tone: 'amber', detail: 'waits on #7', prRef: null })} />)
    expect(screen.queryByRole('link')).toBeNull()
  })
  // docketship#5465: only a button starts a thread; a click on the row's own text starts none (a row with a live thread opens it instead).
  it('starts no thread when the text of a row with no live thread is clicked', () => {
    const started: string[] = []
    render(<StalledRows rows={[row()]} kickstart={undefined} discuss={(brief) => started.push(brief)} />)
    fireEvent.click(screen.getByTestId('v2-stalled-title'))
    fireEvent.click(screen.getByTestId('v2-stalled-meta'))
    fireEvent.click(screen.getByTestId('v2-stalled-row'))
    expect(started).toEqual([])
  })
  it('opens the PR without starting a thread', () => {
    const started: string[] = []
    render(<StalledRows rows={[row()]} kickstart={undefined} discuss={(brief) => started.push(brief)} />)
    fireEvent.click(screen.getByRole('link', { name: 'PR #4522' }))
    expect(started).toEqual([])
  })
  it('titles each kickstart button with its outcome: a hub call, or a new thread', () => {
    const kickstart = { act: async () => ({}), rerunRelease: async () => ({}) }
    const rows = [row(), row({ key: 'b', name: 'Billing', cause: 'conflict', tag: 'CONFLICT', button: 'Fix conflict', press: { kind: 'row', key: 'pr:acme/app#5', op: 'fix' }, prRef: null }), row({ key: 'c', name: 'Search', cause: 'waiting', tag: 'WAITING', tone: 'amber', button: 'Second look', press: { kind: 'discuss' }, prRef: null }), row({ key: 'release:acme/app', name: 'app release', cause: 'held', tag: 'HELD', tone: 'amber', button: 'Rerun smoke', press: { kind: 'release', repo: 'acme/app', check: 'smoke' }, prRef: null })]
    render(<StalledRows rows={rows} kickstart={kickstart as never} discuss={noop} />)
    const title = (name: string): string | null => screen.getByRole('button', { name }).getAttribute('title')
    expect(title('Retry CI')).toBe('Retry CI for Checkout, through the hub.')
    expect(title('Fix conflict')).toBe('Fix conflict for Billing, through the hub.')
    expect(title('Rerun smoke')).toBe('Rerun smoke for app release, through the hub.')
    expect(title('Second look')).toBe('Starts a thread to second look for Search.')
  })
})

describe('release note', () => {
  it('never cuts "develop CI is not green" to "develop CI is"', () => {
    const text = (blocker: string): string | undefined => byRepoView({ ...env, releases: [{ repo: 'o/r', blocker }], workLeft: { ...env.workLeft, repos: [{ repo: 'o/r', days: 1, addEpicBy: null, open: 1, perDay: 1, donePct: 0 }] } }).find((r) => r.repo === 'r')?.release?.text
    expect(text('develop CI is not green')).toBe('held · develop CI')
    expect(text('staging smoke test has not passed')).toBe('held · staging smoke test')
    expect(text('staging smoke test has not passed since the last merge')).toBe('held · staging smoke test has not passed since the last merge')
  })
})

describe('Reverted', () => {
  const day = (metric: ScorecardDay['metric'], d: string, hits: number, total: number): ScorecardDay => ({ repo: 'a/b', day: d, metric, hits, total, sumMs: 0 })
  const TODAY = '2026-12-01'
  const rowOf = (days: ScorecardDay[]) => movingTableOf(null, qualityView(days, TODAY), true).find((r) => r.kind === 'reverted')
  it('is ink at 0 even when an earlier revert holds the state at REVERTS', () => {
    const days = [day('fix-first-try', TODAY, 86, 100), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65), day('merge-reverted', '2026-11-26', 1, 1)]
    expect(rowOf(days)).toMatchObject({ count: '0', hot: false })
  })
  it('is red above 0', () => {
    const days = [day('fix-first-try', TODAY, 86, 100), day('hands-off-merge', TODAY, 65, 65), day('merge-reverted', TODAY, 1, 1)]
    expect(rowOf(days)).toMatchObject({ count: '1', hot: true })
  })
})

describe('Fixed 1st try with no fix today (#5465)', () => {
  const day = (metric: ScorecardDay['metric'], d: string, hits: number, total: number): ScorecardDay => ({ repo: 'a/b', day: d, metric, hits, total, sumMs: 0 })
  const TODAY = '2026-12-01'
  it('reads a dash in ink with no bar and no delta, and its tooltip says no Fix launch ran', () => {
    const q = qualityView([day('fix-first-try', TODAY, 0, 0), day('fix-first-try', '2026-11-25', 89, 100), day('hands-off-merge', TODAY, 65, 65)], TODAY)
    const fixed = movingTableOf(null, q, true).find((r) => r.kind === 'count' && r.key === 'fixed')
    expect(fixed).toMatchObject({ count: '–', delta: null, bar: 0 })
    expect(fixed?.title).toContain('No first Fix launch ran today')
    expect(fixed?.title).toContain('normal is 89%')
  })
})

// docketship#5599: the Moving panel's Fixed 1st try delta and Reverted count, as data and as drawn.
describe('Fixed 1st try delta and Reverted count (#5599)', () => {
  const day = (metric: ScorecardDay['metric'], d: string, hits: number, total: number): ScorecardDay => ({ repo: 'a/b', day: d, metric, hits, total, sumMs: 0 })
  const TODAY = '2026-12-01'
  const YESTERDAY = '2026-11-30'
  const fixedRow = (days: ScorecardDay[]) => movingTableOf(null, qualityView(days, TODAY), true).find((r) => r.kind === 'count' && r.key === 'fixed')
  const slip = (todayHits: number): ScorecardDay[] => [day('fix-first-try', TODAY, todayHits, 100), day('fix-first-try', YESTERDAY, 89, 100), day('hands-off-merge', TODAY, 65, 65), day('merge-reverted', YESTERDAY, 0, 0)]

  it('returns "-3 pts" in ink with the grey ink color for 86% against 89%', () => {
    expect(fixedRow(slip(86))).toMatchObject({ label: 'Fixed 1st try', count: '86%', delta: '-3 pts', tone: 'ink', inkColor: 'var(--v2-faint)' })
  })
  it('returns "-39 pts" in red for 50% against 89%', () => {
    expect(fixedRow(slip(50))).toMatchObject({ delta: '-39 pts', tone: 'red' })
  })

  describe('rendered on HomeV2', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`))
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    const renderWith = (days: ScorecardDay[]): void => {
      render(<HomeV2 loadEnv={async () => env} loadScorecard={async () => days} priority={{ repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }} askWhy={async () => ({ threadId: 't' })} loadAttention={async () => []} loadRows={async () => []} envPollMs={3_600_000} storage={store('light')} />)
    }
    const moving = (): HTMLElement => document.getElementById('moving') ?? screen.getByText('MOVING').closest('.v2-p-moving') as HTMLElement
    const colorOf = (el: HTMLElement): string => el.style.color || (el.getAttribute('style') ?? '')

    it('draws "-3 pts" in grey for 86% against 89%', async () => {
      renderWith(slip(86))
      const delta = await within(moving()).findByText('-3 pts')
      expect(colorOf(delta)).toContain('var(--v2-faint)')
      expect(colorOf(delta)).not.toContain('var(--v2-red-text)')
    })
    it('draws the delta in var(--v2-red-text) for 50% against 89%', async () => {
      renderWith(slip(50))
      const delta = await within(moving()).findByText('-39 pts')
      expect(colorOf(delta)).toContain('var(--v2-red-text)')
    })
    it('draws Reverted 0 without var(--v2-red-text)', async () => {
      renderWith(slip(86))
      await within(moving()).findByText('-3 pts')
      const count = within(moving()).getByText('Reverted').nextElementSibling as HTMLElement
      expect(count.textContent).toBe('0')
      expect(colorOf(count)).not.toContain('var(--v2-red-text)')
    })
    it('draws Reverted 1 with var(--v2-red-text) when one revert landed today', async () => {
      renderWith([...slip(86), day('merge-reverted', TODAY, 1, 1)])
      await within(moving()).findByText('-3 pts')
      const count = within(moving()).getByText('Reverted').nextElementSibling as HTMLElement
      expect(count.textContent).toBe('1')
      expect(colorOf(count)).toContain('var(--v2-red-text)')
    })
  })
})

describe('Capacity account labels', () => {
  it('drops the word account and a lone trailing 1', () => {
    expect(poolLabels(['Team account 1', 'Team account 2', 'Ultra account 1'])).toEqual(['TEAM 1', 'TEAM 2', 'ULTRA'])
    expect(poolLabels(['Team 1', 'Team 2', 'Ultra'])).toEqual(['TEAM 1', 'TEAM 2', 'ULTRA'])
    expect(poolLabels(['Solo ACCOUNT'])).toEqual(['SOLO'])
  })
})

// docketship#5085: the banner matches no global `header` rule, and the page ground under the root follows the chosen mode.
const renderHome = (storage?: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }): void => {
  render(<HomeV2 loadEnv={async () => env} priority={{ repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }} askWhy={async () => ({ threadId: 't' })} loadAttention={async () => []} loadRows={async () => []} envPollMs={3_600_000} storage={storage} />)
}
const store = (choice: string): { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } => ({ getItem: () => choice, setItem: () => undefined, removeItem: () => undefined })

describe('v2 banner is not a header element', () => {
  it('is a div with role banner that header.css does not match', () => {
    const style = document.createElement('style')
    style.textContent = `${readFileSync('src/page/header.css', 'utf8')}\n${readFileSync('src/page/v2/home-v2.css', 'utf8')}`
    document.head.appendChild(style)
    renderHome()
    const root = screen.getByTestId('v2-root')
    expect(root.querySelector('header')).toBeNull()
    expect(root.querySelector('footer')).toBeNull()
    const banner = root.querySelector('[role="banner"]') as HTMLElement
    expect(banner.tagName).toBe('DIV')
    const css = getComputedStyle(banner)
    expect(css.backgroundColor).not.toContain('var(')
    expect(['', 'transparent', 'rgba(0, 0, 0, 0)']).toContain(css.backgroundColor)
    expect(css.display).toBe('flex')
    expect(css.borderBottomStyle === '' || css.borderBottomStyle === 'none').toBe(true)
    expect(['', '0', '0px']).toContain(css.paddingTop)
    style.remove()
  })
})

describe('v2 page ground', () => {
  const prefers = (dark: boolean): void => {
    window.matchMedia = ((q: string) => ({ matches: dark && q.includes('dark'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia
  }
  const grounds = (): string[] => [getComputedStyle(document.documentElement).backgroundColor, getComputedStyle(document.body).backgroundColor]
  beforeEach(() => { document.documentElement.removeAttribute('style'); document.body.removeAttribute('style') })
  const SAGE = 'rgb(231, 237, 227)'
  const FOREST = 'rgb(19, 25, 21)'
  it.each([
    ['light', false, SAGE],
    ['dark', false, FOREST],
    ['system', false, SAGE],
    ['system', true, FOREST],
  ] as const)('%s (prefers dark: %s) paints html and body %s', (choice, dark, want) => {
    prefers(dark)
    renderHome(store(choice))
    expect(grounds()).toEqual([want, want])
  })
  it('restores html and body when the home unmounts', () => {
    prefers(false)
    renderHome(store('light'))
    cleanup()
    expect(document.documentElement.style.background).toBe('')
    expect(document.body.style.background).toBe('')
  })
})
