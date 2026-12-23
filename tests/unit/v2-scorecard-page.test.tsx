// @vitest-environment jsdom
// docketship v2 Scorecard (reqts/v2-subpages.md S3): /v2/scorecard?repo= reads the same hub scorecard as /scorecard. The cards run worst-versus-normal first; with no repo the page offers a repo picker; the Recurring card folds; the events list folds.
import { onlyReposOn } from '../helpers/repo-switches.js'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ScorecardDay, ScorecardEvent } from '../../src/core/scorecard.js'
import type { RecurringView } from '../../src/page/recurring-card.js'
import { navHref } from '../../src/page/v2/frame.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { ScorecardV2, type ScorecardV2Props } from '../../src/page/v2/scorecard-v2.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { loadAttention } from '../helpers/v2-hidden-needs.js'
import { expectMoreMenuHoldsTheme } from '../helpers/v2-more-menu.js'

afterEach(cleanup)

const REPO = 'acme/app'
const NOW = new Date('2026-12-02T12:00:00Z')
const H = 3_600_000
const row = (day: string, metric: ScorecardDay['metric'], hits: number, total: number, sumMs = 0, repo = REPO): ScorecardDay => ({ repo, day, metric, hits, total, sumMs })
const event = (number: number, over: Partial<ScorecardEvent> = {}): ScorecardEvent => ({
  repo: REPO, day: '2026-12-02', metric: 'answer-time', number, title: `PR ${number}`, detail: `${number} min`, hit: null, sumMs: 0, url: `https://github.com/${REPO}/pull/${number}`, ...over,
})

/** Answer time is 5x its normal (slipping); the merge rate is a little under its normal; the fix rate and the revert count are better than theirs. */
const ROWS: ScorecardDay[] = [
  row('2026-11-20', 'answer-time', 0, 20, 20 * 10 * H), row('2026-12-02', 'answer-time', 0, 10, 10 * 50 * H),
  row('2026-11-20', 'hands-off-merge', 96, 100), row('2026-12-02', 'hands-off-merge', 15, 16),
  row('2026-11-20', 'fix-first-try', 13, 20), row('2026-12-02', 'fix-first-try', 5, 5),
  row('2026-11-20', 'merge-reverted', 1, 100), row('2026-12-02', 'merge-reverted', 0, 16),
]
const EVENTS = Array.from({ length: 6 }, (_, i) => event(100 + i))

const RECURRING: RecurringView = { repo: REPO, entries: [{ id: 'weekly-lessons', cron: '0 9 * * 1', title: 'Weekly lessons', nextDue: '2026-12-07T09:00:00.000Z', last: { kind: 'filed', dueAt: '2026-11-30T09:00:00.000Z', issue: 77 } }] }

function mount(over: Partial<ScorecardV2Props> = {}) {
  const props: ScorecardV2Props = {
    repo: REPO,
    load: vi.fn(async () => ({ rows: ROWS, events: EVENTS })),
    loadAll: vi.fn(async () => ROWS),
    loadRecurring: vi.fn(async () => RECURRING),
    repos: vi.fn(async () => [REPO, 'acme/other', 'acme/quiet']),
    askWhy: vi.fn(async () => ({ threadId: 'thread-1' })),
    storage: memoryStorage(),
    now: () => NOW,
    ...over,
  }
  return { props, ...render(<ScorecardV2 {...props} />) }
}

const cards = (): HTMLElement[] => screen.getAllByTestId('v2-scorecard-card')

