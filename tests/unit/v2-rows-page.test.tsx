// @vitest-environment jsdom
// docketship#5082: the /v2 Rows page: the same rows and actions as the current Rows page, in the redesigned layout.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageHealth, PageRow } from '../../src/core/page-rows-types.js'
import type { ActionOp, Presentation } from '../../src/core/model.js'
import type { PageApi } from '../../src/page/page-state.js'
import type { RowUrlFilter } from '../../src/page/row-url-filter.js'
import type { ViewsApi } from '../../src/page/views-api.js'
import { CACHE_KEY } from '../../src/page/payload-cache.js'
import { navHref } from '../../src/page/v2/frame.js'
import { fetchRowLog } from '../../src/page/api.js'
import type { LifecycleSummary } from '../../packages/core/src/story-lifecycle.js'
import { RowsV2 } from '../../src/page/v2/rows-v2.js'
import { FlowBoard } from '../../src/page/v2/rows-v2-flow.js'
import { makeHealth, makeRow, needs, working } from '../helpers/page-row.js'
import { healFixture } from '../helpers/heal-fixture.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { providersPayload } from '../helpers/providers-payload.js'
import './../helpers/test-owner.js'

// docketship#5473: the viewer's remembered open flags; a test of the old chip row mounts with every group open.
const ALL_OPEN = { 'picker.v2.open.rows.more-views': '1', 'picker.v2.open.rows.saved-views': '1' }
const ROW_LOG = 'log line one\nlog line two'
vi.mock('../../src/page/api.js', () => ({ fetchRowLog: vi.fn(async () => ROW_LOG), fetchRowFiles: vi.fn(async () => ['src/a.ts', 'src/b.ts']) }))

// The components project runs with isolate: false, so a worker keeps its module cache across files (#2495). The modules this
// file imports (src/page/components/row.tsx among them) bind to the api.js mock above, and the next file in that worker
// (page-row-log.test.tsx) read the mocked row log and failed 8 of 12 tests. Dropping the cache makes the next file import its own copy.
afterAll(() => {
  vi.resetModules()
})

const NOW = '2026-12-01T12:00:00.000Z'
const ago = (days: number): string => new Date(Date.parse(NOW) - days * 86_400_000).toISOString()
const present = (row: PageRow, over: Partial<Presentation>): PageRow => ({ ...row, presentation: { ...row.presentation, ...over } })
const actions = (primary: ActionOp | undefined, ops: ActionOp[]): Partial<Presentation> => ({ ...(primary === undefined ? {} : { primary }), actions: ops.map((op) => ({ op })) })

const blocked = (n: number, title: string, over: Partial<PageRow> = {}): PageRow =>
  present(makeRow({ n, state: needs('answer'), over: { title, threadUrl: `https://t3.example.test/${n}`, filedAt: ago(n), updatedAt: ago(n), threadNote: `note ${n}`, ...over } }), actions('answer', ['answer', 'thread-on-this', 'snooze', 'reply']))

const ROWS: PageRow[] = [
  blocked(3, 'alpha card'),
  blocked(9, 'beta card'),
  present(makeRow({ n: 20, state: working, over: { title: 'gamma running', threadStartedAt: new Date(Date.parse(NOW) - 12 * 60_000).toISOString(), threadMachine: 'Host One' } }), actions(undefined, ['open', 'thread-on-this', 'stop'])),
  present(makeRow({ n: 21, over: { title: 'delta ready' } }), actions('start', ['start', 'thread-on-this'])),
]

function mount(rows: PageRow[] = ROWS, apiOver: Partial<PageApi> = {}, extra: { firstLoadFailure?: 'refused' | 'reconnecting'; health?: Partial<PageHealth>; loadBuild?: () => Promise<string | null>; undoMs?: number; viewsApi?: ViewsApi; urlFilter?: RowUrlFilter | null; autostartLoad?: () => Promise<never>; cached?: boolean; themeStorage?: ReturnType<typeof memoryStorage> } = {}) {
  const health = makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString(), ...extra.health })
  const api = {
    loadRows: vi.fn(async () => ({ rows, health })),
    connectRows: vi.fn(() => () => undefined),
    act: vi.fn(async () => ({ ok: true, status: 200, result: null })),
    refresh: vi.fn(async () => undefined),
    loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'], defaults: { modelSelection: null, runtimeMode: 'auto' } })),
    loadPrefs: vi.fn(async () => ({})),
    savePref: vi.fn(async () => undefined),
    ...apiOver,
  } as unknown as PageApi
  const askWhy = vi.fn(async () => ({ threadId: 'thread-1' }))
  const autostart = { load: vi.fn(extra.autostartLoad ?? (async () => ({ paused: false, startsThisHour: 0, perHour: 5, running: 1, ready: 1 }))), setPaused: vi.fn(async () => undefined) }
  const acks = Object.fromEntries(rows.map((r) => [`${r.project}:${r.key}`, r.presentation.need === undefined ? r.presentation.section : `needs-you:${r.presentation.need}`]))
  const view = render(<RowsV2 initial={{ rows, health }} api={api} askWhy={askWhy} now={() => NOW} storage={memoryStorage({ 'picker:acks': JSON.stringify(acks), 'picker:ack-projects': JSON.stringify(['/p']) })} selectionStorage={memoryStorage()} themeStorage={extra.themeStorage ?? memoryStorage(ALL_OPEN)} autostart={autostart} {...(extra.loadBuild === undefined ? {} : { loadBuild: extra.loadBuild })} {...(extra.undoMs === undefined ? {} : { undoMs: extra.undoMs })} {...(extra.viewsApi === undefined ? {} : { viewsApi: extra.viewsApi })} {...(extra.urlFilter === undefined ? {} : { urlFilter: extra.urlFilter })} {...(extra.firstLoadFailure === undefined ? {} : { firstLoadFailure: extra.firstLoadFailure })} {...(extra.cached === undefined ? {} : { cached: extra.cached })} />)
  return { api, askWhy, autostart, ...view }
}

beforeEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/rows')
})
// The repo filter saves to the shared window's localStorage and its URL (`?repos=`), and the components project shares one window across
// files (isolate: false), so a filter left here hid the repos of tests/unit/page/home-v2.test.tsx when it ran next in the same worker
// (PR #5162 test-app).
afterEach(() => {
  cleanup()
  localStorage.clear()
  history.replaceState(null, '', '/')
})

describe('RowsV2 sections and status line', () => {
  it('lists Blocked on you, Running and Ready to start with their counts', () => {
    mount()
    const panel = screen.getByRole('region', { name: 'Rows' })
    expect(within(panel).getByText('BLOCKED ON YOU')).toBeTruthy()
    expect(screen.getByTestId('v2-blocked-count').textContent).toBe('2')
    expect(within(panel).getByText('RUNNING')).toBeTruthy()
    expect(within(panel).getByText('READY TO START')).toBeTruthy()
    const sections = screen.getByRole('region', { name: 'Sections' })
    expect(sections.textContent).toContain('Blocked on you2')
  })

  it('reads the status line from the rows', () => {
    mount()
    const status = screen.getByTestId('v2-status')
    expect(status.textContent).toContain('2 BLOCKED ON YOU')
    expect(status.textContent).toContain('1 ready to start')
    expect(status.textContent).toContain('1 thread running across 1 project')
  })

  it('shows the oldest move first and flips the order on the sort control', () => {
    mount()
    const titles = (): string[] => screen.getAllByTestId('v2-row-title').slice(0, 2).map((e) => e.textContent ?? '')
    expect(titles()).toEqual(['beta card', 'alpha card'])
    fireEvent.click(screen.getByRole('button', { name: 'Sort by age' }))
    expect(titles()).toEqual(['alpha card', 'beta card'])
  })

  it('narrows rows by the filter text and keeps the counts', () => {
    mount()
    fireEvent.change(screen.getByLabelText('Filter by title or id'), { target: { value: 'alpha' } })
    expect(screen.getAllByTestId('v2-row-title').map((e) => e.textContent)).toContain('alpha card')
    expect(screen.queryByText('beta card')).toBeNull()
    expect(screen.getByTestId('v2-blocked-count').textContent).toBe('2')
  })

  it('adds Waiting on others when Needs me is switched off', () => {
    const waiting = makeRow({ n: 30, state: { kind: 'idle', facts: { kind: 'blocked', refs: ['o/r#98'] }, t3: 'ok' }, over: { title: 'epsilon waiting' } })
    mount([...ROWS, waiting])
    expect(screen.queryByText('epsilon waiting')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'NEEDS ME' }))
    expect(screen.getByText('epsilon waiting')).toBeTruthy()
  })

  it('shows 10 blocked rows, then all of them after SHOW n MORE', () => {
    const many = Array.from({ length: 14 }, (_, i) => blocked(100 + i, `row ${i}`))
    mount(many)
    expect(screen.getAllByTestId('v2-row')).toHaveLength(10)
    expect(screen.getByText('10 OF 14')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'SHOW 4 MORE ›' }))
    expect(screen.getAllByTestId('v2-row')).toHaveLength(14)
  })
})

describe('RowsV2 status line after a failed first read', () => {
  it('reads ROWS NOT READ, not CLEAR or 0 BLOCKED ON YOU, while the first read has failed', () => {
    mount([], {}, { firstLoadFailure: 'reconnecting' })
    const status = screen.getByTestId('v2-status')
    expect(status.textContent).toContain('ROWS NOT READ')
    expect(status.textContent).not.toContain('BLOCKED ON YOU')
    expect(status.getAttribute('data-state')).not.toBe('CLEAR')
  })
})

