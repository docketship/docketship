// @vitest-environment jsdom
// The /v2 home's hover and click findings (the owner, 2026-12-02): every number with a tooltip shows the help cursor, Moving's tooltips name the row's own counts,
// a Finishing row opens its epic and its NEEDS tag opens the waiting story, and By repo's numbers carry tooltips.
import { readFileSync } from 'node:fs'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { EnvView } from '../../packages/hub/src/env-service.ts'
import { HomeV2, movingTableOf } from '../../src/page/v2/home-v2.js'
import { finishingView, movingRows } from '../../src/page/v2/model.js'
import type { OrderView } from '../../src/page/priority-types.js'
import './../helpers/test-owner.js'

afterEach(cleanup)

const chip = (id: 'merges' | 'stories' | 'epics', today: number, normal: number) => ({ id, label: id, today, normal, day: '2026-12-01', show: true, text: '', tone: 'ink' }) as unknown as EnvView['chips'][number]

const env: EnvView = {
  owner: { login: 'example-owner', name: 'Jane Doe' },
  machines: [{ machine: 'HOST-A.local', state: 'ok', loadOne: 1, maxLoad: 12, cores: 4, loadPerCore: 0.2, cpuBusy: 0.5, freeMemoryPct: 40, slots: { total: 4, busy: 1, reserved: 0, waiting: 2 } }],
  machinesDown: [], reserveSlots: 0, chips: [chip('merges', 39, 35), chip('stories', 12, 17), chip('epics', 1, 0)], ci: [], releases: [], develop: [],
  series: { days: [], repos: [] },
  workLeft: { days: 9, estimate: false, addEpicBy: null, epics: [], repos: [{ repo: 'o/alpha', days: 9, addEpicBy: null, open: 18, perDay: 2, donePct: 50 }] },
}

const order: OrderView & { closing: unknown[] } = {
  order: { version: 1, epics: [] } as unknown as OrderView['order'],
  epics: { 'o/alpha#10': { number: 10, title: 'EPIC: Ship the thing', url: 'https://github.com/o/alpha/issues/10', phase: null, closed: [] } },
  stories: { 'o/alpha#11': { number: 11, title: 'Last story', url: 'https://github.com/o/alpha/issues/11', labels: [], epic: 'o/alpha#10', blockedBy: [], state: 'ready' as OrderView['stories'][string]['state'], note: null } },
  cycles: [],
  closing: [{ epic: 'o/alpha#10', percent: 92, stories: [{ story: 'o/alpha#11', blocker: { kind: 'question' } }] }],
}

describe('Moving tooltips name the row\'s own numbers', () => {
  it('states today\'s count, the day, the normal and the multiple', () => {
    const rows = movingTableOf(movingRows(env), null, false)
    const prs = rows.find((r) => r.key === 'merges')
    expect(prs?.title).toContain('39 PRs merged so far on Dec 1')
    expect(prs?.title).toContain('normal is 35 by this time of day')
    expect(prs?.title).toContain('1.1× normal')
    const stories = rows.find((r) => r.key === 'stories')
    expect(stories?.title).toContain('12 stories closed so far on Dec 1')
    expect(stories?.title).toContain('0.7× normal')
    expect(rows.find((r) => r.key === 'epics')?.title).toContain('no normal yet')
  })
})

describe('Moving title names the day its rows cover (docketship#5327)', () => {
  it('names the UTC day and the same-time-of-day normal in the heading tooltip', async () => {
    wide()
    renderHome()
    const heading = await screen.findByText('TODAY VS 14-DAY NORMAL')
    expect(heading.title).toContain('Dec 1')
    expect(heading.title).toContain('UTC')
    expect(heading.title).toContain('same time of day')
    expect(getComputedStyle(heading).cursor).toBe('help')
  })
})

describe('Finishing links', () => {
  it('carries the epic url and the waiting story url', () => {
    expect(finishingView([order])[0]).toMatchObject({ url: 'https://github.com/o/alpha/issues/10', needsOwner: { story: 'o/alpha#11', url: 'https://github.com/o/alpha/issues/11' } })
  })
})

const renderHome = (): void => {
  const style = document.createElement('style')
  style.textContent = readFileSync('src/page/v2/home-v2.css', 'utf8')
  document.head.appendChild(style)
  render(<HomeV2 loadEnv={async () => env} priority={{ repos: async () => ['o/alpha'], load: async () => order, save: async () => order }} askWhy={async () => ({ threadId: 't' })} loadAttention={async () => []} loadRows={async () => []} envPollMs={3_600_000} storage={{ getItem: () => 'light', setItem: () => undefined }} />)
}

// An earlier file in the same worker can leave the shared window 390 wide (isolate: false); a case that reads the wide layout sets 1440 first.
const wide = (): void => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
}

describe('rendered home', () => {
  it('opens the epic from a Finishing row and the story from its NEEDS tag', async () => {
    wide()
    renderHome()
    const epic = await screen.findByRole('link', { name: /Ship the thing/ })
    expect(epic.getAttribute('href')).toBe('https://github.com/o/alpha/issues/10')
    expect(screen.getByRole('link', { name: /^NEEDS / }).getAttribute('href')).toBe('/needs?key=story%3Ao%2Falpha%2311')
  })
  // docketship#5146: priority-view.test.tsx sets a 390 window in beforeEach, and the components project shares one window across files
  // (isolate: false). The phone band's By repo cards keep the closed-per-day title in a collapsed card, so the next case failed on CI.
  it('leaves the window 390 wide, as an earlier file in the same worker can', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    expect(window.innerWidth).toBe(390)
  })
  it('gives By repo\'s open, closed per day and days left a tooltip with the row\'s values', async () => {
    renderHome()
    await waitFor(() => expect(screen.getByTitle(/18 open stories in alpha/)).toBeTruthy())
    expect(screen.getByTitle(/alpha closed 2 stories a day/)).toBeTruthy()
    expect(screen.getByTitle(/About 9 days of work left in alpha/)).toBeTruthy()
  })
  it('gives Fleet\'s busy count a tooltip', async () => {
    renderHome()
    await waitFor(() => expect(screen.getByTitle(/1 of 4 thread slots busy/)).toBeTruthy())
  })
  it('draws one amber square per parked thread under the slot strip (option A, 2026-12-02)', async () => {
    renderHome()
    const strip = await screen.findByTestId('v2-parked-strip')
    expect(strip.querySelectorAll('[data-parked-square]').length).toBe(2)
    expect(strip.textContent).toContain('2 PARKED')
    expect(strip.title).toMatch(/2 threads stopped on a question/)
  })
  it('shows the help cursor on every element with a tooltip that is not a link or button', async () => {
    wide()
    renderHome()
    await screen.findByRole('link', { name: /Ship the thing/ })
    const tipped = [...screen.getByTestId('v2-root').querySelectorAll<HTMLElement>('[title]')].filter((el) => el.title !== '' && el.closest('a, button, [role="button"], .v2-st') === null)
    expect(tipped.length).toBeGreaterThan(5)
    const plain = tipped.filter((el) => getComputedStyle(el).cursor !== 'help')
    expect(plain.map((el) => el.title.slice(0, 40))).toEqual([])
  })
})