describe('ScorecardV2 with a repo', () => {
  it('orders the cards by how much worse than normal they run, worst first', async () => {
    mount()
    await screen.findAllByTestId('v2-scorecard-card')
    expect(cards().map((c) => c.getAttribute('data-metric'))).toEqual(['answer-time', 'hands-off-merge', 'fix-first-try', 'merge-reverted'])
    expect(cards()[0]!.textContent).toContain('50.0 h')
    expect(cards()[0]!.textContent).toContain('10 ANSWERED · 5.0× NORMAL')
    expect(cards()[0]!.textContent).toContain('Normal over 14 days: 10.0 h.')
  })

  it('words the status line with the worse and the better counts', async () => {
    mount()
    await screen.findAllByTestId('v2-scorecard-card')
    expect(screen.getByRole('status').textContent).toBe('SCORECARDacme/app · last 14 days to Dec 2 · 1 of 4 worse than normal: Question to answer · 2 better')
  })

  it('gives every bar the day and its numbers, and lists the events behind a bar the owner picks', async () => {
    mount()
    await screen.findAllByTestId('v2-scorecard-card')
    const bars = within(cards()[0]!).getAllByRole('button', { name: /Dec 2/ })
    expect(bars[0]!.getAttribute('aria-label')).toBe('Dec 2: 50.0 h, 10 answered')
    expect(screen.getByRole('region', { name: 'Events behind' }).textContent).toContain('EVENTS BEHIND TODAY\'S ANSWER NUMBER')
    fireEvent.click(within(cards()[2]!).getAllByRole('button', { name: /Dec 2/ })[0]!)
    expect(screen.getByRole('region', { name: 'Events behind' }).textContent).toContain('EVENTS BEHIND TODAY\'S FIX NUMBER')
  })

  it('shows 4 events first, N MORE after the fold, and SHOW FEWER to fold again', async () => {
    mount()
    await screen.findByText('#105 PR 105')
    expect(screen.getAllByTestId('v2-scorecard-event')).toHaveLength(4)
    fireEvent.click(screen.getByRole('button', { name: /2 MORE/ }))
    expect(screen.getAllByTestId('v2-scorecard-event')).toHaveLength(6)
    expect(screen.getAllByTestId('v2-scorecard-event')[0]!.getAttribute('href')).toBe('https://github.com/acme/app/pull/105')
    fireEvent.click(screen.getByRole('button', { name: /SHOW FEWER/ }))
    expect(screen.getAllByTestId('v2-scorecard-event')).toHaveLength(4)
  })

  it('folds the Recurring card', async () => {
    mount()
    const recurring = await screen.findByRole('region', { name: 'Recurring' })
    expect(within(recurring).getByText('weekly-lessons')).toBeTruthy()
    expect(within(recurring).getByText('Mon 2026-12-07 09:00')).toBeTruthy()
    expect(within(recurring).getByRole('link', { name: 'filed #77' }).getAttribute('href')).toBe('https://github.com/acme/app/issues/77')
    fireEvent.click(within(recurring).getByRole('button', { name: /Recurring/ }))
    expect(within(recurring).queryByText('weekly-lessons')).toBeNull()
    fireEvent.click(within(recurring).getByRole('button', { name: /Recurring/ }))
    expect(within(recurring).getByText('weekly-lessons')).toBeTruthy()
  })

  it('remembers a folded Recurring card for the viewer across a reload (#5473)', async () => {
    const storage = memoryStorage()
    mount({ storage })
    const first = await screen.findByRole('region', { name: 'Recurring' })
    fireEvent.click(within(first).getByRole('button', { name: /Recurring/ }))
    cleanup()
    mount({ storage })
    const again = await screen.findByRole('region', { name: 'Recurring' })
    expect(within(again).queryByText('weekly-lessons')).toBeNull()
    expect(within(again).getByRole('button', { name: /Recurring/ }).getAttribute('aria-expanded')).toBe('false')
  })

  it('draws no Recurring card for a repo with no entries, and says so when the repo has no events', async () => {
    mount({ loadRecurring: vi.fn(async () => ({ repo: REPO, entries: [] })), load: vi.fn(async () => ({ rows: [], events: [] })) })
    expect(await screen.findByText('No scorecard events for this repo in the last 14 days.')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Recurring' })).toBeNull()
  })

  describe('for an address with no events', () => {
    const none = () => vi.fn(async () => ({ rows: [], events: [] }))
    const NO_EVENTS = 'No scorecard events for this repo in the last 14 days.'

    it('says the hub does not track a mistyped repo, links the picker, and draws no Recurring card', async () => {
      mount({ repo: 'acme/ap', load: none(), servedRepos: async () => [REPO] })
      const link = await screen.findByRole('link', { name: 'pick a repo' })
      expect(link.getAttribute('href')).toBe('/scorecard')
      expect(link.parentElement?.textContent).toBe('This hub does not track acme/ap. Check the spelling, or pick a repo.')
      expect(screen.getByRole('status').textContent).toContain('acme/ap · not tracked by this hub')
      expect(screen.queryByText(NO_EVENTS)).toBeNull()
      expect(screen.queryByRole('region', { name: 'Recurring' })).toBeNull()
    })

    it('keeps the no-events text for a tracked repo in any case', async () => {
      const servedRepos = vi.fn(async () => ['Acme/App'])
      mount({ load: none(), servedRepos })
      expect(await screen.findByText(NO_EVENTS)).toBeTruthy()
      await waitFor(() => expect(servedRepos).toHaveBeenCalled())
      expect(screen.queryByText(/does not track/)).toBeNull()
    })

    it('keeps the no-events text when the repo list is not read', async () => {
      const servedRepos = vi.fn(async (): Promise<string[]> => { throw new Error('down') })
      mount({ repo: 'acme/ap', load: none(), servedRepos })
      expect(await screen.findByText(NO_EVENTS)).toBeTruthy()
      await waitFor(() => expect(servedRepos).toHaveBeenCalled())
      expect(screen.queryByText(/does not track/)).toBeNull()
    })
  })

  it('shows the hub\'s refusal', async () => {
    mount({ load: vi.fn(async () => { throw new Error('hub said no') }) })
    expect((await screen.findByRole('alert')).textContent).toContain('hub said no')
  })

  it('starts a thread about a card with the card\'s numbers', async () => {
    const { props } = mount()
    await screen.findAllByTestId('v2-scorecard-card')
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the question to answer panel in a new thread' }))
    await waitFor(() => expect(props.askWhy).toHaveBeenCalledTimes(1))
    expect((vi.mocked(props.askWhy).mock.calls[0] as unknown as [string])[0]).toContain('50.0 h')
  })

  it('links the repo strip to the other repos\' scorecards', async () => {
    mount()
    const strip = await screen.findByRole('navigation', { name: 'Repos' })
    expect(within(strip).getByRole('link', { name: 'other' }).getAttribute('href')).toBe('/scorecard?repo=acme%2Fother')
    expect(within(strip).getByRole('link', { name: REPO }).getAttribute('aria-current')).toBe('page')
  })
})

describe('ScorecardV2 with no repo', () => {
  it('offers a repo picker instead of an error, repos worth a look first', async () => {
    const rows = [...ROWS, row('2026-12-02', 'hands-off-merge', 3, 3, 0, 'acme/other')]
    mount({ repo: null, loadAll: vi.fn(async () => rows) })
    const picker = await screen.findByRole('region', { name: 'Which repo?' })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('SCORECARDPick a repo to see its last 14 days')
    const links = within(picker).getAllByRole('link')
    expect(links.map((l) => l.getAttribute('data-repo'))).toEqual([REPO, 'acme/other', 'acme/quiet'])
    expect(links[0]!.getAttribute('href')).toBe('/scorecard?repo=acme%2Fapp')
    expect(links[0]!.textContent).toContain('Question to answer is 5.0× normal')
    expect(links[1]!.textContent).toContain('Too few events to score')
    expect(links[2]!.textContent).toContain('No merges in 14 days')
  })
})

describe('ScorecardV2 after a failed read', () => {
  it('hides the no-events sentence under the error and offers Retry reading scorecard, which reads again', async () => {
    const loadAll = vi.fn<ScorecardV2Props['loadAll']>().mockRejectedValueOnce(new Error('hub said no')).mockResolvedValue(ROWS)
    mount({ repo: null, loadAll })
    expect((await screen.findByRole('alert')).textContent).toContain('hub said no')
    expect(screen.queryByText('No repo has scorecard events yet.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry reading scorecard' }))
    const picker = await screen.findByRole('region', { name: 'Which repo?' })
    await waitFor(() => expect(within(picker).getAllByRole('link').length).toBeGreaterThan(0))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(loadAll).toHaveBeenCalledTimes(2)
  })

  it('offers Retry reading scorecard for a repo whose read failed', async () => {
    const load = vi.fn<ScorecardV2Props['load']>().mockRejectedValueOnce(new Error('hub said no')).mockResolvedValue({ rows: ROWS, events: EVENTS })
    mount({ load })
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Retry reading scorecard' }))
    expect((await screen.findAllByTestId('v2-scorecard-card')).length).toBeGreaterThan(0)
  })
})