describe('RowsV2 actions are the current page actions', () => {
  it('posts the primary action of a row through the page hook', async () => {
    const { api } = mount()
    const row = screen.getAllByTestId('v2-row').find((r) => r.textContent?.includes('alpha card')) as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Answer questions' }))
    await waitFor(() => expect(api.act).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.act).mock.calls[0]?.[1]).toBe('answer')
  })

  it('posts thread-on-this for Discuss on a row', async () => {
    const { api } = mount()
    const row = screen.getAllByTestId('v2-row').find((r) => r.textContent?.includes('delta ready')) as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Discuss' }))
    await waitFor(() => expect(api.act).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.act).mock.calls[0]?.[1]).toBe('thread-on-this')
  })

  it('posts Start for a ready row', async () => {
    const { api } = mount()
    const row = screen.getAllByTestId('v2-row').find((r) => r.textContent?.includes('delta ready')) as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(api.act).toHaveBeenCalled())
    expect(vi.mocked(api.act).mock.calls[0]?.[1]).toBe('start')
  })

  it('lists every action in the ... menu and opens the expand panel for a text-needing action', () => {
    mount()
    const row = screen.getAllByTestId('v2-row').find((r) => r.textContent?.includes('alpha card')) as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'More actions' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Discuss' })).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: 'Snooze until tomorrow' })).toBeTruthy()
    const reply = within(menu).getByRole('menuitem', { name: /Reply/ })
    expect(reply.getAttribute('href')).toBeNull()
    fireEvent.click(reply)
    expect(screen.getByTestId('v2-expand')).toBeTruthy()
  })

  it('Refresh asks the hub to read again', async () => {
    const { api } = mount()
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    await waitFor(() => expect(api.refresh).toHaveBeenCalled())
  })

  it('Discuss on a panel starts a thread through askWhy', async () => {
    const { askWhy } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the sections panel in a new thread' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalled())
    expect(await screen.findByTestId('v2-discuss-note')).toBeTruthy()
  })

  it('asks before an action that carries a confirm, then posts it', async () => {
    const closing = present(makeRow({ n: 40, state: needs('answer'), over: { title: 'close me', filedAt: ago(2), updatedAt: ago(2) } }), { primary: 'stop', actions: [{ op: 'stop', confirm: 'Stop it?' }, { op: 'thread-on-this' }] })
    const { api } = mount([closing])
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(api.act).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }))
    await waitFor(() => expect(api.act).toHaveBeenCalled())
    expect(vi.mocked(api.act).mock.calls[0]?.[1]).toBe('stop')
  })
})

describe('RowsV2 MORE menu', () => {
  it('opens a labelled group of links and switches, not an ARIA menu (docketship#5474)', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    const more = screen.getByTestId('v2-more')
    expect(more.getAttribute('role')).not.toBe('menu')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('group', { name: 'More' })).toBe(more)
    expect(screen.getByRole('button', { name: 'MORE' }).getAttribute('aria-haspopup')).toBeNull()
  })

  const openMore = (): HTMLElement => {
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    return screen.getByTestId('v2-more')
  }

  it('lists Row log, New threads run in, Settings, Docs and API', () => {
    mount()
    const more = openMore()
    for (const label of ['Row log', 'New threads run in', 'Settings', 'Docs', 'API']) expect(within(more).getByText(label)).toBeTruthy()
  })

  it('says not read beside Autostart mode and New threads run in when their reads came back empty', async () => {
    const { api } = mount([...ROWS], { loadProviders: vi.fn(async () => { throw new Error('providers down') }) } as Partial<PageApi>, { autostartLoad: async () => { throw new Error('autostart down') } })
    await waitFor(() => expect(api.loadProviders).toHaveBeenCalled())
    const more = openMore()
    expect(within(more).getAllByText('not read yet')).toHaveLength(2)
  })

  it('sets the runtime mode new threads run in, as the current header does', async () => {
    const { api } = mount()
    await waitFor(() => expect(api.loadProviders).toHaveBeenCalled())
    const more = openMore()
    await waitFor(() => expect(within(more).getByText('Auto ▾')).toBeTruthy())
    fireEvent.click(within(more).getByRole('button', { name: /New threads run in/ }))
    fireEvent.click(within(more).getByRole('radio', { name: /Full access/ }))
    await waitFor(() => expect(within(more).getByRole('radio', { name: /Full access/ }).getAttribute('aria-checked')).toBe('true'))
  })

  // docketship#5147: the wait failed once in a pre-push run at load average 18 with the log mocked to resolve at once. The log here
  // arrives after 1.1 s, past Testing Library's 1 s default, so the wait gets 5 s and the test 10 s.
  it('switches the row log preference and shows a row log on click', async () => {
    vi.mocked(fetchRowLog).mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(ROW_LOG), 1_100)))
    try {
      mount()
      const more = openMore()
      fireEvent.click(within(more).getByRole('switch', { name: /Row log/ }))
      expect(within(more).getByRole('switch', { name: /Row log/ }).getAttribute('aria-checked')).toBe('true')
      fireEvent.click(screen.getAllByTestId('v2-row')[0] as HTMLElement)
      expect((await screen.findByTestId('v2-row-log', {}, { timeout: 5_000 })).textContent).toBe(ROW_LOG)
      // docketship#5473 (interface rule 8): the log's buttons name verb and object.
      expect(screen.getByRole('button', { name: 'Copy row log' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Download row log' })).toBeTruthy()
    } finally {
      vi.mocked(fetchRowLog).mockImplementation(async () => ROW_LOG)
    }
  }, 10_000)
})

describe('RowsV2 frame', () => {
  it('marks ROWS as the current page and links the pages by their plain paths', () => {
    mount()
    const nav = screen.getByRole('navigation', { name: 'Pages' })
    expect(within(nav).getByRole('link', { name: 'ROWS' }).getAttribute('aria-current')).toBe('page')
    expect(within(nav).getByRole('link', { name: 'ROWS' }).getAttribute('href')).toBe('/rows')
    expect(within(nav).getByRole('link', { name: 'HOME' }).getAttribute('href')).toBe('/')
    expect(navHref('stats')).toBe('/stats')
    expect(navHref('merge-lane')).toBe('/merge-lane')
  })

  it('renders the header as a banner div so no global header rule reaches it', () => {
    mount()
    expect(screen.getByTestId('v2-root').querySelector('header')).toBeNull()
    expect(screen.getByRole('banner')).toBeTruthy()
  })

  it('keeps a long title and note to one ellipsized line each', () => {
    mount([blocked(5, 'T'.repeat(200), { threadNote: 'N'.repeat(300) })])
    expect(screen.getByTestId('v2-row-title').className).toContain('v2-ell')
    expect(screen.getByTestId('v2-row-note').className).toContain('v2-ell')
  })

  it('switches the theme choice', () => {
    mount()
    // docketship#5089: the theme switch sits at the foot of the MORE menu.
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    fireEvent.click(screen.getByRole('button', { name: 'DARK' }))
    expect(screen.getByTestId('v2-root').getAttribute('data-v2-theme')).toBe('dark')
  })
})

describe('RowsV2 keyboard', () => {
  it('leaves the arrow and Enter keys unbound, since the page draws no selection', async () => {
    const { api } = mount([ROWS[3]!])
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.keyDown(document, { key: 'Enter' })
    await new Promise((r) => setTimeout(r, 20))
    expect(api.act).not.toHaveBeenCalled()
  })
})

describe('RowsV2 values without a source', () => {
  it('draws no sample chart, totals or self-heal count', () => {
    mount()
    const text = screen.getByTestId('v2-root').textContent ?? ''
    expect(text).not.toMatch(/sample/i)
    expect(text).not.toMatch(/self-heals/i)
    expect(screen.queryByText('OPENED')).toBeNull()
    expect(screen.getByTestId('v2-running-now')).toBeTruthy()
  })
})

