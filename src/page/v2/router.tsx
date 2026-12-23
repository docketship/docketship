import { useCallback, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react'
import { browserNow } from '../../adapters/browser.js'
import type { PageRowsPayload } from '../../core/page-rows-types.js'
import { errorMessage } from '../../util/errors.js'
import { pageHubConfig } from '../api.js'
import { isHubRefusal } from '../hub-reads.js'
import { loadedBuildId, type LiveReload } from '../live-reload.js'
import { defaultStorage, emptyHealth, type PageApi } from '../page-state.js'
import { loadCachedPayload } from '../payload-cache.js'
import { createPrefSender } from '../pref-sender.js'
import { currentLocalStorageSnapshot, prefStorage } from '../pref-storage.js'
import { newClientId, sendPresence, startPresence } from '../presence.js'
import type { Storage } from '../project-select.js'
import type { PriorityApi } from '../priority-types.js'
import { parseRowUrlFilter } from '../row-url-filter.js'
import { createSeenSender } from '../seen-sender.js'
import type { ViewsApi } from '../views-api.js'
import { FRAME, KnownReposContext, MoreLinks, StatusLine, st, useV2Theme, V2Frame } from './frame.js'
import { readEntry, writeEntry } from './read-cache.js'
import { knownRepoNames } from '../repo-filter.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { HomeV2, type HomeV2Props } from './home-v2.js'
import { LessonsV2, type LessonsV2Props } from './lessons-v2.js'
import { MergeLaneV2, type MergeLaneV2Props } from './merge-lane-v2.js'
import { NeedsV2, type NeedsV2Props } from './needs-v2.js'
import { NightlyV2 } from './nightly-v2.js'
import { PriorityV2 } from './priority-v2.js'
import { RowsV2 } from './rows-v2.js'
import { SetupV2, type SetupV2Props } from './setup-v2.js'
import { ScorecardV2, type ScorecardV2Props } from './scorecard-v2.js'
import { SettingsV2, type SettingsV2Props } from './settings-v2.js'
import { Skeleton } from './skeleton.js'
import { StatsV2, type StatsV2Props } from './stats-v2.js'

// The /v2 pages share one document (reqts/v2-navigation.md). The hub serves one shell for every /v2 path, so a nav click swaps the page
// in the same document instead of loading `/page.js` again: `history.pushState` changes the address, `V2App` renders the other page, and
// Back/Forward come back through `popstate`. A link to any path outside the built /v2 pages (the current pages at `/`, `/rows`, `/stats`, `/lessons`,
// and the system pages) keeps its normal full load.

export type V2RouteId = 'home' | 'rows' | 'priority' | 'stats' | 'setup' | 'lessons' | 'merge-lane' | 'scorecard' | 'needs' | 'nightly' | 'settings'

const ROUTES: Readonly<Record<string, V2RouteId>> = {
  '/rows': 'rows',
  '/priority': 'priority',
  '/stats': 'stats',
  '/setup': 'setup',
  '/lessons': 'lessons',
  '/merge-lane': 'merge-lane',
  '/scorecard': 'scorecard',
  '/needs': 'needs',
  '/nightly': 'nightly',
  '/settings': 'settings',
}

/** The page a path names: the plain path (`/rows`) or its older `/v2/rows` alias; null for a path that is not a page (its link keeps the browser's own navigation). */
export function v2PageAt(pathname: string): V2RouteId | null {
  const plain = pathname === '/v2' ? '/' : pathname.startsWith('/v2/') ? pathname.slice(3) : pathname
  if (plain === '/') return 'home'
  return ROUTES[plain] ?? null
}

interface Place {
  pathname: string
  search: string
}

const place = (): Place => ({ pathname: location.pathname, search: location.search })

/** The anchor a click landed on, unless the browser should keep its own navigation for it: a new tab, a download, or another origin. */
function navAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null
  const anchor = target.closest('a[href]')
  if (!(anchor instanceof HTMLAnchorElement)) return null
  if (anchor.target !== '' && anchor.target !== '_self') return null
  if (anchor.hasAttribute('download')) return null
  return anchor
}

