// @vitest-environment jsdom
// The /v2 pages share one document: a nav click between HOME, ROWS, PRIORITY and STATS swaps the page in place and changes the address with
// `history.pushState`, so the document is not torn down and `/page.js` does not load again.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnvView } from '../../packages/hub/src/env-service.js'
import type { PageApi } from '../../src/page/page-state.js'
import { navHref } from '../../src/page/v2/frame.js'
import { v2NavTarget, v2PageAt, V2App } from '../../src/page/v2/router.js'
import { fakeSettingsApi } from '../helpers/settings-api.js'
import { makeHealth, makeRow, needs } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { saveCachedPayload } from '../../src/page/payload-cache.js'
import './../helpers/test-owner.js'

const ENV: EnvView = {
  owner: { login: 'example-owner', name: 'Jane Doe' },
  machines: [], machinesDown: [], reserveSlots: 0, chips: [], ci: [], releases: [], develop: [],
  series: { days: [], repos: [] },
  workLeft: { days: null, estimate: false, addEpicBy: null, epics: [], repos: [] },
}

const ROWS = [makeRow({ n: 1, state: needs('answer') })]

const priorityApi = () => ({
  repos: vi.fn(async () => [] as string[]),
  load: vi.fn(async () => { throw new Error('no repo') }),
  save: vi.fn(async () => { throw new Error('no repo') }),
})

const scorecardLoad = vi.fn(async (_repo: string) => ({ rows: [], events: [] }))

function mount(path = '/', loadRows: PageApi['loadRows'] = vi.fn(async () => ({ rows: ROWS, health: makeHealth() }))) {
  history.replaceState(null, '', path)
  const api = {
    loadRows,
    connectRows: vi.fn(() => () => undefined),
    act: vi.fn(async () => ({ ok: true, status: 200, result: null })),
    refresh: vi.fn(async () => undefined),
    loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: [], defaults: { modelSelection: null, runtimeMode: null } })),
    loadPrefs: vi.fn(async () => ({})),
    savePref: vi.fn(async () => undefined),
  } as unknown as PageApi
  const priority = priorityApi()
  const storage = memoryStorage()
  const askWhy = vi.fn(async () => ({ threadId: 'thread-1' }))
  render(
    <V2App
      home={{ loadEnv: async () => ENV, priority: priority as never, askWhy, loadAttention: async () => [], envPollMs: 3_600_000, storage }}
      rows={{ api }}
      priority={priority as never}
      stats={{ api: { stats: vi.fn(async (since: string | null) => ({ since, rows: [] })) } }}
      lessons={{ api: { list: vi.fn(async () => []), accept: vi.fn(async () => undefined), retire: vi.fn(async () => undefined) } }}
      mergeLane={{ api: { load: vi.fn(async () => []), pause: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } }}
      scorecard={{ load: scorecardLoad, loadAll: async () => [], repos: async () => [] }}
      needs={{ priority: priority as never, act: vi.fn(async () => ({ ok: true })), loadAttention: async () => [], loadCleared: async () => [] }}
      settings={{ api: fakeSettingsApi() }}
    />,
  )
  return { api, priority }
}

/** The page the header marks current. */
const currentPage = (): string | null => screen.getByRole('navigation', { name: 'Pages' }).querySelector('[aria-current="page"]')?.textContent ?? null

const navLink = (name: string): HTMLElement => within(screen.getByRole('navigation', { name: 'Pages' })).getByRole('link', { name })

beforeEach(() => {
  localStorage.clear()
})
afterEach(cleanup)

describe('the page a path names', () => {
  const PAGES = ['rows', 'priority', 'stats', 'setup', 'lessons', 'merge-lane', 'scorecard', 'needs', 'settings'] as const
  it('names the home at / and at the /v2 alias', () => {
    for (const path of ['/', '/v2', '/v2/']) expect(v2PageAt(path)).toBe('home')
  })
  it.each(PAGES)('names %s at its plain path and at its /v2 alias', (page) => {
    expect(v2PageAt(`/${page}`)).toBe(page)
    expect(v2PageAt(`/v2/${page}`)).toBe(page)
  })
  it.each(['/elsewhere', '/docs', '/api/docs', '/v2/elsewhere'])('%s is not a page', (path) => {
    expect(v2PageAt(path)).toBeNull()
  })
})