describe('RowsV2 Start environment', () => {
  const environments = [{ id: 'local', label: 'This machine' }, { id: 'alpha', label: 'Alpha' }]
  const withEnv = { loadProviders: vi.fn(async () => ({ ...providersPayload, environments })) }

  it('shows a select on a runnable Start, lists both options, and a change chooses for the repo', async () => {
    mount([ROWS[3]!], withEnv)
    const select = await screen.findByLabelText('Start environment')
    expect(select.tagName).toBe('SELECT')
    expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toEqual(['This machine', 'Alpha'])
    expect(select.getAttribute('title')).toBe('Start on: This machine')
    fireEvent.change(select, { target: { value: 'alpha' } })
    await waitFor(() => expect(screen.getByLabelText('Start environment').getAttribute('title')).toBe('Start on: Alpha'))
    expect((screen.getByLabelText('Start environment') as HTMLSelectElement).value).toBe('alpha')
  })

  it('starts on the chosen environment', async () => {
    const { api } = mount([ROWS[3]!], withEnv)
    const select = await screen.findByLabelText('Start environment')
    fireEvent.change(select, { target: { value: 'alpha' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[3]!.key, 'start', expect.objectContaining({ environmentId: 'alpha' })))
  })

  it('shows no select on a row without a runnable Start', async () => {
    mount([ROWS[2]!], withEnv)
    await waitFor(() => expect(withEnv.loadProviders).toHaveBeenCalled())
    expect(screen.queryByLabelText('Start environment')).toBeNull()
  })
})

describe('RowsV2 notice stack (the current page toasts)', () => {
  it('shows a build error in the emergency band, an alert with no Dismiss, outside the toast stack', () => {
    mount(ROWS, {}, { health: { buildError: 'tsc failed in src/a.ts' } })
    const band = screen.getByTestId('v2-emergency')
    expect(within(band).getByRole('alert').textContent).toContain('tsc failed in src/a.ts')
    expect(within(band).getByRole('alert').getAttribute('data-emergency')).toBe('build-error')
    expect(within(band).queryByRole('button', { name: 'Dismiss' })).toBeNull()
    expect(screen.queryByTestId('v2-toasts')).toBeNull()
  })

  it('Fix posts the error to fixError and reads Fix started', async () => {
    const fixError = vi.fn(async () => ({ threadId: 't-1' }))
    mount(ROWS, { fixError } as Partial<PageApi>, { health: { buildError: 'tsc failed in src/a.ts' } })
    fireEvent.click(screen.getByRole('button', { name: 'Fix' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Fix started' })).toBeTruthy())
    expect(fixError).toHaveBeenCalledWith(expect.objectContaining({ text: 'tsc failed in src/a.ts' }))
  })

  it('names an unreadable repo with a Turn off that asks first, then switches the repo off', async () => {
    const setRepoEnabled = vi.fn(async () => undefined)
    mount(ROWS, { setRepoEnabled } as Partial<PageApi>, { health: { github: { kind: 'repo-unreadable', repo: 'o/gone', tracker: null, message: 'Not Found' } } })
    fireEvent.click(screen.getByRole('button', { name: 'Turn off o/gone' }))
    expect(setRepoEnabled).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Yes, turn off' }))
    await waitFor(() => expect(setRepoEnabled).toHaveBeenCalledWith('o/gone', false))
  })

  it('shows at most three routine toasts, the newest, and keeps the build error in the band', () => {
    mount(ROWS, {}, { health: { buildError: 'b', unreachable: [{ id: 'm2', label: 'Mini', reason: 'down' }], down: [{ id: 't3', reason: 'x', since: NOW }], github: { kind: 'auth' } } })
    expect(within(screen.getByTestId('v2-toasts')).getAllByRole('alert')).toHaveLength(3)
    expect(within(screen.getByTestId('v2-emergency')).getByRole('alert').textContent).toBe('bFix')
  })

  it('keeps a build error and a no-agent outage in the band while routine toasts and a Started notice fill the stack', async () => {
    const health = { buildError: 'tsc failed', t3: [{ kind: 'network', message: 'no agent' }], down: [{ id: 't3', reason: 'x', since: NOW }], github: { kind: 'auth' } } as unknown as Partial<PageHealth>
    mount([ROWS[3]!], { act: vi.fn(async () => ({ ok: true, status: 200, result: { threadId: 't-9' } })) } as Partial<PageApi>, { health })
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await screen.findByText(/Started/)
    expect(within(screen.getByTestId('v2-toasts')).getAllByRole('alert', { hidden: true }).length + within(screen.getByTestId('v2-toasts')).getAllByRole('status').length).toBe(3)
    expect(within(screen.getByTestId('v2-emergency')).getAllByRole('alert').map((a) => a.getAttribute('data-emergency'))).toEqual(['build-error', 'no-agent'])
  })

  it('shows a lost hub connection in the band', () => {
    mount(ROWS, {}, { firstLoadFailure: 'reconnecting' })
    const alert = within(screen.getByTestId('v2-emergency')).getByRole('alert')
    expect(alert.getAttribute('data-emergency')).toBe('hub-unreachable')
    expect(alert.textContent).toContain('Reconnecting to the hub')
  })

  it('keeps a refused token in the band', () => {
    mount(ROWS, {}, { firstLoadFailure: 'refused', health: { buildError: 'tsc failed' } })
    const band = within(screen.getByTestId('v2-emergency'))
    expect(band.getAllByRole('alert').map((a) => [a.getAttribute('data-emergency'), a.textContent])).toEqual([
      ['build-error', 'tsc failedFix'],
      ['refused', expect.stringContaining('The hub refused the token')],
    ])
  })

  it('shows a lost agent connection in the band', () => {
    mount(ROWS, {}, { health: { t3: [{ kind: 'network', message: 'no agent' }] as unknown as PageHealth['t3'] } })
    const alert = within(screen.getByTestId('v2-emergency')).getByRole('alert')
    expect(alert.getAttribute('data-emergency')).toBe('no-agent')
    expect(alert.textContent).toContain("No machine's agent is connected")
  })

  it('draws a Started confirmation in a success color, not amber, and lets Dismiss clear it', async () => {
    mount([ROWS[3]!], { act: vi.fn(async () => ({ ok: true, status: 200, result: { threadId: 't-9' } })) } as Partial<PageApi>)
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    const toast = await screen.findByTestId('v2-toast')
    expect(toast.textContent).toContain('Started')
    expect(toast.getAttribute('style')).toContain('var(--v2-green-text)')
    expect(toast.getAttribute('style')).not.toContain('amber')
    fireEvent.click(within(toast).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByTestId('v2-toast')).toBeNull()
  })

  it('keeps a degraded-service notice amber', () => {
    mount(ROWS, {}, { health: { github: { kind: 'rate-limited', resetAt: '2026-12-01T13:00:00.000Z' } as unknown as PageHealth['github'] } })
    expect(screen.getByTestId('v2-toast').getAttribute('style')).toContain('var(--v2-amber-text)')
  })
})

describe('RowsV2 undo window', () => {
  it('holds Close with an Undo button, then reads Close cancelled and never posts', async () => {
    const closing = present(makeRow({ n: 50, state: needs('answer'), over: { title: 'close me', filedAt: ago(2), updatedAt: ago(2) } }), actions('close', ['close', 'thread-on-this']))
    const { api } = mount([closing], {}, { undoMs: 60_000 })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    const line = await screen.findByTestId('v2-undo')
    expect(line.textContent).toContain('Closing o/r#50')
    expect(line.textContent).toContain('in 60s')
    expect(within(line).getByRole('button', { name: 'Undo' }).classList.contains('v2-hit')).toBe(true)
    fireEvent.click(within(line).getByRole('button', { name: 'Undo' }))
    expect(screen.getByTestId('v2-undo').textContent).toBe('Restored o/r#50')
    expect(api.act).not.toHaveBeenCalled()
  })
})

describe('RowsV2 build and hidden repos', () => {
  it('shows the live build in the MORE menu foot as seven characters', async () => {
    mount(ROWS, {}, { loadBuild: async () => 'abcdef0123456789' })
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    expect((await screen.findByTestId('v2-build')).textContent).toBe('Build abcdef0')
  })

  it('counts the blocked rows of repos the filter hides', () => {
    const other = blocked(60, 'other repo card', { repo: 'o/other' })
    mount([blocked(61, 'mine'), other])
    expect(screen.queryByTestId('v2-hidden-needs')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Repos:/ }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Repos in view' })).getByRole('checkbox', { name: 'o/other' }))
    fireEvent.click(screen.getByRole('button', { name: /^Repos:/ }))
    expect(screen.getByTestId('v2-hidden-needs').textContent).toBe('1 hidden need you')
  })
})

describe('RowsV2 hidden repos by name', () => {
  it('names each hidden repo with its blocked count in the tooltip', () => {
    mount([blocked(61, 'mine'), blocked(62, 'one', { repo: 'o/other' }), blocked(63, 'two', { repo: 'o/third' }), blocked(64, 'three', { repo: 'o/third' })])
    fireEvent.click(screen.getByRole('button', { name: /^Repos:/ }))
    const group = within(screen.getByRole('group', { name: 'Repos in view' }))
    fireEvent.click(group.getByRole('checkbox', { name: 'o/other' }))
    fireEvent.click(group.getByRole('checkbox', { name: 'o/third' }))
    fireEvent.click(screen.getByRole('button', { name: /^Repos:/ }))
    const note = screen.getByTestId('v2-hidden-needs')
    expect(note.textContent).toBe('3 hidden need you')
    expect(note.getAttribute('title')).toContain('o/other 1')
    expect(note.getAttribute('title')).toContain('o/third 2')
  })
})

describe('RowsV2 hidden count matches the other pages', () => {
  it('leaves out automatic fixes and repeated questions, as Home and Needs do', () => {
    const ask = (n: number): PageRow => present(blocked(n, `card ${n}`, { repo: 'o/other' }), { decision: { question: 'Is PR #9 ready to merge?', why: '', options: [] } })
    mount([blocked(61, 'mine'), ask(62), ask(63), present(blocked(64, 'red PR', { repo: 'o/other' }), { need: 'fix' })])
    fireEvent.click(screen.getByRole('button', { name: /^Repos:/ }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Repos in view' })).getByRole('checkbox', { name: 'o/other' }))
    fireEvent.click(screen.getByRole('button', { name: /^Repos:/ }))
    const note = screen.getByTestId('v2-hidden-needs')
    expect(note.textContent).toBe('1 hidden need you')
    expect(note.getAttribute('title')).toBe('Waiting on the owner in hidden repos: o/other 1')
  })
})

describe('RowsV2 repeated questions', () => {
  it('labels the rows that repeat a question another row asks', () => {
    const ask = (n: number): PageRow => present(blocked(n, `card ${n}`), { decision: { question: 'Is PR #9 ready to merge?', why: '', options: [] } })
    mount([ask(70), ask(71), blocked(72, 'lone')])
    expect(screen.getByText('1 repeats a question another row asks')).toBeTruthy()
  })
})

// Button feedback: the pressed button shows a busy word and a spinner while the hub call runs, a done word after it, and the failure in red.
describe('RowsV2 button feedback', () => {
  const stoppable = (): PageRow => present(makeRow({ n: 50, state: working, over: { title: 'stop me', threadStartedAt: ago(0.01) } }), { actions: [{ op: 'stop' }, { op: 'thread-on-this' }] })
  const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } => {
    let resolve: (value: T) => void = () => undefined
    let reject: (error: Error) => void = () => undefined
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  it('shows aria-busy, the busy word and a spinner on the pressed button, disables the row\'s other buttons, then reads Done', async () => {
    const hold = deferred<{ ok: true; status: number; result: null }>()
    const row = stoppable()
    const { api } = mount([row], { act: vi.fn(() => hold.promise) as unknown as PageApi['act'] })
    const line = screen.getByTestId('v2-row')
    fireEvent.click(within(line).getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(api.act).toHaveBeenCalled())
    const pressed = await waitFor(() => {
      const button = line.querySelector('button[data-op="stop"]')
      expect(button?.getAttribute('aria-busy')).toBe('true')
      return button as HTMLElement
    })
    expect(pressed.textContent).toBe('Waiting on T3…')
    expect(pressed.querySelector('.v2-spin')).not.toBeNull()
    const discuss = line.querySelector('button[data-op="thread-on-this"]') as HTMLButtonElement
    expect(discuss.disabled).toBe(true)
    expect(discuss.getAttribute('aria-busy')).toBeNull()
    hold.resolve({ ok: true, status: 200, result: null })
    await waitFor(() => expect(line.querySelector('button[data-op="stop"]')?.textContent).toBe('Done ✓'))
    expect(line.querySelector('button[data-op="stop"]')?.getAttribute('aria-busy')).toBeNull()
    expect(screen.getByTestId('v2-row-note').textContent).toBe('Done')
  })

  it('names the failure in red in the row note and leaves the button clickable', async () => {
    const hold = deferred<never>()
    const { api } = mount([stoppable()], { act: vi.fn(() => hold.promise) as unknown as PageApi['act'] })
    const line = screen.getByTestId('v2-row')
    fireEvent.click(within(line).getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(line.querySelector('button[data-op="stop"]')?.getAttribute('aria-busy')).toBe('true'))
    hold.reject(new Error('the hub is down'))
    await waitFor(() => expect(screen.getByTestId('v2-row-note').textContent).toBe('Failed: the hub is down'))
    expect(screen.getByTestId('v2-row-note').getAttribute('style')).toContain('--v2-red-text')
    const button = line.querySelector('button[data-op="stop"]') as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('aria-busy')).toBeNull()
    expect(api.act).toHaveBeenCalledTimes(1)
  })

  it('shows the busy treatment on the Refresh button while the reload runs', async () => {
    const hold = deferred<undefined>()
    mount(ROWS, { refresh: vi.fn(() => hold.promise) as unknown as PageApi['refresh'] })
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    const button = await waitFor(() => {
      const found = screen.getByTestId('v2-refresh')
      expect(found.getAttribute('aria-busy')).toBe('true')
      return found
    })
    expect(button.textContent).toBe('Refreshing…')
    hold.resolve(undefined)
    await waitFor(() => expect(screen.getByTestId('v2-refresh').getAttribute('aria-busy')).toBeNull())
  })
})

const rowOf = (title: string): HTMLElement => screen.getAllByTestId('v2-row').find((r) => r.textContent?.includes(title)) as HTMLElement
const menuOf = (title: string): HTMLElement => {
  fireEvent.click(within(rowOf(title)).getByRole('button', { name: 'More actions' }))
  return screen.getByRole('menu')
}

describe('RowsV2 Start 2 attempts', () => {
  const sonnet = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
  const auto = { threshold: 70, table: { menial: { claude: sonnet, openrouter: sonnet }, 'daily-coding': { claude: sonnet, openrouter: sonnet }, 'daily-general': { claude: sonnet, openrouter: sonnet }, deep: { claude: sonnet, openrouter: sonnet } } }
  const providers = { providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', reasoning: { optionId: 'effort', levels: [{ id: 'high', label: 'high' }], defaultLevel: 'high' } }] }], runtimeModes: ['approval-required'], defaults: { modelSelection: null, runtimeMode: 'approval-required' }, auto }
  const withAttempts = (room: number | null) => ({ loadProviders: vi.fn(async () => providers), attemptRoom: vi.fn(async () => room) }) as unknown as Partial<PageApi> & { loadProviders: ReturnType<typeof vi.fn>; attemptRoom: ReturnType<typeof vi.fn> }

  it('offers Start N attempts in the menu of a ready story with room, opens the chooser and posts start-attempts once', async () => {
    const over = withAttempts(5)
    const { api } = mount([ROWS[3]!], over)
    await waitFor(() => expect(over.loadProviders).toHaveBeenCalled())
    const menu = menuOf('delta ready')
    const item = await within(menu).findByRole('menuitem', { name: 'Start N attempts' })
    fireEvent.click(item)
    expect(screen.getAllByLabelText(/Attempt \d model/).length).toBeGreaterThanOrEqual(2)
    // The v1 box sits inside the v2 skin: v2 classes and tokens restyle it.
    expect(screen.getByLabelText('Number of attempts').closest('.v2-att')).not.toBeNull()
    expect(screen.getByRole('button', { name: /^Start \d attempts$/ }).classList.contains('v2-pill')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^Start \d attempts$/ }))
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[3]!.key, 'start-attempts', expect.objectContaining({ models: expect.any(Array) })))
  })

  it('offers nothing when the budget has room for one launch', async () => {
    const over = withAttempts(1)
    mount([ROWS[3]!], over)
    await waitFor(() => expect(over.loadProviders).toHaveBeenCalled())
    const menu = menuOf('delta ready')
    await waitFor(() => expect(over.attemptRoom).toHaveBeenCalled())
    expect(within(menu).queryByRole('menuitem', { name: 'Start N attempts' })).toBeNull()
  })

  it('starts two attempts, then the reloaded row shows their compare table and Keep this one posts keep-attempt', async () => {
    const attempt = (index: number, pr: string) => ({ keepable: true, index, subject: 'story:o/r#21', threadId: `t${index}`, branch: `b${index}`, model: 'sonnet', work: { kind: 'working', thread: { threadId: `t${index}` }, lastActivityAt: 't' }, pr, diff: { additions: 4, deletions: 1, files: 2 }, checks: 'success', turns: 2 })
    const withTwo = { ...ROWS[3]!, attempts: [attempt(1, 'o/r#72'), attempt(2, 'o/r#73')] } as unknown as PageRow
    const health = makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString() })
    // The page mounts from `initial`, so the first read is the Refresh press: it returns the row with both attempts started.
    const loadRows = vi.fn(async () => ({ rows: [withTwo], health }))
    const over = { ...withAttempts(5), loadRows } as Partial<PageApi>
    const { api } = mount([ROWS[3]!], over)
    await waitFor(() => expect(over.loadProviders).toHaveBeenCalled())
    fireEvent.click(await within(menuOf('delta ready')).findByRole('menuitem', { name: 'Start N attempts' }))
    expect(screen.queryByRole('table')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Start \d attempts$/ }))
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[3]!.key, 'start-attempts', expect.objectContaining({ models: expect.any(Array) })))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const table = await screen.findByRole('table')
    expect(table.closest('.v2-att')).not.toBeNull()
    expect(within(table).getAllByRole('button', { name: 'Keep this one' })).toHaveLength(2)
    fireEvent.click(within(table).getAllByRole('button', { name: 'Keep this one' })[1]!)
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[3]!.key, 'keep-attempt', { index: 2 }))
  })

  it('draws an attempt line under a row that has attempts', () => {
    const attempts = [{ index: 1, subject: 'story:o/r#21', threadId: 't1', branch: 'b1', model: 'sonnet', work: { kind: 'working', thread: { threadId: 't1' }, lastActivityAt: 't' }, pr: 'o/r#72', diff: null, checks: 'success', turns: 2 }]
    mount([{ ...ROWS[3]!, attempts } as unknown as PageRow])
    const list = screen.getByRole('list', { name: 'Attempts' })
    expect(list.textContent).toContain('a1')
    expect(list.textContent).toContain('o/r#72')
  })

  it('draws the compare table of two keepable attempts inside the v2 skin', () => {
    const one = { keepable: true, index: 1, subject: 'story:o/r#21', threadId: 't1', branch: 'b1', model: 'sonnet', work: { kind: 'working', thread: { threadId: 't1' }, lastActivityAt: 't' }, pr: 'o/r#72', diff: null, checks: 'success', turns: 2 }
    mount([{ ...ROWS[3]!, attempts: [one, { ...one, index: 2, threadId: 't2', pr: 'o/r#73' }] } as unknown as PageRow])
    const table = screen.getByRole('table')
    expect(table.closest('.v2-att')).not.toBeNull()
  })
})

