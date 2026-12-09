// @vitest-environment jsdom
// docketship#5602 (epic #5023, item 12): every link a rendered page holds leads to a page the hub still serves. A link to a removed v1 page
// (`/rows-old`, a "current Rows page" button) would ship unnoticed without this: no other test reads the hrefs a page renders.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageApi } from '../../src/page/page-state.js'
import { v2PageAt, V2App, type V2AppProps, type V2RouteId } from '../../src/page/v2/router.js'
import type { SetupV2Props } from '../../src/page/v2/setup-v2.js'
import { hubView, PROVIDERS, stepsData, TABLE } from '../fixtures/v2-setup.js'
import { v2Order, v2Priority, v2Props } from '../helpers/home-v2-props.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { makeHealth, makeRow, needs } from '../helpers/page-row.js'
import { fakeSettingsApi } from '../helpers/settings-api.js'
import './../helpers/test-owner.js'

/** The ten page ids `v2PageAt` names, each with the address that opens it and the landmark that shows its first read has landed. */
const PAGES: ReadonlyArray<{ id: V2RouteId; path: string; ready: () => Promise<unknown> }> = [
  { id: 'home', path: '/', ready: () => screen.findByText(/BY REPO BELOW/) },
  { id: 'rows', path: '/rows', ready: () => screen.findByRole('region', { name: 'Rows' }) },
  { id: 'priority', path: '/priority', ready: () => screen.findByRole('tablist', { name: 'Repos' }) },
  { id: 'stats', path: '/stats', ready: () => screen.findByRole('region', { name: 'Steps' }) },
  { id: 'setup', path: '/setup', ready: () => screen.findByRole('group', { name: 'Who' }) },
  { id: 'lessons', path: '/lessons', ready: () => screen.findByRole('region', { name: 'Lessons' }) },
  { id: 'merge-lane', path: '/merge-lane', ready: () => screen.findByRole('region', { name: 'How the lane works' }) },
  { id: 'scorecard', path: '/scorecard?repo=acme/app', ready: () => screen.findByText('No scorecard events for this repo in the last 14 days.') },
  { id: 'needs', path: '/needs', ready: () => screen.findByRole('group', { name: 'Buckets' }) },
  { id: 'settings', path: '/settings', ready: () => screen.findByRole('region', { name: 'Thread limits' }) },
]

/**
 * A link no rule below allows, named here as `<page id> <href>` with the reason it stays. Empty: every page renders only hrefs the router,
 * the hub's `/api` and `/docs` paths, in-page hashes and external URLs account for.
 */
const NAMED_EXCEPTIONS: ReadonlyMap<string, string> = new Map<string, string>()

const isUnder = (pathname: string, base: string): boolean => pathname === base || pathname.startsWith(`${base}/`)

/** Why an href is allowed, or null when no rule allows it. */
function allowedHref(href: string, origin: string): string | null {
  if (href.startsWith('#')) return 'in-page hash'
  let url: URL
  try {
    url = new URL(href, `${origin}/`)
  } catch {
    return null
  }
  if (url.origin !== origin) return url.protocol === 'http:' || url.protocol === 'https:' ? 'external URL' : null
  if (v2PageAt(url.pathname) !== null) return 'a page the router names'
  if (isUnder(url.pathname, '/api') || isUnder(url.pathname, '/docs')) return 'an /api or /docs path'
  return null
}

const ROWS = [makeRow({ n: 1, state: needs('answer') })]

function mount(path: string): void {
  history.replaceState(null, '', path)
  const api = {
    loadRows: vi.fn(async () => ({ rows: ROWS, health: makeHealth() })),
    connectRows: vi.fn(() => () => undefined),
    act: vi.fn(async () => ({ ok: true, status: 200, result: null })),
    refresh: vi.fn(async () => undefined),
    loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: [], defaults: { modelSelection: null, runtimeMode: null } })),
    loadPrefs: vi.fn(async () => ({})),
    savePref: vi.fn(async () => undefined),
  } as unknown as PageApi
  const priority = v2Priority(v2Order)
  const storage = memoryStorage()
  const hub = {
    setup: vi.fn(async () => hubView()),
    limits: vi.fn(async () => ({
      limits: {},
      forMachine: 'Studio',
      effective: { machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: 20, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 },
      usage: { running: 0, autostartsLastHour: 0 },
      peer: { url: null, state: 'none' as const },
      problems: [],
      file: 'x',
    })),
    storyBudget: vi.fn(async () => ({ limits: { launches: 8, turns: 50, hours: 72 }, defaults: { launches: 8, turns: 50, hours: 72 }, overridden: false, problems: [] })),
    modelSelect: vi.fn(async () => ({ threshold: 70, overridden: false, table: TABLE, providers: PROVIDERS })),
  }
  const setup: Pick<SetupV2Props, 'hub' | 'steps' | 'navigate'> = {
    hub: hub as unknown as SetupV2Props['hub'],
    steps: { load: vi.fn(async () => stepsData()) } as unknown as SetupV2Props['steps'],
    navigate: vi.fn(),
  }
  const props: V2AppProps = {
    home: v2Props({ storage }),
    rows: { api },
    priority,
    stats: { api: { stats: vi.fn(async (since: string | null) => ({ since, rows: [] })) } },
    setup,
    lessons: { api: { list: vi.fn(async () => []), accept: vi.fn(async () => undefined), retire: vi.fn(async () => undefined) } },
    mergeLane: { api: { load: vi.fn(async () => []), pause: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } },
    scorecard: { load: vi.fn(async () => ({ rows: [], events: [] })), loadAll: async () => [], repos: async () => ['acme/app'] },
    needs: { priority, act: vi.fn(async () => ({ ok: true })), loadAttention: async () => [], loadCleared: async () => [] },
    settings: { api: fakeSettingsApi() },
  }
  render(<V2App {...props} />)
}