describe('ScorecardV2 picker and the repo filter', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  // docketship#5467: Scorecard narrows its lines by the filter, so its header keeps the working repo filter and shows no scope note.
  it('keeps the repo filter in the header and shows no scope note', async () => {
    mount({ repo: null })
    await screen.findByRole('region', { name: 'Which repo?' })
    expect(screen.getAllByRole('button', { name: /^Repos:/ }).length).toBeGreaterThan(0)
    expect(screen.queryByTestId('v2-repo-scope')).toBeNull()
  })

  it('words its footer with the /scorecard path, not the retired /v2 one', async () => {
    mount({ repo: null })
    const picker = await screen.findByRole('region', { name: 'Which repo?' })
    expect(picker.textContent).toContain('/scorecard?repo=owner/name')
    expect(picker.textContent).not.toContain('/V2/')
    expect(picker.textContent).not.toContain('/v2/')
  })

  it('lists only the repos that are on and says how many are off', async () => {
    history.replaceState(null, '', '/scorecard')
    onlyReposOn('acme/app')
    mount({ repo: null })
    const picker = await screen.findByRole('region', { name: 'Which repo?' })
    await waitFor(() => expect(within(picker).getAllByRole('link').map((l) => l.getAttribute('data-repo'))).toEqual([REPO]))
    expect(within(picker).getByText('2 repos are off.')).toBeTruthy()
  })

  it('prints no hidden-repos line when the filter shows every repo', async () => {
    mount({ repo: null })
    const picker = await screen.findByRole('region', { name: 'Which repo?' })
    await waitFor(() => expect(within(picker).getAllByRole('link')).toHaveLength(3))
    expect(picker.textContent).not.toContain('hidden by the repo filter')
  })
})