describe('RowsV2 snooze menu', () => {
  it('offers the five choices of the current page', () => {
    mount()
    const menu = menuOf('alpha card')
    for (const name of ['Snooze until tomorrow', 'Snooze until next Monday', 'Snooze for 2 weeks', 'Snooze until a date…', 'Snooze until it changes']) expect(within(menu).getByRole('menuitem', { name })).toBeTruthy()
  })

  it('posts snooze with a null until for "until it changes"', async () => {
    const { api } = mount()
    fireEvent.click(within(menuOf('alpha card')).getByRole('menuitem', { name: 'Snooze until it changes' }))
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[0]!.key, 'snooze', expect.objectContaining({ until: null })))
  })

  it('posts snooze at 09:00 local on a picked date', async () => {
    const { api } = mount()
    fireEvent.click(within(menuOf('alpha card')).getByRole('menuitem', { name: 'Snooze until a date…' }))
    const input = screen.getByLabelText('Snooze until date')
    fireEvent.change(input, { target: { value: '2026-12-24' } })
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[0]!.key, 'snooze', expect.objectContaining({ until: expect.stringMatching(/^2026-12-24T09:00:00[+-]\d\d:\d\d$/) })))
  })
})

describe('RowsV2 snooze keys', () => {
  const key = (k: string): void => { fireEvent.keyDown(document.body, { key: k }) }

  it('shows the key of each choice beside its words', () => {
    mount()
    const menu = menuOf('alpha card')
    const hint = (name: string): string | null => within(menu).getByRole('menuitem', { name: new RegExp(name) }).querySelector('[data-snooze-key]')?.textContent ?? null
    expect([hint('Snooze until tomorrow'), hint('Snooze until next Monday'), hint('Snooze for 2 weeks'), hint('Snooze until a date'), hint('Snooze until it changes')]).toEqual(['1', '2', '3', '4', '5'])
  })

  it.each([
    ['1', /^2026-12-02T09:00:00[+-]\d\d:\d\d$/],
    ['2', /^2026-12-07T09:00:00[+-]\d\d:\d\d$/],
    ['3', /^2026-12-15T09:00:00[+-]\d\d:\d\d$/],
  ])('key %s snoozes the row whose menu is open', async (k, until) => {
    const { api } = mount()
    menuOf('alpha card')
    key(k)
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[0]!.key, 'snooze', expect.objectContaining({ until: expect.stringMatching(until) })))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('key 5 snoozes until the row changes', async () => {
    const { api } = mount()
    menuOf('alpha card')
    key('5')
    await waitFor(() => expect(api.act).toHaveBeenCalledWith(ROWS[0]!.key, 'snooze', expect.objectContaining({ until: null })))
  })

  it('key 4 opens the date input and posts nothing', () => {
    const { api } = mount()
    menuOf('alpha card')
    key('4')
    expect(screen.getByLabelText('Snooze until date')).toBeTruthy()
    expect(api.act).not.toHaveBeenCalled()
  })

  it('ignores the keys while the menu is closed', () => {
    const { api } = mount()
    for (const k of ['1', '2', '3', '4', '5']) key(k)
    expect(api.act).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Snooze until date')).toBeNull()
  })

  it('leaves a digit typed in the date input to the input', async () => {
    const { api } = mount()
    menuOf('alpha card')
    key('4')
    fireEvent.keyDown(screen.getByLabelText('Snooze until date'), { key: '1' })
    expect(api.act).not.toHaveBeenCalled()
  })
})

