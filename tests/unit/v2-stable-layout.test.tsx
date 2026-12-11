// @vitest-environment jsdom
// reqts/picker-stable-layout.md: stable header/repo-filter geometry, in-place settled rows, stale-while-revalidate cache, and non-shifting busy buttons.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnvView } from '../../packages/hub/src/env-service.js'
import type { PageRow } from '../../src/core/page-rows-types.js'
import type { PageApi, RowsEvent } from '../../src/page/page-state.js'
import { ALL_REPOS } from '../../src/page/repo-filter.js'
import { BusyLabel } from '../../src/page/v2/busy.js'
import { V2Frame } from '../../src/page/v2/frame.js'
import { HomeV2, StalledRows } from '../../src/page/v2/home-v2.js'
import { forgetReads, readEntry, writeEntry } from '../../src/page/v2/read-cache.js'
import { v2Env, v2Props } from '../helpers/home-v2-props.js'
import { V2App } from '../../src/page/v2/router.js'
import { RowsV2 } from '../../src/page/v2/rows-v2.js'
import { makeHealth, makeRow, needs, ready } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { fakeSettingsApi } from '../helpers/settings-api.js'
import '../helpers/test-owner.js'

const ENV: EnvView = {
  owner: { login: 'example-owner', name: 'Jane Doe' },
  machines: [], machinesDown: [], reserveSlots: 0, chips: [], ci: [], releases: [], develop: [],
  series: { days: [], repos: [] },
  workLeft: { days: null, estimate: false, addEpicBy: null, epics: [], repos: [] },
}

const repoFilterStub = { filter: ALL_REPOS, setFilter: () => undefined, includes: () => true } as unknown as Parameters<typeof V2Frame>[0]['repoFilter']

beforeEach(() => {
  localStorage.clear()
  forgetReads()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Track 1: stable header, repo filter, and shared knownRepos', () => {
  it('keeps the nav floating right while reserving fixed widths on MORE and the desktop repo filter slot', () => {
    render(
      <V2Frame active="rows" choice="system" onPick={() => undefined} knownRepos={['acme/app', 'acme/lib']} repoFilter={repoFilterStub} moreMenu={<span>menu</span>}>
        body
      </V2Frame>,
    )
    const banner = screen.getByRole('banner')
    const rightGroup = banner.querySelector('.v2-header-right') as HTMLElement
    const nav = within(banner).getByRole('navigation', { name: 'Pages' })
    const moreSlot = banner.querySelector('.v2-more-slot') as HTMLElement
    const repoDesk = banner.querySelector('.v2-repo-desk') as HTMLElement
    expect(rightGroup).not.toBeNull()
    expect(rightGroup.style.marginLeft).toBe('auto')
    expect(nav.parentElement).toBe(rightGroup)
    expect(repoDesk.parentElement).toBe(rightGroup)
    expect(moreSlot.style.minWidth).toBe('136px')
    expect(repoDesk.style.minWidth).toBe('120px')
    expect(repoDesk.style.justifyContent).toBe('flex-end')
    expect(repoDesk.style.whiteSpace).toBe('nowrap')
  })

  it('keeps cached knownRepos across route switches in V2App instead of flashing REPOS…', async () => {
    history.replaceState(null, '', '/')
    const hang = <T,>(): Promise<T> => new Promise<T>(() => undefined)
    const priority = {
      repos: vi.fn(async () => ['acme/app', 'acme/lib']),
      load: vi.fn(async () => ({ order: { epics: [] }, epics: {}, stories: {} })),
      save: vi.fn(async () => undefined),
    }
    const api = {
      loadRows: vi.fn(async () => ({ rows: [makeRow({ n: 1, state: needs('answer') })], health: makeHealth() })),
      connectRows: vi.fn(() => () => undefined),
      act: vi.fn(async () => ({ ok: true, status: 200, result: null })),
      refresh: vi.fn(async () => undefined),
      loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: [], defaults: { modelSelection: null, runtimeMode: null } })),
      loadPrefs: vi.fn(async () => ({})),
      savePref: vi.fn(async () => undefined),
    } as unknown as PageApi
    render(
      <V2App
        home={{ loadEnv: async () => ENV, priority: priority as never, askWhy: async () => ({ threadId: 't1' }), loadAttention: async () => [], envPollMs: 3_600_000, storage: memoryStorage() }}
        rows={{ api }}
        priority={priority as never}
        stats={{ api: { stats: vi.fn(async () => ({ since: null, rows: [] })) } }}
        lessons={{ api: { list: vi.fn(async () => []), accept: vi.fn(async () => undefined), retire: vi.fn(async () => undefined) } }}
        mergeLane={{ api: { load: vi.fn(() => hang<never[]>()), pause: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) }, repos: vi.fn(() => hang<string[]>()) }}
        scorecard={{ load: vi.fn(async () => ({ rows: [], events: [] })), loadAll: async () => [], repos: async () => [] }}
        needs={{ priority: priority as never, act: vi.fn(async () => ({ ok: true })), loadAttention: async () => [], loadCleared: async () => [] }}
        settings={{ api: fakeSettingsApi(), repos: vi.fn(() => hang<string[]>()) }}
      />,
    )
    const repoBtn = (): HTMLElement => within(screen.getByRole('banner')).getByRole('button', { name: /^Repos:/ })
    await waitFor(() => expect(repoBtn().textContent).toBe('ALL REPOS ▾'))
    // Navigate to Merge lane whose own repos() hangs: the header keeps ALL REPOS ▾ from the shared cache.
    fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'MORE' }))
    fireEvent.click(within(screen.getByRole('banner')).getByRole('link', { name: 'Merge lane' }))
    await waitFor(() => expect(location.pathname).toBe('/merge-lane'))
    expect(repoBtn().textContent).toBe('ALL REPOS ▾')
  })
})