describe('the Scorecard in the nav', () => {
  it('links to /scorecard once built', () => {
    expect(navHref('scorecard')).toBe('/scorecard')
  })
})

describe('ScorecardV2 MORE menu', () => {
  it('puts the page links in the frame menu, beside the theme switch at its foot', async () => {
    mount()
    expectMoreMenuHoldsTheme('Docs')
  })
})

describe('ScorecardV2 hidden repos (docketship#5357)', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  it('counts the owner-queue rows of repos the filter hides under the repo filter', async () => {
    history.replaceState(null, '', '/v2/scorecard')
    onlyReposOn('acme/app')
    mount({ loadBuild: async () => null, loadAttention })
    expect((await screen.findByTestId('v2-hidden-needs')).textContent).toBe('1 hidden need you')
  })
})


// docketship#5460: the 5-event floor, case-insensitive repo lookup, bar encoding, the legend and keyboard focus.
const bars = (card: HTMLElement): HTMLElement[] => within(card).getAllByTestId('v2-scorecard-bar')
const cardOf = (metric: string): HTMLElement => cards().find((c) => c.getAttribute('data-metric') === metric)!

describe('ScorecardV2 5-event floor (docketship#5460)', () => {
  /** Today is `1 of 1` for the merge rate (100%, far above its 50% normal) and `0 of 1` for the fix rate; the answer time has 30 events and is slipping. */
  const FLOOR_ROWS: ScorecardDay[] = [
    row('2026-11-20', 'answer-time', 0, 20, 20 * 10 * H), row('2026-12-02', 'answer-time', 0, 30, 30 * 20 * H),
    row('2026-11-20', 'hands-off-merge', 50, 100), row('2026-12-02', 'hands-off-merge', 1, 1),
    row('2026-11-20', 'fix-first-try', 50, 100), row('2026-12-02', 'fix-first-try', 0, 1),
    row('2026-11-20', 'merge-reverted', 1, 100), row('2026-12-02', 'merge-reverted', 0, 1),
  ]

  it('keeps a metric under 5 events plain, uncounted as better, and after the scored ones even when today is 0 of 1', async () => {
    mount({ load: vi.fn(async () => ({ rows: FLOOR_ROWS, events: [] })) })
    await screen.findAllByTestId('v2-scorecard-card')
    expect(cards()[0]!.getAttribute('data-metric')).toBe('answer-time')
    for (const metric of ['hands-off-merge', 'fix-first-try', 'merge-reverted']) {
      const card = cardOf(metric)
      expect(card.textContent).toContain('5 EVENTS NEEDED')
      expect(card.innerHTML).not.toContain('--v2-green-text')
      expect(card.innerHTML).not.toContain('--v2-amber-text')
    }
    expect(screen.getByRole('status').textContent).not.toContain('better')
  })

  it('says 0 of N scored today when every metric is under the floor', async () => {
    const rows = FLOOR_ROWS.map((r) => (r.metric === 'answer-time' && r.day === '2026-12-02' ? { ...r, total: 2, sumMs: 2 * 20 * H } : r))
    mount({ load: vi.fn(async () => ({ rows, events: [] })) })
    await screen.findAllByTestId('v2-scorecard-card')
    const text = screen.getByRole('status').textContent ?? ''
    expect(text).toContain('0 of 4 scored today')
    expect(text).not.toContain('none')
  })
})