describe('RowsV2 built-in views', () => {
  const pr = present(makeRow({ n: 40, kind: 'pr', state: { kind: 'idle', facts: { kind: 'in-review', prs: [] } as never, t3: 'ok' }, over: { title: 'zeta pr' } }), actions('open-pr', ['open-pr']))
  const staleRow = makeRow({ n: 41, annotations: { stale: { since: '2026-10-01T00:00:00.000Z' } }, over: { title: 'eta stale' } })

  it('lists Default, Everything, PRs, Fires, Stale and One epic beside Needs me', () => {
    mount()
    for (const name of ['DEFAULT', 'NEEDS ME', 'EVERYTHING', 'PRS', 'FIRES', 'STALE', 'ONE EPIC']) expect(screen.getByRole('button', { name })).toBeTruthy()
  })

  it('narrows to the PR rows on PRS and returns on DEFAULT', () => {
    mount([...ROWS, pr, staleRow])
    fireEvent.click(screen.getByRole('button', { name: 'PRS' }))
    expect(screen.getByRole('button', { name: 'PRS' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByTestId('v2-row-title').map((e) => e.textContent)).toEqual(['zeta pr'])
    fireEvent.click(screen.getByRole('button', { name: 'DEFAULT' }))
    expect(screen.getByText('alpha card')).toBeTruthy()
  })

  it('lists the rows with the stale annotation on STALE', () => {
    mount([...ROWS, staleRow])
    fireEvent.click(screen.getByRole('button', { name: 'STALE' }))
    expect(screen.getAllByTestId('v2-row-title').map((e) => e.textContent)).toEqual(['eta stale'])
  })

  it('opens an epic select on ONE EPIC and shows that epic\'s rows', () => {
    const inEpic = makeRow({ n: 50, over: { title: 'theta in epic', epic: { key: 'epic:o/r#9' as never, title: 'Big epic', url: '' } } })
    mount([...ROWS, inEpic])
    fireEvent.click(screen.getByRole('button', { name: 'ONE EPIC' }))
    const select = screen.getByLabelText('Epic')
    fireEvent.change(select, { target: { value: (select as HTMLSelectElement).options[(select as HTMLSelectElement).options.length - 1]!.value } })
    expect(screen.getAllByTestId('v2-row-title').map((e) => e.textContent)).toEqual(['theta in epic'])
  })
})

describe('RowsV2 saved view delete', () => {
  const personal = { name: 'mine', source: 'personal' as const, view: null, viewEpic: null, groupBy: 'none' as never, sort: null, filter: '' }
  const viewsApi = (): ViewsApi => ({ list: vi.fn(async () => [personal]), save: vi.fn(async () => undefined), remove: vi.fn(async () => undefined), publish: vi.fn(async () => undefined), viewer: vi.fn(async () => ({ role: 'maintainer' as const })) })

  it('asks inline before it deletes, and Cancel keeps the view', async () => {
    const api = viewsApi()
    mount(ROWS, {}, { viewsApi: api })
    fireEvent.click(await screen.findByRole('button', { name: 'Delete view mine' }))
    fireEvent.click(screen.getByRole('button', { name: 'No' }))
    expect(api.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete view mine' }))
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete' }))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('mine', 'personal'))
  })
})

describe('RowsV2 ?filter= URL', () => {
  it('narrows to the repo the URL names', () => {
    const other = present(makeRow({ n: 60, state: needs('answer'), over: { title: 'other repo card', repo: 'x/y' } }), actions('answer', ['answer']))
    mount([...ROWS, other], {}, { urlFilter: { repo: 'x/y' } })
    expect(screen.getAllByTestId('v2-row-title').map((e) => e.textContent)).toEqual(['other repo card'])
  })
})

describe('RowsV2 epic chip and thread mark', () => {
  it('titles the epic label of the id cell with the epic name', () => {
    const row = blocked(70, 'epic child', { epicCode: 'E2', epic: { key: 'epic:o/r#9' as never, title: 'Big epic', url: '' } })
    mount([row])
    expect(screen.getByText('E2').getAttribute('title')).toBe('Big epic')
  })

  it('links the live thread mark in the note line of a running row', () => {
    const row = present(makeRow({ n: 71, state: working, over: { title: 'live one', threadUrl: 'https://t3.example.test/live', threadStartedAt: ago(0) } }), actions(undefined, ['thread-on-this', 'stop']))
    mount([row])
    const link = within(screen.getByTestId('v2-row')).getByRole('link', { name: 'cloud ↗' })
    expect(link.getAttribute('href')).toBe('https://t3.example.test/live')
  })
})

describe('RowsV2 New section', () => {
  it('lists newly arrived rows above Blocked and Clear empties the list', () => {
    const fresh = present(makeRow({ n: 80, state: needs('answer'), annotations: { new: true }, over: { title: 'fresh arrival' } }), actions('answer', ['answer']))
    mount([...ROWS, fresh])
    const section = screen.getByTestId('v2-new')
    expect(section.textContent).toContain('fresh arrival')
    fireEvent.click(within(section).getByRole('button', { name: 'Clear' }))
    expect(screen.queryByTestId('v2-new')).toBeNull()
  })

  it('prints a state that starts with "In" or "Input" without a second IN', () => {
    const input = present(makeRow({ n: 81, state: needs('answer'), annotations: { new: true }, over: { title: 'asks input' } }), actions('answer', ['answer']))
    const review = present(makeRow({ n: 82, state: working, annotations: { new: true }, over: { title: 'in review row' } }), actions(undefined, ['open']))
    review.presentation = { ...review.presentation, need: undefined, section: 'waiting', label: 'In review' } as typeof review.presentation
    mount([input, review])
    const text = screen.getByTestId('v2-new').textContent ?? ''
    expect(text).toContain('INPUT')
    expect(text).not.toContain('IN INPUT')
    expect(text).toContain('IN REVIEW')
    expect(text).not.toContain('IN IN REVIEW')
  })

  it('lists each new row as a button that expands the row, scrolls to it and focuses its disclosure button (docketship#5474)', () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    const fresh = present(makeRow({ n: 83, state: needs('answer'), annotations: { new: true }, over: { title: 'fresh button row' } }), actions('answer', ['answer']))
    mount([...ROWS, fresh])
    const item = within(screen.getByTestId('v2-new')).getByRole('button', { name: /fresh button row/ })
    fireEvent.click(item)
    const row = screen.getAllByTestId('v2-row').find((r) => r.textContent?.includes('fresh button row')) as HTMLElement
    const toggle = within(row).getByTestId('v2-row-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(scroll).toHaveBeenCalled()
    expect(document.activeElement).toBe(toggle)
  })

  it('draws no New section when nothing is new', () => {
    mount()
    expect(screen.queryByTestId('v2-new')).toBeNull()
  })
})

describe('RowsV2 self-heal count', () => {
  const dropHub = (): void => { for (let el = document.getElementById('picker-hub-config'); el !== null; el = document.getElementById('picker-hub-config')) el.remove() }
  afterEach(() => { dropHub(); vi.unstubAllGlobals() })

  it('shows the last 24 h repairs in the status line and opens the list', async () => {
    const el = document.createElement('script')
    el.id = 'picker-hub-config'
    el.type = 'application/json'
    el.textContent = JSON.stringify({ url: 'https://hub.example.test', token: 't0k' })
    document.body.append(el)
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(healFixture), { status: 200 }))
    mount()
    const count = await screen.findByRole('button', { name: /self-heals/i })
    expect(count.textContent).toMatch(/3/)
    expect(screen.queryByRole('list', { name: /self-heals/i })).toBeNull()
    fireEvent.click(count)
    const list = screen.getByRole('list', { name: /self-heals/i })
    expect(list.textContent).toContain('record-not-final')
    expect(list.textContent).toContain('Mark the record pending again')
    expect(within(list).getByRole('link', { name: 'story #2701' }).getAttribute('href')).toBe('https://github.com/docketship/docketship/issues/2701')
  })

  const addHub = (): void => {
    const el = document.createElement('script')
    el.id = 'picker-hub-config'
    el.type = 'application/json'
    el.textContent = JSON.stringify({ url: 'https://hub.example.test', token: 't0k' })
    document.body.append(el)
  }

  it('says the count was not read when the first read fails, and Retry reads it', async () => {
    addHub()
    let up = false
    vi.stubGlobal('fetch', async () => (up ? new Response(JSON.stringify(healFixture), { status: 200 }) : new Response('{}', { status: 500 })))
    mount()
    expect((await screen.findByTestId('v2-heal')).textContent).toContain('Self-heals: not read')
    expect(screen.getAllByTestId('v2-row').length).toBeGreaterThan(0)
    up = true
    fireEvent.click(screen.getByRole('button', { name: 'Retry reading self-heals' }))
    expect((await screen.findByRole('button', { name: /self-heals, last 24 h: 3/i }))).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry reading self-heals' })).toBeNull()
  })

  it('keeps the last count and marks its time when a later read fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      addHub()
      let up = true
      vi.stubGlobal('fetch', async () => { if (!up) throw new TypeError('Failed to fetch'); return new Response(JSON.stringify(healFixture), { status: 200 }) })
      mount()
      await screen.findByRole('button', { name: /self-heals, last 24 h: 3$/i })
      up = false
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      await waitFor(() => expect(screen.getByTestId('v2-heal').textContent).toMatch(/last 24 h: 3 · as of \d\d:\d\d/))
    } finally {
      vi.useRealTimers()
    }
  })

  it('draws nothing on a page with no hub config', () => {
    dropHub()
    mount()
    expect(screen.queryByRole('button', { name: /self-heals/i })).toBeNull()
  })
})