describe('Track 2: acted rows stay dimmed in place until refresh', () => {
  it('keeps an acted row dimmed at its original index in RowsV2 when a diff removes it, and clears it on Refresh', async () => {
    const row1 = makeRow({ n: 1, state: ready, over: { title: 'First story' } })
    const row2 = makeRow({ n: 2, state: ready, over: { title: 'Second story' } })
    const row3 = makeRow({ n: 3, state: ready, over: { title: 'Third story' } })
    let emit: (event: RowsEvent) => void = () => undefined
    const health = makeHealth()
    const afterRows: PageRow[] = [row1, row3]
    const api = {
      loadRows: vi.fn(async () => ({ rows: afterRows, health })),
      connectRows: vi.fn((onEvent: (event: RowsEvent) => void) => { emit = onEvent; return () => undefined }),
      act: vi.fn(async () => ({ ok: true, status: 200, result: { threadId: 't-2' } })),
      refresh: vi.fn(async () => undefined),
      loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: [], defaults: { modelSelection: null, runtimeMode: null } })),
      loadPrefs: vi.fn(async () => ({})),
      savePref: vi.fn(async () => undefined),
    } as unknown as PageApi

    render(<RowsV2 initial={{ rows: [row1, row2, row3], health }} api={api} askWhy={async () => ({ threadId: 't' })} storage={memoryStorage()} selectionStorage={memoryStorage()} themeStorage={memoryStorage()} now={() => '2026-12-10T12:00:00Z'} />)

    const rowsBefore = screen.getAllByTestId('v2-row')
    expect(rowsBefore.map((r) => r.dataset.key)).toEqual([row1.key, row2.key, row3.key])

    // Click Start on row 2.
    fireEvent.click(within(rowsBefore[1]!).getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(row2.key, 'start', undefined))

    // Hub SSE diff removes row 2 from Ready to start.
    emit({ type: 'diff', diff: { upsert: [], remove: [row2.key], health } })

    // Row 2 stays at index 1, dimmed and settled, so row 3 does not jump up.
    await waitFor(() => expect(screen.getAllByTestId('v2-row')[1]?.dataset.settled).toBe('true'))
    const rowsAfterDiff = screen.getAllByTestId('v2-row')
    expect(rowsAfterDiff.map((r) => r.dataset.key)).toEqual([row1.key, row2.key, row3.key])
    expect(within(rowsAfterDiff[1]!).getByTestId('v2-settled-label').textContent).toBe('Started ✓')

    // Explicit Refresh clears settled placeholders so row 2 leaves Ready to start.
    fireEvent.click(screen.getByTestId('v2-refresh'))
    await waitFor(() => expect(screen.getAllByTestId('v2-row').map((r) => r.dataset.key)).toEqual([row1.key, row3.key]))
  })

  it('keeps a held StalledRows item at its original index instead of moving it to the top', async () => {
    const mkRow = (key: string, name: string) => ({
      key,
      name,
      cause: 'ci-red' as const,
      tag: 'CI RED' as const,
      tone: 'red' as const,
      detail: 'check failed',
      button: 'Retry CI',
      press: { kind: 'row' as const, key, op: 'rerun-checks' as const },
    })
    const r1 = mkRow('pr:acme/app#1', 'Epic One')
    const r2 = mkRow('pr:acme/app#2', 'Epic Two')
    const r3 = mkRow('pr:acme/app#3', 'Epic Three')
    const kickstart = { act: vi.fn(async () => ({ ok: true })), rerunRelease: vi.fn(async () => ({ ok: true })) }

    const { rerender } = render(<StalledRows rows={[r1, r2, r3]} kickstart={kickstart} discuss={async () => ({ ok: true })} />)
    const initial = screen.getAllByTestId('v2-stalled-row')
    expect(initial.map((el) => within(el).getByTestId('v2-stalled-title').textContent)).toEqual(['Epic One', 'Epic Two', 'Epic Three'])

    // Click Retry CI on the second row (index 1).
    fireEvent.click(within(initial[1]!).getByRole('button', { name: 'Retry CI' }))
    await waitFor(() => expect(kickstart.act).toHaveBeenCalledTimes(1))

    // Hub drops r2 from active rows.
    rerender(<StalledRows rows={[r1, r3]} kickstart={kickstart} discuss={async () => ({ ok: true })} />)
    const after = screen.getAllByTestId('v2-stalled-row')
    expect(after.map((el) => within(el).getByTestId('v2-stalled-title').textContent)).toEqual(['Epic One', 'Epic Two', 'Epic Three'])
    expect(after[1]?.dataset.settled).toBe('true')
  })
})