describe('ScorecardV2 repo names of any case (docketship#5460)', () => {
  it('draws the full drilldown for rows and events spelled Acme/App', async () => {
    const rows = ROWS.map((r) => ({ ...r, repo: 'Acme/App' }))
    const events = EVENTS.map((e) => ({ ...e, repo: 'Acme/App' }))
    mount({ repo: 'Acme/App', load: vi.fn(async () => ({ rows, events })) })
    expect((await screen.findAllByTestId('v2-scorecard-card')).length).toBe(4)
    expect(bars(cardOf('answer-time'))).toHaveLength(14)
    expect(cardOf('answer-time').textContent).toContain('Normal over 14 days: 10.0 h.')
    expect(screen.getAllByTestId('v2-scorecard-event')).toHaveLength(4)
  })
})

describe('ScorecardV2 picker after a failed loadAll (docketship#5460)', () => {
  it('puts the error and Retry inside the Which repo panel', async () => {
    mount({ repo: null, loadAll: vi.fn(async () => { throw new Error('hub said no') }) })
    const picker = await screen.findByRole('region', { name: 'Which repo?' })
    await waitFor(() => expect(within(picker).getByRole('alert').textContent).toContain('hub said no'))
    expect(within(picker).getByRole('button', { name: 'Retry reading scorecard' })).toBeTruthy()
    expect(picker.textContent).not.toContain('No repo has scorecard events yet.')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })
})