describe('RowsV2 empty sections name the next step', () => {
  it('words each empty section by what it holds, and links Ready to start to Needs', () => {
    mount([])
    expect(screen.getByText('Nothing waits on you.')).toBeTruthy()
    expect(screen.getByText('No thread is running. Start one from Ready to start.')).toBeTruthy()
    const ready = screen.getByText(/No story is ready\. Approve a story on/)
    expect(within(ready).getByRole('link', { name: 'Needs' }).getAttribute('href')).toBe('/needs')
    expect(screen.queryByText('Nothing here.')).toBeNull()
  })
})

// docketship#5458: counts, honest empty states, refresh and act linearizability, the autostart read and the saved-view save.
describe('RowsV2 counts under a text filter (docketship#5458)', () => {
  const runner = (n: number, title: string, machine: string): PageRow => present(makeRow({ n, state: working, over: { title, threadStartedAt: ago(0.01), threadMachine: machine } }), actions(undefined, ['open', 'thread-on-this', 'stop']))

  it('keeps the status line, the Running panel and the Sections panel on one count while the text filter narrows the rows', () => {
    mount([...ROWS, runner(22, 'second running', 'Host One')])
    fireEvent.change(screen.getByLabelText('Filter by title or id'), { target: { value: 'alpha' } })
    expect(screen.getByTestId('v2-status').textContent).toContain('2 threads running across 1 project')
    expect(screen.getByTestId('v2-running-now').textContent).toBe('2 NOW')
    expect(screen.getByRole('region', { name: 'Sections' }).textContent).toContain('Running2')
    expect(screen.getByRole('region', { name: 'Running threads' }).textContent).toContain('HOST ONE 2')
  })

  it('names the machines past the second as +N other', () => {
    mount([runner(31, 'a1', 'Alpha'), runner(32, 'a2', 'Alpha'), runner(33, 'a3', 'Alpha'), runner(34, 'b1', 'Beta'), runner(35, 'b2', 'Beta'), runner(36, 'c1', 'Gamma'), runner(37, 'd1', 'Delta')])
    const text = screen.getByRole('region', { name: 'Running threads' }).textContent ?? ''
    expect(text).toContain('ALPHA 3')
    expect(text).toContain('BETA 2')
    expect(text).toContain('+2 other')
    expect(text).not.toContain('GAMMA')
  })

  it('draws no +N other when two machines or fewer run threads', () => {
    mount()
    expect(screen.getByRole('region', { name: 'Running threads' }).textContent).not.toContain('other')
  })
})

describe('RowsV2 states that are not "nothing here" (docketship#5458)', () => {
  it('says ROWS NOT READ and draws no empty-section line, CLEAR or zero before the first read lands', () => {
    mount([], {}, { firstLoadFailure: 'reconnecting' })
    const panel = screen.getByRole('region', { name: 'Rows' })
    expect(screen.getByTestId('v2-status').textContent).toContain('ROWS NOT READ')
    expect(panel.textContent).not.toContain('Nothing waits on you.')
    expect(panel.textContent).not.toContain('No thread is running.')
    expect(panel.textContent).not.toContain('No story is ready.')
    expect(panel.textContent).not.toContain('Nothing here.')
    expect(screen.queryByText('CLEAR')).toBeNull()
    const sections = screen.getByRole('region', { name: 'Sections' }).textContent ?? ''
    for (const line of ['Blocked on you–', 'Running–', 'Ready to start–']) expect(sections).toContain(line)
  })

  it('says NO REPOS IN VIEW, not CLEAR, when the repo filter selects no repo', () => {
    history.replaceState(null, '', '/rows?repos=')
    mount()
    const status = screen.getByTestId('v2-status')
    expect(status.textContent).toContain('NO REPOS IN VIEW')
    expect(status.getAttribute('data-state')).not.toBe('CLEAR')
    expect(status.textContent).not.toContain('0 BLOCKED ON YOU')
    const panel = screen.getByRole('region', { name: 'Rows' })
    expect(panel.textContent).not.toContain('Nothing waits on you.')
    expect(panel.textContent).toContain('No repo is in view')
  })

  it('says no repo is in view on a built-in view, not "Nothing here."', () => {
    history.replaceState(null, '', '/rows?repos=')
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'PRS' }))
    expect(screen.getByRole('region', { name: 'Rows' }).textContent).not.toContain('Nothing here.')
    expect(screen.getByRole('region', { name: 'Rows' }).textContent).toContain('No repo is in view')
  })

  it('still says CLEAR when the rows loaded and nothing waits', () => {
    mount([present(makeRow({ n: 21, over: { title: 'delta ready' } }), actions('start', ['start']))])
    expect(screen.getByTestId('v2-status').getAttribute('data-state')).toBe('CLEAR')
  })
})

describe('RowsV2 Refresh reports a failed read (docketship#5458)', () => {
  it('shows the failure and never Refreshed when the rows read fails', async () => {
    const loadRows = vi.fn().mockRejectedValue(new Error('hub 503'))
    mount(ROWS, { loadRows } as Partial<PageApi>)
    const refresh = screen.getByTestId('v2-refresh')
    fireEvent.click(refresh)
    await waitFor(() => expect(screen.getAllByText(/hub 503/)).toHaveLength(1))
    expect(screen.getByTestId('v2-refresh').textContent).not.toContain('Refreshed')
  })

  it('shows Refreshed once the rows read succeeds', async () => {
    mount()
    fireEvent.click(screen.getByTestId('v2-refresh'))
    await waitFor(() => expect(screen.getByTestId('v2-refresh').textContent).toContain('Refreshed'))
  })
})

describe('RowsV2 a confirmed press updates the rows before it reads Done (docketship#5458)', () => {
  const settleRow = (title: string): PageRow => present(makeRow({ n: 90, state: needs('answer'), over: { title, filedAt: ago(2), updatedAt: ago(2), threadUrl: 'https://t3.example.test/90' } }), actions('settle', ['settle', 'thread-on-this']))
  const health = (): PageHealth => makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString() })

  it('holds Done until the rows the hub holds after the press are on the page and in the cache', async () => {
    let release: () => void = () => undefined
    const after = settleRow('settled card')
    const loadRows = vi.fn(() => new Promise<{ rows: PageRow[]; health: PageHealth }>((resolve) => { release = () => resolve({ rows: [after], health: health() }) }))
    const { api } = mount([settleRow('settle me')], { loadRows } as Partial<PageApi>)
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(loadRows).toHaveBeenCalled())
    expect(vi.mocked(api.act).mock.invocationCallOrder[0]).toBeLessThan(loadRows.mock.invocationCallOrder[0] as number)
    expect(screen.getByTestId('v2-row-note').textContent).not.toBe('Done')
    expect(screen.queryByText('settled card')).toBeNull()
    release()
    await waitFor(() => expect(screen.getByText('settled card')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('v2-row-note').textContent).toBe('Done'))
    expect(localStorage.getItem(CACHE_KEY)).toContain('settled card')
  })

  it('still reads Done when the rows read after the press fails', async () => {
    const loadRows = vi.fn(async () => { throw new Error('hub 503') })
    mount([settleRow('settle me')], { loadRows } as Partial<PageApi>)
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(screen.getByTestId('v2-row-note').textContent).toBe('Done'))
    expect(screen.queryByTestId('v2-toast')).toBeNull()
  })

  it('does not read the rows again after a refused press', async () => {
    const loadRows = vi.fn(async () => ({ rows: [settleRow('settle me')], health: health() }))
    mount([settleRow('settle me')], { loadRows, act: vi.fn(async () => ({ ok: false, status: 409, message: 'not now' })) } as Partial<PageApi>)
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    await waitFor(() => expect(screen.getAllByText(/not now/).length).toBeGreaterThan(0))
    expect(loadRows).not.toHaveBeenCalled()
  })
})