/** The path a click would open, when the router should take it; null leaves the click to the browser. */
export function v2NavTarget(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null
  const anchor = navAnchor(event.target)
  if (anchor === null) return null
  const url = new URL(anchor.href, location.href)
  if (url.origin !== location.origin) return null
  if (v2PageAt(url.pathname) === null) return null
  return `${url.pathname}${url.search}${url.hash}`
}

interface V2RowsDeps {
  api: PageApi
  viewsApi?: ViewsApi
}

export interface V2AppProps {
  /** Everything the home renders with; its `askWhy` and `storage` serve the Rows and Priority pages too. */
  home: HomeV2Props
  /** The hub read and write behind the Rows page. */
  rows: V2RowsDeps
  /** The order service the Priority page reads and writes. */
  priority: PriorityApi
  /** The hub statistics the Stats page reads (the same `statsApi` as `/stats`). */
  stats: Pick<StatsV2Props, 'api' | 'repos'>
  /** The hub's setup reads and writes behind the Setup page (reqts/v2-setup.md); absent when the shell names no hub. */
  setup?: Pick<SetupV2Props, 'hub' | 'steps' | 'navigate'>
  /** The hub lessons the Lessons page reads and presses (the same `lessonsApi` as `/lessons`). */
  lessons: Pick<LessonsV2Props, 'api' | 'repos'>
  /** The merge lane read and the pause switch's writes the Merge lane page uses (the same `mergeLaneApi` as `/merge-lane`). */
  mergeLane: Pick<MergeLaneV2Props, 'api' | 'repos'>
  /** The hub scorecard reads behind the Scorecard page (the same reads as `/scorecard`). */
  scorecard: Pick<ScorecardV2Props, 'load' | 'loadAll' | 'loadRecurring' | 'repos' | 'servedRepos'>
  /** The hub reads and writes behind the Needs page (the same ones as `/needs`). */
  needs: Omit<NeedsV2Props, 'askWhy' | 'storage'>
  /** The settings the Settings page reads and writes (the same `settingsApi` as `/settings`). */
  settings: Pick<SettingsV2Props, 'api' | 'repos'>
}

/** The title each page sets on the document; Home keeps the bare product name. */
const PAGE_TITLE: Readonly<Record<V2RouteId, string>> = {
  home: 'docketship', rows: 'Rows', priority: 'Priority', stats: 'Stats', setup: 'Setup', lessons: 'Lessons', 'merge-lane': 'Merge lane', scorecard: 'Scorecard', needs: 'Needs you', nightly: 'Nightly review', settings: 'Settings',
}
const titleOf = (page: V2RouteId | null): string => (page === null ? 'No page · docketship' : page === 'home' ? PAGE_TITLE.home : `${PAGE_TITLE[page]} · docketship`)

/** A page-shaped message inside the frame (header, nav, one `main`), for a screen that is no page: a status line and what the owner can do next. docketship#5467: these were bare text before. */
function V2Notice({ active, state, lead, storage, children }: { active: Parameters<typeof V2Frame>[0]['active']; state: string; lead: string; storage: Storage | undefined; children: ReactNode }): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  return (
    <V2Frame active={active} variant="sub" choice={choice} onPick={pick} knownRepos={[]} repoFilter={repoFilter} moreMenu={<MoreLinks active={active} />}>
      <StatusLine state={state} red={false} lead={lead}>{null}</StatusLine>
      {children}
    </V2Frame>
  )
}

/** docketship#5472: the blocks of the Rows page's three sections before any row has arrived: a section head over a few 52 px rows. */
const ROWS_SKELETON_ROWS = 6

/** The Rows route while the first read has no answer: the frame with Rows marked, `Reading rows…` in its status line; after 20 s it says so and offers a reload. */
function RowsPending({ storage }: { storage: Storage | undefined }): JSX.Element {
  const { choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const [silent, setSilent] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSilent(true), 20_000)
    return () => clearTimeout(timer)
  }, [])
  return (
    <V2Frame active="rows" variant="sub" choice={choice} onPick={pick} knownRepos={[]} repoFilter={repoFilter} moreMenu={<MoreLinks active="rows" />}>
      <StatusLine state="LOADING" red={false} lead="ROWS">Reading rows…</StatusLine>
      <div data-testid="v2-rows-pending" aria-busy="true" style={st(`${FRAME} padding: 22px 26px`)}>
        <Skeleton label="row sections" rows={ROWS_SKELETON_ROWS} rowHeight={52} gap={12} />
      </div>
      {silent ? (
        <div>
          <p style={st('margin: 8px 0')}>The hub has not answered in 20 s.</p>
          <button type="button" className="v2-pill" onClick={() => location.reload()}>Reload page</button>
        </div>
      ) : null}
    </V2Frame>
  )
}