describe('Track 3: stale-while-revalidate and keepPrevious on repo filter change', () => {
  it('keeps Home panels rendered instead of dropping to skeletons when toggling the repo filter', async () => {
    let resolveFiltered: (env: EnvView) => void = () => undefined
    const loadEnv = vi.fn((repos?: string | null) =>
      repos === null || repos === undefined
        ? Promise.resolve(v2Env)
        : new Promise<EnvView>((resolve) => { resolveFiltered = resolve }),
    )
    render(<HomeV2 {...v2Props({ loadEnv })} />)
    await waitFor(() => expect(screen.getByTestId('v2-fleet').textContent).toContain('BUSY'))

    // Open repo filter and uncheck one repo so envRepos changes from null to a filtered list.
    const banner = within(screen.getByRole('banner'))
    fireEvent.click(banner.getByRole('button', { name: /^Repos:/ }))
    const checkboxes = banner.getAllByRole('checkbox')
    fireEvent.click(checkboxes[0]!)

    // While the filtered env read is still in flight, Fleet keeps its previous data and draws no skeleton.
    await waitFor(() => expect(loadEnv).toHaveBeenCalledTimes(2))
    expect(within(screen.getByTestId('v2-fleet')).queryByTestId('v2-skeleton')).toBeNull()
    expect(screen.getByTestId('v2-fleet').textContent).toContain('BUSY')
    expect(screen.getByTestId('v2-read-marker').textContent).toBe('updating…')

    // Once the filtered read resolves, updating… clears.
    resolveFiltered(v2Env)
    await waitFor(() => expect(screen.queryByTestId('v2-read-marker')).toBeNull())
  })

  it('keeps cached entries readable (asOf = 0) after a write instead of wiping them to skeletons', async () => {
    writeEntry('orders', { repos: ['acme/app'], views: {} }, Date.now())
    const autostart = { load: vi.fn(async () => ({ paused: false, startsThisHour: 0, perHour: 4, running: 0, ready: 1 })), setPaused: vi.fn(async () => undefined) }
    render(<HomeV2 {...v2Props({ autostart })} />)
    const toggle = await screen.findByRole('button', { name: 'Pause autostart' })
    fireEvent.click(toggle)
    await waitFor(() => expect(autostart.setPaused).toHaveBeenCalledWith(true))
    // Cache still holds orders data for instant paint, marked stale (asOf === 0) so the next mount revalidates.
    const entry = readEntry('orders')
    expect(entry).toBeDefined()
    expect(entry?.asOf).toBe(0)
  })
})