interface Link {
  href: string
  /** The link's text, its aria-label and its title: every string a reader can take its name from. */
  name: string
}

const snapshot = (): Link[] =>
  [...document.body.querySelectorAll<HTMLAnchorElement>('a[href]')].map((a) => ({ href: a.getAttribute('href') ?? '', name: `${a.textContent ?? ''} ${a.getAttribute('aria-label') ?? ''} ${a.getAttribute('title') ?? ''}` }))

/**
 * Every anchor the page holds once its first read has landed, including the ones inside the MORE menu and the phone menu, which draw only
 * while open. Opening the phone menu closes MORE, so each menu is read on its own.
 */
async function linksOf(page: (typeof PAGES)[number]): Promise<Link[]> {
  mount(page.path)
  await page.ready()
  const links = snapshot()
  // The phone menu's button is `display: none` until a narrow window shows it, so the query reads hidden elements too. The Setup page has its own header and neither menu.
  for (const name of [/^MORE/, 'Menu']) {
    const button = screen.queryByRole('button', { name, hidden: true })
    if (button === null) continue
    fireEvent.click(button)
    links.push(...snapshot())
  }
  return links
}

beforeEach(() => {
  localStorage.clear()
})
afterEach(cleanup)

describe('allowedHref', () => {
  const origin = 'http://localhost:3000'
  it.each(['/', '/rows', '/needs?repo=a%2Fb', '/v2/rows', '/api/threads/t-1', '/api/docs', '/docs', '#repos', 'https://github.com/acme/app/issues/7'])('allows %s', (href) => {
    expect(allowedHref(href, origin)).not.toBeNull()
  })
  it.each(['/rows-old', '/v1/rows', '/current-rows', '/page.js', '/assets/x.png', '/apix', 'mailto:', 'javascript:void(0)'])('refuses %s', (href) => {
    expect(allowedHref(href, origin)).toBeNull()
  })
})

describe('every link a rendered page holds leads to a page the hub serves (docketship#5602)', () => {
  it.each(PAGES)('$id at $path holds only links to router pages, /api, /docs, in-page hashes and external URLs', async (page) => {
    const links = await linksOf(page)
    expect(links.length, `${page.id} rendered no links, so the check would pass on nothing`).toBeGreaterThan(0)
    if (page.id !== 'setup') expect(links.map((l) => l.href), `${page.id}: the MORE menu's /docs link is missing, so the menus were not opened`).toContain('/docs')
    const refused = links
      .map((l) => l.href)
      .filter((href) => allowedHref(href, location.origin) === null)
      .filter((href) => !NAMED_EXCEPTIONS.has(`${page.id} ${href}`))
    expect(refused, `${page.id} links to a page the hub does not serve`).toEqual([])
  })

  it('names the ten page ids v2PageAt returns', () => {
    expect(PAGES.map((p) => p.id).sort()).toEqual(['home', 'lessons', 'merge-lane', 'needs', 'priority', 'rows', 'scorecard', 'settings', 'setup', 'stats'])
    for (const page of PAGES) expect(v2PageAt(new URL(page.path, 'http://localhost').pathname)).toBe(page.id)
  })

  it('keeps every named exception to a href that still fails the rules', () => {
    for (const key of NAMED_EXCEPTIONS.keys()) expect(allowedHref(key.slice(key.indexOf(' ') + 1), 'http://localhost:3000')).toBeNull()
  })
})

describe('no link names a current v1 page (docketship#5602)', () => {
  const V1_NAME = /\bcurrent\s+(home|rows|priority|stats|setup|lessons|merge[ -]lane|scorecard|needs(?: you)?|settings)\s+page\b/i
  it.each(PAGES)('$id holds no link whose text reads "current <page> page"', async (page) => {
    const links = await linksOf(page)
    expect(links.map((l) => l.name).filter((name) => V1_NAME.test(name))).toEqual([])
  })
  it('matches the phrase the story names', () => {
    expect(V1_NAME.test('Open the current Rows page')).toBe(true)
    expect(V1_NAME.test('Open Rows')).toBe(false)
  })
})