/**
 * The Rows page behind the router: the cached payload or the hub's first read, the prefs adapter, the live-reload gate and the
 * presence report. `main.tsx` did this per document before; it runs here each time the Rows page mounts.
 */
function RowsRoute({ api, viewsApi, askWhy, themeStorage, search }: V2RowsDeps & { askWhy: HomeV2Props['askWhy']; themeStorage?: Storage; search: string }): JSX.Element {
  const [initial, setInitial] = useState<PageRowsPayload | null>(() => loadCachedPayload(defaultStorage()))
  // docketship#5472: rows the payload cache supplied are marked until the live stream's first snapshot replaces them; rows the hub's first read supplied are live.
  const [cached] = useState(initial !== null)
  const [failure, setFailure] = useState<'refused' | 'reconnecting' | undefined>(undefined)
  // The deep link the address names (`/rows?repo=o/r&need=answer`), as the current Rows page reads it. docketship#5467: it follows the address while the route stays mounted.
  const urlFilter = useMemo(() => parseRowUrlFilter(search), [search])
  // #896/#898: acks and New markers go to the hub key by key, so this tab never overwrites another tab's.
  const storage = useMemo(() => {
    const mirror = defaultStorage()
    const seen = api.saveSeen
    return prefStorage(currentLocalStorageSnapshot(mirror), mirror, createPrefSender(api.savePref), seen === undefined ? undefined : createSeenSender(seen))
  }, [api])
  // LIVE-RELOAD (#79): the build this page loaded; the stream's `build` event reloads the tab when the hub restarts onto another.
  const liveReload = useMemo<LiveReload>(() => ({ loadedBuildId: loadedBuildId(document), reload: () => location.reload() }), [])
  // DAEMON-10: the hub's GitHub reader polls slowly while no page is visible.
  useEffect(() => startPresence({ send: sendPresence(newClientId(), pageHubConfig()) }), [])
  useEffect(() => {
    if (initial !== null) return undefined
    let live = true
    api.loadRows().then(
      (payload) => {
        if (live) setInitial(payload)
      },
      (error: unknown) => {
        if (!live) return
        console.warn(`rows did not load: ${errorMessage(error)}`)
        setFailure(isHubRefusal(error) ? 'refused' : 'reconnecting')
        setInitial({ rows: [], health: emptyHealth() })
      },
    )
    return () => {
      live = false
    }
  }, [api, initial])
  if (initial === null) return <RowsPending storage={themeStorage} />
  return (
    <RowsV2
      initial={initial}
      api={api}
      askWhy={askWhy}
      storage={storage}
      selectionStorage={storage}
      liveReload={liveReload}
      urlFilter={urlFilter}
      {...(viewsApi === undefined ? {} : { viewsApi })}
      {...(themeStorage === undefined ? {} : { themeStorage })}
      {...(failure === undefined ? {} : { firstLoadFailure: failure })}
      cached={cached}
    />
  )
}

/** An address that names no page: the path, and a way back, in place of a silent Home. */
function UnknownPage({ path, storage }: { path: string; storage: Storage | undefined }): JSX.Element {
  return (
    <V2Notice active={null} state="NO PAGE" lead="NO PAGE" storage={storage}>
      <p role="alert" style={st('margin: 0 0 12px; font-weight: 600')}>{`No page at ${path}`}</p>
      <a href="/">Home</a>
    </V2Notice>
  )
}