describe('ScorecardV2 chart bars (docketship#5460)', () => {
  const sparse: ScorecardDay[] = [
    row('2026-11-20', 'merge-reverted', 1, 50), row('2026-11-25', 'merge-reverted', 0, 40), row('2026-11-30', 'merge-reverted', 1, 50), row('2026-12-02', 'merge-reverted', 2, 100),
    row('2026-11-20', 'hands-off-merge', 45, 50), row('2026-11-25', 'hands-off-merge', 0, 4), row('2026-12-02', 'hands-off-merge', 9, 10),
    row('2026-11-20', 'answer-time', 0, 20, 20 * 10 * H), row('2026-12-02', 'answer-time', 0, 10, 10 * 5 * H),
  ]
  const rect = (bar: HTMLElement): SVGRectElement => bar.querySelector('rect:not(.v2-sc-hit):not(.v2-sc-ring):not(.v2-sc-sel)') as SVGRectElement

  it('draws a no-event day differently from a 0% day', async () => {
    mount({ load: vi.fn(async () => ({ rows: sparse, events: [] })) })
    await screen.findAllByTestId('v2-scorecard-card')
    const merge = bars(cardOf('hands-off-merge'))
    const none = merge.find((b) => b.getAttribute('data-day') === '2026-11-26')!
    const zero = merge.find((b) => b.getAttribute('data-day') === '2026-11-25')!
    expect(none.getAttribute('data-kind')).toBe('empty')
    expect(zero.getAttribute('data-kind')).toBe('value')
    expect(rect(none).getAttribute('fill')).toBe('none')
    expect(rect(zero).getAttribute('fill')).not.toBe('none')
  })

  it('scales merge-reverted bars so a 1 to 3% revert day is visible, and states the scale', async () => {
    mount({ load: vi.fn(async () => ({ rows: sparse, events: [] })) })
    await screen.findAllByTestId('v2-scorecard-card')
    const revert = bars(cardOf('merge-reverted'))
    const one = revert.find((b) => b.getAttribute('data-day') === '2026-11-30')!
    expect(Number(rect(one).getAttribute('height'))).toBeGreaterThan(10)
    expect(cardOf('merge-reverted').textContent).toContain('SCALE 0 TO 5%')
  })

  it('puts the normal line inside the chart even when the normal is above every bar', async () => {
    const rows = [row('2026-11-20', 'answer-time', 0, 20, 20 * 100 * H), row('2026-12-02', 'answer-time', 0, 10, 10 * 5 * H)]
    mount({ load: vi.fn(async () => ({ rows, events: [] })) })
    await screen.findAllByTestId('v2-scorecard-card')
    const chart = within(cardOf('answer-time')).getByRole('group')
    const line = chart.querySelector('line')!
    expect(Number(line.getAttribute('y1'))).toBeGreaterThanOrEqual(2)
    expect(cardOf('answer-time').textContent).toContain('SCALE 0 TO 100.0 H')
  })
})

describe('ScorecardV2 how to read (docketship#5460)', () => {
  it('claims only what the page renders', async () => {
    mount()
    const how = await screen.findByRole('region', { name: 'How to read' })
    const text = how.textContent ?? ''
    expect(text).not.toContain('Red')
    expect(text).not.toContain('dotted')
    expect(text).not.toContain('An amber bar is a day')
    expect(text).toContain('Only today')
    expect(text).toContain('hollow dashed box')
    expect(text).toContain('arrow keys')
  })
})