describe('RowsV2 autostart follows the page read (docketship#5458)', () => {
  const state = (paused: boolean) => ({ paused, startsThisHour: 0, perHour: 5, running: 1, ready: 1 })
  afterEach(() => vi.useRealTimers())

  it('re-reads autostart after Pause and shows what the read says', async () => {
    const load = vi.fn().mockResolvedValueOnce(state(false)).mockResolvedValue(state(true))
    const { autostart } = mount(ROWS, {}, { autostartLoad: load as never })
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    await waitFor(() => expect(within(screen.getByTestId('v2-more')).getByText('auto ▾')).toBeTruthy())
    fireEvent.click(screen.getByTestId('v2-autostart'))
    await waitFor(() => expect(autostart.setPaused).toHaveBeenCalledWith(true))
    await waitFor(() => expect(within(screen.getByTestId('v2-more')).getByText('paused ▾')).toBeTruthy())
    expect(load.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('lets the next 30 s poll replace the state a press showed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const load = vi.fn().mockResolvedValueOnce(state(false)).mockResolvedValueOnce(state(true)).mockResolvedValue(state(false))
    mount(ROWS, {}, { autostartLoad: load as never })
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    await act(async () => { await Promise.resolve() })
    fireEvent.click(screen.getByTestId('v2-autostart'))
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByTestId('v2-status').textContent).toContain('autostart paused')
    await act(async () => { vi.advanceTimersByTime(30_000) })
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('v2-status').textContent).toContain('autostart auto')
  })
})

describe('RowsV2 saving a view (docketship#5458)', () => {
  const viewsApi = (save: ViewsApi['save']): ViewsApi => ({ list: vi.fn(async () => []), save, remove: vi.fn(async () => undefined), publish: vi.fn(async () => undefined), viewer: vi.fn(async () => ({ role: 'maintainer' as const })) })

  it('keeps the typed name open and shows the failure when the save fails', async () => {
    const save = vi.fn(async () => { throw new Error('views store is read-only') })
    mount(ROWS, {}, { viewsApi: viewsApi(save) })
    fireEvent.click(screen.getByRole('button', { name: 'SAVE VIEW' }))
    const input = screen.getByLabelText('View name') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'SAVE' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('views store is read-only'))
    expect((screen.getByLabelText('View name') as HTMLInputElement).value).toBe('mine')
  })

  it('closes the name input once the save lands', async () => {
    const save = vi.fn(async () => undefined)
    mount(ROWS, {}, { viewsApi: viewsApi(save) })
    fireEvent.click(screen.getByRole('button', { name: 'SAVE VIEW' }))
    fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'SAVE' }))
    await waitFor(() => expect(screen.queryByLabelText('View name')).toBeNull())
    expect(save).toHaveBeenCalledWith('mine', expect.anything())
  })
})

describe('RowsV2 NEW and ONE EPIC respect the repo filter (docketship#5458)', () => {
  it('leaves a New row of a repo the filter hides out of the New list', () => {
    const fresh = (n: number, title: string, repo: string): PageRow => present(makeRow({ n, state: needs('answer'), annotations: { new: true }, over: { title, repo } }), actions('answer', ['answer']))
    history.replaceState(null, '', '/rows?repos=o/r')
    mount([fresh(80, 'fresh mine', 'o/r'), fresh(81, 'fresh hidden', 'x/y')])
    const section = screen.getByTestId('v2-new')
    expect(section.textContent).toContain('fresh mine')
    expect(section.textContent).not.toContain('fresh hidden')
    expect(within(section).getByText('1')).toBeTruthy()
  })

  it('offers only the epics of repos in view in the One epic select', () => {
    const inEpic = (n: number, repo: string, epic: string): PageRow => makeRow({ n, over: { title: `child ${n}`, repo, epic: { key: `epic:${repo}#${n}` as never, title: epic, url: '' } } })
    history.replaceState(null, '', '/rows?repos=o/r')
    mount([inEpic(50, 'o/r', 'Epic in view'), inEpic(51, 'x/y', 'Epic hidden')])
    fireEvent.click(screen.getByRole('button', { name: 'ONE EPIC' }))
    const labels = Array.from((screen.getByLabelText('Epic') as HTMLSelectElement).options).map((o) => o.textContent)
    expect(labels).toContain('Epic in view')
    expect(labels).not.toContain('Epic hidden')
  })
})

// docketship#5471: fixed-height rows clip zoomed text, the SIGNAL column is narrower than UNREADABLE, and the row menu hangs off the left edge of a phone.
describe('RowsV2 layout at 1024 and 390 px', () => {
  const rect = (left: number, right: number): DOMRect => ({ left, right, top: 0, bottom: 100, width: right - left, height: 100, x: left, y: 0, toJSON: () => ({}) }) as DOMRect
  const sonnet = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
  const auto = { threshold: 70, table: { menial: { claude: sonnet, openrouter: sonnet }, 'daily-coding': { claude: sonnet, openrouter: sonnet }, 'daily-general': { claude: sonnet, openrouter: sonnet }, deep: { claude: sonnet, openrouter: sonnet } } }
  const providers = { providers: [{ instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', reasoning: { optionId: 'effort', levels: [{ id: 'high', label: 'high' }], defaultLevel: 'high' } }] }], runtimeModes: ['approval-required'], defaults: { modelSelection: null, runtimeMode: 'approval-required' }, auto }
  const withAttempts = (room: number | null) => ({ loadProviders: vi.fn(async () => providers), attemptRoom: vi.fn(async () => room) }) as unknown as Partial<PageApi> & { loadProviders: ReturnType<typeof vi.fn>; attemptRoom: ReturnType<typeof vi.fn> }
  const menuAt = (left: number, right: number, innerWidth: number): HTMLElement => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'menu' ? rect(left, right) : rect(0, 0) })
    mount([ROWS[3]!])
    return menuOf('delta ready')
  }
  afterEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  })

  it('gives a row a minimum height, so wrapped or zoomed text grows the row and is not cut off', () => {
    mount([ROWS[3]!])
    const row = rowOf('delta ready')
    expect(row.style.minHeight).toBe('58px')
    expect(row.style.height).toBe('')
  })

  it('gives the SIGNAL column room for UNREADABLE (10 characters, 63 px in 10 px Space Mono bold)', () => {
    mount([ROWS[3]!])
    const tracks = (screen.getByText('SIGNAL').parentElement as HTMLElement).style.gridTemplateColumns
    expect(Number(tracks.match(/^70px minmax\(0, 1fr\) (\d+)px /)?.[1])).toBeGreaterThanOrEqual(64)
  })

  it('shifts a menu that hangs past the left edge of a 390 px screen back inside it', () => {
    const menu = menuAt(-70, 150, 390)
    expect(menu.style.transform).toBe('translateX(78px)')
  })

  it('shifts a menu that hangs past the right edge back inside it', () => {
    const menu = menuAt(300, 520, 390)
    expect(menu.style.transform).toBe('translateX(-138px)')
  })

  it('leaves a menu that fits where it is, and never makes it wider than the screen', () => {
    const menu = menuAt(900, 1120, 1280)
    expect(menu.style.transform).toBe('')
    expect(menu.style.maxWidth).toBe('calc(100vw - 16px)')
  })

  it('indents the Start N attempts chooser by a class, so a phone can drop the 82 px', async () => {
    const over = withAttempts(5)
    mount([ROWS[3]!], over)
    await waitFor(() => expect(over.loadProviders).toHaveBeenCalled())
    fireEvent.click(await within(menuOf('delta ready')).findByRole('menuitem', { name: 'Start N attempts' }))
    const chooser = screen.getByTestId('v2-attempts-chooser')
    expect(chooser.classList.contains('v2-row-indent')).toBe(true)
    expect(chooser.style.paddingLeft).toBe('')
  })
})