/** The /v2 app: the page the address names, swapped in place as the address changes. */
export function V2App({ home, rows, priority, stats, setup, lessons, mergeLane, scorecard, needs, settings }: V2AppProps): JSX.Element {
  const [at, setAt] = useState<Place>(place)
  const [sharedRepos, setSharedRepos] = useState<readonly string[]>(() => readEntry<string[]>('known-repos')?.data ?? [])
  const rememberRepos = useCallback((next: readonly string[]): void => {
    const clean = knownRepoNames(next)
    if (clean.length === 0) return
    setSharedRepos((before) => {
      if (before.length === clean.length && before.every((r, i) => r === clean[i])) return before
      writeEntry('known-repos', clean, browserNow())
      return clean
    })
  }, [])
  const sharedReposValue = useMemo(() => ({ repos: sharedRepos, remember: rememberRepos }), [sharedRepos, rememberRepos])
  useEffect(() => {
    const onPop = (): void => setAt(place())
    const onClick = (event: MouseEvent): void => {
      const href = v2NavTarget(event)
      if (href === null) return
      const url = new URL(href, location.href)
      if (url.pathname === location.pathname && url.search === location.search) {
        // docketship#5467: a link to a #fragment of the page shown is the browser's to follow, so the address takes the hash and the page jumps to it.
        if (url.hash !== '') return
        // A click on the page already shown stays at one history entry.
        event.preventDefault()
        return
      }
      event.preventDefault()
      history.pushState(null, '', href)
      setAt({ pathname: url.pathname, search: url.search })
      if (window.scrollY !== 0) window.scrollTo(0, 0)
    }
    document.addEventListener('click', onClick)
    window.addEventListener('popstate', onPop)
    return () => {
      document.removeEventListener('click', onClick)
      window.removeEventListener('popstate', onPop)
    }
  }, [])
  const found = v2PageAt(at.pathname)
  useEffect(() => {
    document.title = titleOf(found)
  }, [found])
  const wrap = (node: JSX.Element): JSX.Element => <KnownReposContext.Provider value={sharedReposValue}>{node}</KnownReposContext.Provider>
  if (found === null) return wrap(<UnknownPage path={at.pathname} storage={home.storage} />)
  const page = found
  if (page === 'rows') return wrap(<RowsRoute {...rows} askWhy={home.askWhy} themeStorage={home.storage} search={at.search} />)
  if (page === 'priority') {
    // The Priority page takes the same row reads and presses as the Rows page, so a story's ⋯ lists the actions the hub presents for it.
    return wrap(<PriorityV2 api={priority} rows={rows.api} askWhy={home.askWhy} initialRepo={new URLSearchParams(at.search).get('repo')} storage={home.storage} />)
  }
  if (page === 'stats') return wrap(<StatsV2 {...stats} askWhy={home.askWhy} storage={home.storage} />)
  if (page === 'setup') {
    return wrap(setup === undefined ? (
      <V2Notice active={null} state="SETUP" lead="SETUP" storage={home.storage}>
        <p role="alert" style={st('margin: 0 0 12px')}>The page shell names no hub, so setup has nothing to read.</p>
        <a href="/">Home</a>
      </V2Notice>
    ) : <SetupV2 {...setup} {...(home.storage === undefined ? {} : { storage: home.storage })} />)
  }
  if (page === 'lessons') return wrap(<LessonsV2 {...lessons} askWhy={home.askWhy} storage={home.storage} />)
  if (page === 'merge-lane') return wrap(<MergeLaneV2 {...mergeLane} askWhy={home.askWhy} storage={home.storage} />)
  if (page === 'scorecard') return wrap(<ScorecardV2 {...scorecard} repo={new URLSearchParams(at.search).get('repo')} askWhy={home.askWhy} storage={home.storage} />)
  // The link's query is the Needs page's scope, read when the page mounts, so a new query (Clear repo, back, forward) mounts it again.
  if (page === 'needs') return wrap(<NeedsV2 key={at.search} {...needs} askWhy={home.askWhy} storage={home.storage} />)
  if (page === 'nightly') return wrap(<NightlyV2 {...settings} {...(home.storage === undefined ? {} : { storage: home.storage })} />)
  if (page === 'settings') return wrap(<SettingsV2 {...settings} askWhy={home.askWhy} storage={home.storage} />)
  return wrap(<HomeV2 {...home} />)
}