describe('Track 4: non-shifting busy buttons, toolbar popovers, and matched skeletons', () => {
  it('wraps BusyLabel string children in a width-preserving stack without altering textContent', () => {
    const { container, rerender } = render(<button type="button"><BusyLabel phase="idle" busyText="Starting…">Start</BusyLabel></button>)
    const btn = container.querySelector('button')!
    const stack = btn.querySelector('.v2-busy-stack') as HTMLElement
    expect(stack).not.toBeNull()
    expect(stack.dataset.idle).toBe('Start')
    expect(btn.textContent).toBe('Start')

    rerender(<button type="button"><BusyLabel phase="done" busyText="Starting…" doneText="Sent">Start</BusyLabel></button>)
    expect((btn.querySelector('.v2-busy-stack') as HTMLElement).dataset.idle).toBe('Start')
    expect(btn.textContent).toBe('Sent ✓')
  })

  it('opens More views in an overlaid popover so expanding it does not wrap the Rows toolbar', () => {
    const health = makeHealth()
    const api = {
      loadRows: vi.fn(async () => ({ rows: [], health })),
      connectRows: vi.fn(() => () => undefined),
      act: vi.fn(async () => ({ ok: true, status: 200, result: null })),
      refresh: vi.fn(async () => undefined),
      loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: [], defaults: { modelSelection: null, runtimeMode: null } })),
      loadPrefs: vi.fn(async () => ({})),
      savePref: vi.fn(async () => undefined),
    } as unknown as PageApi
    render(<RowsV2 initial={{ rows: [], health }} api={api} askWhy={async () => ({ threadId: 't' })} storage={memoryStorage()} selectionStorage={memoryStorage()} themeStorage={memoryStorage()} now={() => '2026-12-10T12:00:00Z'} />)
    fireEvent.click(screen.getByRole('button', { name: 'More views' }))
    const fires = screen.getByRole('button', { name: 'FIRES' })
    const popover = fires.closest('.v2-toolbar-panel') as HTMLElement
    expect(popover).not.toBeNull()
  })

  it('sizes Home Needs you and Stalled skeletons to match their rendered panel heights', () => {
    const hang = <T,>(): Promise<T> => new Promise<T>(() => undefined)
    render(<HomeV2 {...v2Props({ loadEnv: hang, loadAttention: hang, loadRows: hang })} />)
    const needsSkel = within(screen.getByTestId('v2-needs-you')).getByTestId('v2-skeleton')
    const stalledSkel = within(screen.getByTestId('v2-stalled')).getByTestId('v2-skeleton')
    expect(parseInt(needsSkel.style.height, 10)).toBeGreaterThanOrEqual(260)
    expect(parseInt(stalledSkel.style.height, 10)).toBeGreaterThanOrEqual(220)
  })

  it('pins the Fleet footer (.v2-tri) to the bottom of the panel and adds breathing room below the parked strip for <= 2 machines', async () => {
    const parkedEnv: EnvView = {
      ...v2Env,
      machines: v2Env.machines.slice(0, 2).map((m, i) => (i === 0 ? { ...m, slots: { total: 4, busy: 2, reserved: 0, waiting: 12 } } : m)),
    }
    render(<HomeV2 {...v2Props({ loadEnv: async () => parkedEnv })} />)
    const fleet = screen.getByTestId('v2-fleet')
    const strip = await within(fleet).findByTestId('v2-parked-strip')
    const tri = fleet.querySelector('.v2-tri') as HTMLElement
    expect(tri.style.marginTop).toBe('auto')
    expect(parseInt(strip.style.marginBottom, 10)).toBeGreaterThanOrEqual(10)
  })
})