// docketship#5472 (interface rule 4): first paint is the layout at final size, and cached or last-good data stays up, marked, while a fresh read runs.
describe('Rows skeletons and stale-while-revalidate (docketship#5472)', () => {
  const DAY = 86_400_000
  const openMore = (): HTMLElement => {
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    return screen.getByTestId('v2-more')
  }
  const flowSummary = (stories: number): LifecycleSummary => ({
    stories, stageMoves: [], topPaths: [], slowestPaths: [], loops: [], flags: [],
    needsYou: { entries: 0, totalMs: 0, byStatus: [], byCause: [] },
    stuck: [{ subject: 'o/r#12', stage: 'Building', label: 'stalled', reason: 'no activity', ageMs: 2 * DAY, limitMs: DAY }],
    board: [{ stage: 'Building', label: 'working', count: 3 }],
    boardStatuses: [],
  })

  it('draws the FlowBoard as skeleton columns while the lifecycle read hangs, with no LOADING text', () => {
    render(<FlowBoard load={() => new Promise<never>(() => undefined)} />)
    const flow = screen.getByTestId('v2-flow')
    expect(within(flow).getAllByTestId('v2-skeleton').length).toBeGreaterThan(0)
    expect(flow.textContent).not.toMatch(/loading/i)
  })

  it('keeps the last range\'s board under "Updating…" while the next range reads, then swaps it', async () => {
    let settle: (v: LifecycleSummary) => void = () => undefined
    let calls = 0
    const load = vi.fn((_q: unknown) => (++calls === 1 ? Promise.resolve(flowSummary(9)) : new Promise<LifecycleSummary>((resolve) => { settle = resolve })))
    render(<FlowBoard load={load} />)
    expect(await screen.findByText(/9 STORIES · LAST 30 DAYS/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '7D' }))
    expect(screen.getByTestId('v2-updating').textContent).toBe('Updating…')
    expect(screen.getAllByTestId('v2-board-count').length).toBe(7)
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
    expect(screen.getByText(/9 STORIES · LAST 30 DAYS/)).toBeTruthy()
    settle(flowSummary(4))
    expect(await screen.findByText(/4 STORIES · LAST 7 DAYS/)).toBeTruthy()
    expect(screen.queryByTestId('v2-updating')).toBeNull()
  })

  it('lists each tab with roving focus, ArrowLeft and ArrowRight and Home and End, and owns one tabpanel (docketship#5474)', async () => {
    render(<FlowBoard load={vi.fn(async (_q: unknown) => flowSummary(9))} />)
    await screen.findByText(/9 STORIES/)
    const [flowTab, stuckTab, boardTab] = screen.getAllByRole('tab') as [HTMLElement, HTMLElement, HTMLElement]
    expect(boardTab.getAttribute('aria-selected')).toBe('true')
    expect([flowTab, stuckTab, boardTab].map((t) => t.getAttribute('tabindex'))).toEqual(['-1', '-1', '0'])
    const panel = screen.getByRole('tabpanel')
    expect(panel.getAttribute('aria-labelledby')).toBe(boardTab.id)
    expect(boardTab.getAttribute('aria-controls')).toBe(panel.id)
    boardTab.focus()
    fireEvent.keyDown(boardTab, { key: 'ArrowLeft' })
    expect(stuckTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(stuckTab)
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(stuckTab.id)
    fireEvent.keyDown(stuckTab, { key: 'ArrowRight' })
    fireEvent.keyDown(boardTab, { key: 'ArrowRight' })
    expect(flowTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(flowTab)
    fireEvent.keyDown(flowTab, { key: 'End' })
    expect(boardTab.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(boardTab, { key: 'Home' })
    expect(flowTab.getAttribute('aria-selected')).toBe('true')
  })

  it('clears the old range\'s board and says so when the new range\'s read fails', async () => {
    let calls = 0
    const load = vi.fn(async (_q: unknown) => {
      if (++calls > 1) throw new Error('lifecycle down')
      return flowSummary(9)
    })
    render(<FlowBoard load={load} />)
    await screen.findByText(/9 STORIES/)
    fireEvent.click(screen.getByRole('button', { name: '90D' }))
    expect((await screen.findByRole('alert')).textContent).toContain('lifecycle down')
    expect(screen.queryByTestId('v2-board-count')).toBeNull()
    expect(screen.queryByTestId('v2-updating')).toBeNull()
  })

  it('draws skeleton lines in an open row\'s log while the log read hangs', async () => {
    vi.mocked(fetchRowLog).mockImplementation(() => new Promise<never>(() => undefined))
    try {
      mount()
      const more = openMore()
      fireEvent.click(within(more).getByRole('switch', { name: /Row log/ }))
      fireEvent.click(screen.getAllByTestId('v2-row')[0] as HTMLElement)
      const log = await waitFor(() => {
        const found = document.querySelector('.v2-ex-log')
        if (found === null) throw new Error('no row log yet')
        return found as HTMLElement
      })
      expect(within(log).getByTestId('v2-skeleton')).toBeTruthy()
      expect(within(log).queryByTestId('v2-row-log')).toBeNull()
    } finally {
      vi.mocked(fetchRowLog).mockImplementation(async () => ROW_LOG)
    }
  })

  it('marks cached rows "cached · syncing…" until a live snapshot lands, then clears the mark', async () => {
    let emit: (e: unknown) => void = () => undefined
    const { api } = mount(ROWS, { connectRows: vi.fn((onEvent: (e: unknown) => void) => { emit = onEvent; return () => undefined }) } as Partial<PageApi>, { cached: true })
    expect(screen.getByTestId('v2-read-marker').textContent).toBe('cached · syncing…')
    expect(api.connectRows).toHaveBeenCalled()
    act(() => emit({ type: 'snapshot', payload: { rows: ROWS, health: makeHealth({ asOf: NOW }) } }))
    await waitFor(() => expect(screen.queryByTestId('v2-read-marker')).toBeNull())
  })

  it('shows no cached mark for rows the page read live', () => {
    mount()
    expect(screen.queryByTestId('v2-read-marker')).toBeNull()
  })
})

// docketship#5473 (interface rules 7 and 8): secondary and saved views sit behind one press each, a saved view keeps Needs me and the sort, and an empty state offers its next step.
describe('RowsV2 toolbar groups and empty-state actions (#5473)', () => {
  const stored = { name: 'mine', source: 'personal' as const, view: null, viewEpic: null, groupBy: 'state' as const, sort: null, filter: '', needsMe: false, oldestFirst: false }
  const views = (list: unknown[], save = vi.fn(async () => undefined)): ViewsApi => ({ list: vi.fn(async () => list as never), save, remove: vi.fn(async () => undefined), publish: vi.fn(async () => undefined), viewer: vi.fn(async () => ({ role: 'maintainer' as const })) })

  it('shows Default, Needs me, Everything and PRs, and keeps Fires, Stale and One epic behind More views', () => {
    mount(ROWS, {}, { themeStorage: memoryStorage() })
    for (const name of ['DEFAULT', 'NEEDS ME', 'EVERYTHING', 'PRS']) expect(screen.getByRole('button', { name })).toBeTruthy()
    for (const name of ['FIRES', 'STALE', 'ONE EPIC']) expect(screen.queryByRole('button', { name })).toBeNull()
    const more = screen.getByRole('button', { name: 'More views' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(more)
    for (const name of ['FIRES', 'STALE', 'ONE EPIC']) expect(screen.getByRole('button', { name })).toBeTruthy()
  })

  it('remembers the open More views group for the viewer', () => {
    const themeStorage = memoryStorage()
    mount(ROWS, {}, { themeStorage })
    fireEvent.click(screen.getByRole('button', { name: 'More views' }))
    cleanup()
    mount(ROWS, {}, { themeStorage })
    expect(screen.getByRole('button', { name: 'FIRES' })).toBeTruthy()
  })

  it('keeps the chosen secondary view on screen when its group is closed', () => {
    mount(ROWS, {}, { themeStorage: memoryStorage() })
    fireEvent.click(screen.getByRole('button', { name: 'More views' }))
    fireEvent.click(screen.getByRole('button', { name: 'STALE' }))
    fireEvent.click(screen.getByRole('button', { name: 'More views' }))
    expect(screen.getByRole('button', { name: 'STALE' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('lists the saved views behind a Saved views press', async () => {
    mount(ROWS, {}, { themeStorage: memoryStorage(), viewsApi: views([stored]) })
    const press = await screen.findByRole('button', { name: 'Saved views (1)' })
    expect(screen.queryByRole('button', { name: 'MINE' })).toBeNull()
    fireEvent.click(press)
    expect(screen.getByRole('button', { name: 'MINE' })).toBeTruthy()
  })

  it('saves Needs me and the sort order into a saved view', async () => {
    const save = vi.fn(async () => undefined)
    mount(ROWS, {}, { viewsApi: views([], save) })
    fireEvent.click(screen.getByRole('button', { name: 'NEEDS ME' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sort by age' }))
    fireEvent.click(screen.getByRole('button', { name: 'SAVE VIEW' }))
    fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'newest' } })
    fireEvent.click(screen.getByRole('button', { name: 'SAVE' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('newest', expect.objectContaining({ needsMe: false, oldestFirst: false })))
  })

  it('restores Needs me and the sort order from a saved view', async () => {
    mount(ROWS, {}, { viewsApi: views([stored]) })
    expect(screen.getByRole('button', { name: 'NEEDS ME' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(await screen.findByRole('button', { name: 'MINE' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'NEEDS ME' }).getAttribute('aria-pressed')).toBe('false'))
    expect(screen.getByRole('button', { name: 'Sort by age' }).textContent).toContain('NEWEST FIRST')
  })

  it('names a row that opens a thread "Open thread" and a row that asks questions "Answer questions"', () => {
    mount(ROWS)
    const opens = screen.getAllByRole('button', { name: 'Open thread' })
    const answers = screen.getAllByRole('button', { name: 'Answer questions' })
    expect(opens.length).toBeGreaterThan(0)
    expect(answers.length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  })

  it('offers Clear filter when the filter text matches no row, and lists the rows again after it', () => {
    mount(ROWS)
    fireEvent.change(screen.getByLabelText('Filter by title or id'), { target: { value: 'zzz-no-match' } })
    const panel = screen.getByRole('region', { name: 'Rows' })
    expect(panel.textContent).toContain('No row matches the filter.')
    fireEvent.click(within(panel).getByRole('button', { name: 'Clear filter' }))
    expect(screen.getAllByTestId('v2-row-title').length).toBeGreaterThan(0)
    expect(panel.textContent).not.toContain('No row matches the filter.')
  })

  it('offers Show all repos when no repo is in view, and lists the rows after it', () => {
    history.replaceState(null, '', '/rows?repos=')
    mount()
    const panel = screen.getByRole('region', { name: 'Rows' })
    expect(panel.textContent).toContain('No repo is in view')
    fireEvent.click(within(panel).getByRole('button', { name: 'Show all repos' }))
    expect(panel.textContent).not.toContain('No repo is in view')
    expect(screen.getAllByTestId('v2-row-title').length).toBeGreaterThan(0)
  })

  it('offers Back to the default view when a built-in view lists nothing', () => {
    mount([blocked(1, 'only card')])
    fireEvent.click(screen.getByRole('button', { name: 'PRS' }))
    const panel = screen.getByRole('region', { name: 'Rows' })
    expect(panel.textContent).toContain('Nothing here.')
    fireEvent.click(within(panel).getByRole('button', { name: 'Back to the default view' }))
    expect(screen.getAllByTestId('v2-row-title').map((e) => e.textContent)).toContain('only card')
  })
})