describe('ScorecardV2 bar keyboard focus (docketship#5460)', () => {
  it('has one Tab stop per chart, moves it with the arrow keys, and picks with Enter', async () => {
    mount()
    await screen.findAllByTestId('v2-scorecard-card')
    const all = screen.getAllByTestId('v2-scorecard-bar')
    expect(all).toHaveLength(70)
    expect(all.filter((b) => b.getAttribute('tabindex') === '0')).toHaveLength(5)
    const first = bars(cards()[0]!)
    expect(first[13]!.getAttribute('tabindex')).toBe('0')
    first[13]!.focus()
    fireEvent.keyDown(first[13]!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(first[12])
    expect(first[12]!.getAttribute('tabindex')).toBe('0')
    expect(first[13]!.getAttribute('tabindex')).toBe('-1')
    fireEvent.keyDown(first[12]!, { key: 'Home' })
    expect(document.activeElement).toBe(first[0])
    fireEvent.keyDown(first[0]!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(first[0])
    fireEvent.keyDown(first[0]!, { key: 'Enter' })
    expect(first[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(all.filter((b) => b.getAttribute('tabindex') === '0')).toHaveLength(5)
  })

  it('shows a focus ring and marks the selected bar apart from today', async () => {
    mount()
    await screen.findAllByTestId('v2-scorecard-card')
    const first = bars(cards()[0]!)
    expect(first[13]!.querySelector('.v2-sc-ring')).toBeTruthy()
    expect(first[13]!.querySelector('.v2-sc-sel')).toBeTruthy()
    fireEvent.click(first[5]!)
    expect(first[5]!.querySelector('.v2-sc-sel')).toBeTruthy()
    expect(first[13]!.querySelector('.v2-sc-sel')).toBeNull()
    expect(first[13]!.getAttribute('data-today')).toBe('true')
  })

  it('scrolls the events card into view on a phone when a bar is tapped', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    window.matchMedia = vi.fn((query: string) => ({ matches: query.includes('719'), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
    mount()
    await screen.findAllByTestId('v2-scorecard-card')
    fireEvent.click(bars(cards()[1]!)[3]!)
    expect(scroll).toHaveBeenCalledTimes(1)
    fireEvent.click(within(screen.getByRole('region', { name: 'Events behind' })).getAllByTestId('v2-scorecard-bar')[2]!)
    expect(scroll).toHaveBeenCalledTimes(1)
  })

  it('does not scroll on a wide screen', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    window.matchMedia = vi.fn((query: string) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
    mount()
    await screen.findAllByTestId('v2-scorecard-card')
    fireEvent.click(bars(cards()[1]!)[3]!)
    expect(scroll).not.toHaveBeenCalled()
  })
})

describe('ScorecardV2 Recurring skipped entry (docketship#5460)', () => {
  it('prints skipped alone when the run has no error text', async () => {
    const recurring: RecurringView = { repo: REPO, entries: [{ id: 'weekly', cron: '0 9 * * 1', title: 'Weekly', nextDue: null, last: { kind: 'skipped', dueAt: '2026-11-30T09:00:00.000Z' } }] }
    mount({ loadRecurring: vi.fn(async () => recurring) })
    const region = await screen.findByRole('region', { name: 'Recurring' })
    expect(within(region).getByText('skipped')).toBeTruthy()
    expect(region.textContent).not.toContain('skipped:')
  })
})

// docketship#5472 (interface rule 4): first paint draws the panels the answer fills, as skeleton blocks.
describe('ScorecardV2 skeletons (docketship#5472)', () => {
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined)

  it('draws the three metric cards and the events card as skeleton panels while a repo\'s read hangs', () => {
    forgetReads()
    mount({ load: vi.fn(never) as ScorecardV2Props['load'] })
    const loading = screen.getAllByTestId('v2-scorecard-loading')
    expect(loading.length).toBe(4)
    for (const panel of loading) {
      expect(within(panel).getByTestId('v2-skeleton')).toBeTruthy()
      expect(panel.getAttribute('aria-busy')).toBe('true')
    }
    expect(screen.queryByTestId('v2-scorecard-card')).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('draws the picker as skeleton rows of the picker\'s own height while the all-repos read hangs', () => {
    forgetReads()
    mount({ repo: null, loadAll: vi.fn(never) as ScorecardV2Props['loadAll'] })
    const picker = screen.getByRole('region', { name: 'Which repo?' })
    expect(within(picker).getByTestId('v2-skeleton')).toBeTruthy()
    expect(picker.getAttribute('aria-busy')).toBe('true')
  })

  it('replaces the skeleton panels with the cards when the read answers', async () => {
    forgetReads()
    mount()
    await waitFor(() => expect(cards().length).toBeGreaterThan(0))
    expect(screen.queryByTestId('v2-scorecard-loading')).toBeNull()
  })

  it('draws no skeleton once a read has failed', async () => {
    forgetReads()
    mount({ load: vi.fn(async () => { throw new Error('scorecard down') }) as ScorecardV2Props['load'] })
    await screen.findByText(/scorecard down/)
    expect(screen.queryByTestId('v2-scorecard-loading')).toBeNull()
  })
})