describe('a nav click keeps the document', () => {
  it('opens Rows in place and changes the address', async () => {
    mount('/')
    expect(currentPage()).toBe('HOME')
    fireEvent.click(navLink('ROWS'))
    await waitFor(() => expect(currentPage()).toBe('ROWS'))
    expect(location.pathname).toBe('/rows')
    expect(screen.getByRole('region', { name: 'Rows' })).toBeTruthy()
  })

  // Review of #5378: Clear repo changed the address to /needs, but the page kept its first read of the query and still showed one repo.
  it('drops the Needs repo scope when Clear repo is clicked', async () => {
    mount('/needs?repo=acme/app')
    const clear = await screen.findByText('Clear repo')
    fireEvent.click(clear)
    await waitFor(() => expect(location.search).toBe(''))
    await waitFor(() => expect(screen.queryByText('Clear repo')).toBeNull())
  })

  it('opens Priority in place, then Home again', async () => {
    mount('/')
    fireEvent.click(navLink('PRIORITY'))
    await waitFor(() => expect(currentPage()).toBe('PRIORITY'))
    expect(location.pathname).toBe('/priority')
    expect(screen.getByRole('tablist', { name: 'Repos' })).toBeTruthy()
    fireEvent.click(navLink('HOME'))
    await waitFor(() => expect(currentPage()).toBe('HOME'))
    expect(location.pathname).toBe('/')
  })

  it('opens Stats in place via MORE and changes the address (docketship#5082)', async () => {
    mount('/')
    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'MORE' }))
    fireEvent.click(within(screen.getByRole('banner')).getByRole('link', { name: 'Stats' }))
    await waitFor(() => expect(location.pathname).toBe('/stats'))
    expect(within(screen.getByRole('banner')).getByRole('button', { name: 'MORE · STATS' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Steps' })).toBeTruthy()
  })

  it('renders the Setup page at /setup, and says so when the shell names no hub (reqts/v2-setup.md)', async () => {
    mount('/setup')
    expect((await screen.findByRole('alert')).textContent).toContain('names no hub')
  })

  it('names an unknown path and links Home instead of showing Home there', async () => {
    mount('/no-such-page')
    expect(await screen.findByText('No page at /no-such-page')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Home' }).getAttribute('href')).toBe('/')
  })

  it('links Home beside the no-hub setup message', async () => {
    mount('/setup')
    const alert = await screen.findByRole('alert')
    expect(within(alert.parentElement as HTMLElement).getByRole('link', { name: 'Home' }).getAttribute('href')).toBe('/')
  })

  it('opens Lessons from a link in the document and keeps the document (docketship#5082)', async () => {
    mount('/stats')
    expect(navHref('lessons')).toBe('/lessons')
    expect(v2NavTarget(clickOn('/lessons'))).toBe('/lessons')
    const link = document.createElement('a')
    link.href = '/lessons'
    document.body.appendChild(link)
    fireEvent.click(link)
    await waitFor(() => expect(location.pathname).toBe('/lessons'))
    expect(await screen.findByRole('region', { name: 'Lessons' })).toBeTruthy()

    link.remove()
  })

  it('renders the Merge lane page at its own path, reached by a link to /merge-lane (docketship#5082)', async () => {
    mount('/')
    const link = document.createElement('a')
    link.href = '/merge-lane'
    document.body.appendChild(link)
    fireEvent.click(link)
    await waitFor(() => expect(location.pathname).toBe('/merge-lane'))
    expect(await screen.findByRole('region', { name: 'How the lane works' })).toBeTruthy()
    link.remove()
  })

  it('opens the Scorecard for the repo in the address, and the repo picker without one', async () => {
    scorecardLoad.mockClear()
    mount('/scorecard?repo=acme/app')
    await waitFor(() => expect(scorecardLoad).toHaveBeenCalledWith('acme/app'))
    expect(await screen.findByText('No scorecard events for this repo in the last 14 days.')).toBeTruthy()
    cleanup()
    mount('/scorecard')
    expect(await screen.findByRole('region', { name: 'Which repo?' })).toBeTruthy()
  })

  it('serves the Needs page at its address (docketship#5082)', async () => {
    mount('/needs')
    expect(await screen.findByText(/NOTHING NEEDS YOU/)).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Buckets' })).toBeTruthy()
  })

  it('opens Settings from its address, with MORE marked as the current page', async () => {
    mount('/settings')
    expect(await screen.findByRole('region', { name: 'Thread limits' })).toBeTruthy()
    expect(screen.getByRole('navigation', { name: 'Pages' }).textContent).toContain('MORE · SETTINGS')
  })

  it('returns to the previous page on Back', async () => {
    mount('/')
    fireEvent.click(navLink('ROWS'))
    await waitFor(() => expect(currentPage()).toBe('ROWS'))
    history.back()
    await waitFor(() => expect(location.pathname).toBe('/'))
    await waitFor(() => expect(currentPage()).toBe('HOME'))
  })

  it('leaves a click on the page already shown at one history entry', async () => {
    mount('/')
    const before = history.length
    fireEvent.click(navLink('HOME'))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(currentPage()).toBe('HOME')
    expect(history.length).toBe(before)
  })

  it('leaves a modified click to the browser', async () => {
    mount('/')
    const push = vi.spyOn(history, 'pushState')
    try {
      expect(v2NavTarget(clickOn('/rows', { metaKey: true }))).toBeNull()
      expect(push).not.toHaveBeenCalled()
      expect(location.pathname).toBe('/')
      expect(currentPage()).toBe('HOME')
    } finally {
      push.mockRestore()
    }
  })
})

/** A real anchor element, so `navAnchor` sees what it sees in a browser. */
function anchorAt(href: string): HTMLAnchorElement {
  const anchor = document.createElement('a')
  anchor.setAttribute('href', href)
  document.body.append(anchor)
  return anchor
}

const clickOn = (href: string, init: MouseEventInit = {}): MouseEvent => {
  const event = new MouseEvent('click', { button: 0, ...init })
  Object.defineProperty(event, 'target', { value: anchorAt(href) })
  return event
}

describe('the links the router takes', () => {
  it('takes a left click on a built /v2 page', () => {
    expect(v2NavTarget(clickOn('/rows'))).toBe('/rows')
    expect(v2NavTarget(clickOn('/priority?repo=o%2Fr'))).toBe('/priority?repo=o%2Fr')
  })

  it('leaves every other page, an external link and a new tab to the browser', () => {
    for (const href of ['/docs', '/api/docs', '/elsewhere', 'https://example.test/rows']) {
      expect(v2NavTarget(clickOn(href))).toBeNull()
    }
    const blank = anchorAt('/rows')
    blank.target = '_blank'
    const event = new MouseEvent('click', { button: 0 })
    Object.defineProperty(event, 'target', { value: blank })
    expect(v2NavTarget(event)).toBeNull()
  })

  it('leaves a middle click and a modified click to the browser', () => {
    expect(v2NavTarget(clickOn('/rows', { button: 1 }))).toBeNull()
    for (const key of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey'] as const) {
      expect(v2NavTarget(clickOn('/rows', { [key]: true }))).toBeNull()
    }
  })
})

describe('RowsRoute while the first rows read has no answer', () => {
  afterEach(() => vi.useRealTimers())

  it('shows Reading rows… at once, then after 20 s says the hub has not answered and offers Reload page', async () => {
    vi.useFakeTimers()
    mount('/rows', () => new Promise<never>(() => undefined))
    expect(screen.getByRole('status').textContent).toContain('Reading rows…')
    expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(screen.getByText('The hub has not answered in 20 s.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeTruthy()
  })
})

// docketship#5472 (interface rule 4): the Rows route paints blocks, not a blank page, before its first read answers; rows the payload cache supplied say so until the live stream replaces them.
describe('RowsRoute skeleton and cached rows (docketship#5472)', () => {
  it('draws skeleton blocks under the status line while the first read hangs and no cache exists', () => {
    mount('/rows', () => new Promise<never>(() => undefined))
    const pending = screen.getByTestId('v2-rows-pending')
    expect(within(pending).getByTestId('v2-skeleton')).toBeTruthy()
    expect(pending.getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('paints cached rows at once with "cached · syncing…" in the status line, and reads no snapshot of its own', async () => {
    saveCachedPayload(localStorage, { rows: ROWS, health: makeHealth() })
    const loadRows = vi.fn(async () => ({ rows: ROWS, health: makeHealth() }))
    mount('/rows', loadRows)
    expect(screen.queryByTestId('v2-rows-pending')).toBeNull()
    expect(screen.getByTestId('v2-read-marker').textContent).toBe('cached · syncing…')
  })

  it('shows no cached mark for rows the first live read supplied', async () => {
    mount('/rows')
    await waitFor(() => expect(screen.getByTestId('v2-status').textContent).toContain('BLOCKED ON YOU'))
    expect(screen.queryByTestId('v2-read-marker')).toBeNull()
  })
})

const anchor = (href: string): HTMLAnchorElement => {
  const link = document.createElement('a')
  link.href = href
  link.textContent = `link to ${href}`
  document.body.appendChild(link)
  return link
}

const MORE_LINKS: ReadonlyArray<readonly [string, string]> = [['Merge lane', '/merge-lane'], ['Stats', '/stats'], ['Scorecard', '/scorecard'], ['Lessons', '/lessons'], ['Nightly review', '/nightly'], ['Settings', '/settings']]
const FRAMED: ReadonlyArray<readonly [string, string, string]> = [
  ['/', 'home', 'docketship'],
  ['/rows', 'rows', 'Rows · docketship'],
  ['/priority', 'priority', 'Priority · docketship'],
  ['/stats', 'stats', 'Stats · docketship'],
  ['/lessons', 'lessons', 'Lessons · docketship'],
  ['/merge-lane', 'merge-lane', 'Merge lane · docketship'],
  ['/scorecard', 'scorecard', 'Scorecard · docketship'],
  ['/needs', 'needs', 'Needs you · docketship'],
  ['/nightly', 'nightly', 'Nightly review · docketship'],
  ['/settings', 'settings', 'Settings · docketship'],
]

describe('every v2 page reaches every other (#5467)', () => {
  it.each(FRAMED)('%s lists Merge lane, Stats, Scorecard, Lessons, Nightly review and Settings in MORE', async (path) => {
    mount(path)
    // The Rows frame is first drawn while its read is pending and is replaced when the rows land, so wait for the page itself.
    if (path === '/rows') await screen.findByRole('region', { name: 'Rows' })
    const more = await screen.findByRole('button', { name: /^MORE/ })
    fireEvent.click(more)
    const panel = within(screen.getByRole('group', { name: 'Theme' }).parentElement?.parentElement as HTMLElement)
    for (const [label, href] of MORE_LINKS) expect(panel.getByRole('link', { name: label }).getAttribute('href')).toBe(href)
  })

  it.each([['/merge-lane', 'Merge lane', 'MORE · MERGE LANE'], ['/stats', 'Stats', 'MORE · STATS'], ['/scorecard', 'Scorecard', 'MORE · SCORECARD'], ['/lessons', 'Lessons', 'MORE · LESSONS'], ['/nightly', 'Nightly review', 'MORE · NIGHTLY REVIEW'], ['/settings', 'Settings', 'MORE · SETTINGS']])('%s marks itself current in the header and in MORE', async (path, label, header) => {
    mount(path)
    const more = await screen.findByRole('button', { name: header })
    fireEvent.click(more)
    const panel = within(screen.getByRole('group', { name: 'Theme' }).parentElement?.parentElement as HTMLElement)
    expect(panel.getByRole('link', { name: label }).getAttribute('aria-current')).toBe('page')
  })

  it('goes Home when the docketship logo is clicked', async () => {
    mount('/rows')
    await screen.findByRole('region', { name: 'Rows' })
    fireEvent.click(screen.getByRole('link', { name: /docketship/ }))
    await waitFor(() => expect(location.pathname).toBe('/'))
    await waitFor(() => expect(currentPage()).toBe('HOME'))
  })
})

describe('landmarks and titles (#5467)', () => {
  it.each(FRAMED)('%s renders one main landmark and sets the document title', async (path, _page, title) => {
    mount(path)
    await screen.findByRole('button', { name: /^MORE/ })
    expect(screen.getAllByRole('main')).toHaveLength(1)
    await waitFor(() => expect(document.title).toBe(title))
  })

  it('retitles the document when the page changes in place', async () => {
    mount('/')
    await screen.findByRole('button', { name: /^MORE/ })
    fireEvent.click(navLink('NEEDS'))
    await waitFor(() => expect(document.title).toBe('Needs you · docketship'))
  })

  it('frames the unknown-page notice and the no-hub setup notice, each with one main and a title', async () => {
    mount('/no-such-page')
    expect((await screen.findByRole('alert')).textContent).toBe('No page at /no-such-page')
    expect(screen.getAllByRole('banner')).toHaveLength(1)
    expect(screen.getAllByRole('main')).toHaveLength(1)
    expect(document.title).toBe('No page · docketship')
    cleanup()
    mount('/setup')
    expect((await screen.findByRole('alert')).textContent).toContain('names no hub')
    expect(screen.getAllByRole('banner')).toHaveLength(1)
    expect(screen.getAllByRole('main')).toHaveLength(1)
    expect(document.title).toBe('Setup · docketship')
  })
})

describe('a #hash link on the page shown (#5467)', () => {
  it('is left to the browser, so the address takes the hash', async () => {
    mount('/stats')
    await screen.findByRole('button', { name: /^MORE/ })
    const link = anchor('/stats#steps')
    expect(fireEvent.click(link)).toBe(true)
    await waitFor(() => expect(location.hash).toBe('#steps'))
    expect(location.pathname).toBe('/stats')
    link.remove()
  })

  it('still swallows a click on the page already shown with no hash', async () => {
    mount('/stats')
    await screen.findByRole('button', { name: /^MORE/ })
    const link = anchor('/stats')
    expect(fireEvent.click(link)).toBe(false)
    link.remove()
  })
})

describe('the Rows route follows its address (#5467)', () => {
  const TWO = [
    makeRow({ n: 1, state: needs('answer'), over: { repo: 'acme/app', title: 'alpha card' } }),
    makeRow({ n: 2, state: needs('answer'), over: { repo: 'acme/lib', title: 'beta card' } }),
  ]

  it('narrows to the need and repo of a new /rows query without a second read or a new header', async () => {
    const loadRows = vi.fn(async () => ({ rows: TWO, health: makeHealth() }))
    mount('/rows', loadRows)
    expect(await screen.findByText('alpha card')).toBeTruthy()
    expect(screen.getByText('beta card')).toBeTruthy()
    const header = screen.getAllByRole('banner')[0]
    const link = anchor('/rows?need=answer&repo=acme/app')
    fireEvent.click(link)
    await waitFor(() => expect(screen.queryByText('beta card')).toBeNull())
    expect(screen.getByText('alpha card')).toBeTruthy()
    expect(location.search).toBe('?need=answer&repo=acme/app')
    expect(loadRows).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('banner')[0]).toBe(header)
    link.remove()
  })

  it('lists every row again when a later address names no filter', async () => {
    mount('/rows?need=answer&repo=acme/app', async () => ({ rows: TWO, health: makeHealth() }))
    await screen.findByText('alpha card')
    expect(screen.queryByText('beta card')).toBeNull()
    const link = anchor('/rows')
    fireEvent.click(link)
    expect(await screen.findByText('beta card')).toBeTruthy()
    link.remove()
  })

  it('draws the frame with the nav and a loading status on a cold load, not a blank page', async () => {
    mount('/rows', () => new Promise<never>(() => undefined))
    expect(screen.getByRole('banner')).toBeTruthy()
    expect(within(screen.getByRole('navigation', { name: 'Pages' })).getByRole('link', { name: 'ROWS' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('main')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('Reading rows…')
  })
})
