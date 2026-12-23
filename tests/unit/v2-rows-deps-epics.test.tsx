// @vitest-environment jsdom
// /v2/rows Group by Deps draws epic rows as nodes beside story rows, one edge per `blockedBy` link (#5168; mockup reqts/mockups/v2-subpages/rows-views.html).
import { onlyReposOn } from '../helpers/repo-switches.js'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRow } from '../../src/core/page-rows-types.js'
import type { RowState } from '../../src/core/model.js'
import type { LifecycleSummary } from '../../packages/core/src/story-lifecycle.js'
import type { PageApi } from '../../src/page/page-state.js'
import type { RowUrlFilter } from '../../src/page/row-url-filter.js'
import type { LifecycleQuery } from '../../src/page/story-lifecycle-api.js'
import { RowsV2 } from '../../src/page/v2/rows-v2.js'
import { makeHealth, makeRow } from '../helpers/page-row.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import './../helpers/test-owner.js'

vi.mock('../../src/page/api.js', () => ({ fetchRowLog: vi.fn(async () => ''), fetchRowFiles: vi.fn(async () => []) }))

// The components project runs with isolate: false (#2495, #5257): drop the module cache so the next file in the worker imports its own api.js, not this mock.
afterAll(() => {
  vi.resetModules()
})

const NOW = '2026-12-01T12:00:00.000Z'
const done: RowState = { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [] }, t3: 'ok' }
const open = (n: number): { ref: string; state: 'open' } => ({ ref: `o/r#${n}`, state: 'open' })
const epicRef = { key: 'epic:o/r#1', title: 'Epic one', url: 'https://github.com/o/r/issues/1' }

// Epic 1 holds stories 2 and 3 (3 is done). Epic 5 waits on epic 1. Story 6 waits on epic 5. Story 7 waits on stories 2 and 6. Story 8 has no link.
const ROWS: PageRow[] = [
  makeRow({ n: 1, kind: 'epic', over: { title: 'Epic one', children: [open(2), open(3)] } }),
  makeRow({ n: 2, over: { title: 'story two', epic: epicRef } }),
  makeRow({ n: 3, state: done, over: { title: 'story three', epic: epicRef } }),
  makeRow({ n: 5, kind: 'epic', over: { title: 'Epic five', blockedBy: [open(1)] } }),
  makeRow({ n: 6, over: { title: 'story six', blockedBy: [open(5)] } }),
  makeRow({ n: 7, over: { title: 'story seven', blockedBy: [open(2), open(6)] } }),
  makeRow({ n: 8, over: { title: 'story eight' } }),
]

function mount() {
  const health = makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString() })
  const api = {
    loadRows: vi.fn(async () => ({ rows: ROWS, health })),
    connectRows: vi.fn(() => () => undefined),
    act: vi.fn(async () => ({ ok: true, status: 200, result: null })),
    refresh: vi.fn(async () => undefined),
    loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: ['approval-required'], defaults: { modelSelection: null, runtimeMode: 'auto' } })),
    loadPrefs: vi.fn(async () => ({})),
    savePref: vi.fn(async () => undefined),
  } as unknown as PageApi
  const autostart = { load: vi.fn(async () => ({ paused: false, startsThisHour: 0, perHour: 5, running: 0, ready: 1 })), setPaused: vi.fn(async () => undefined) }
  return render(<RowsV2 initial={{ rows: ROWS, health }} api={api} askWhy={vi.fn(async () => ({ threadId: 't' }))} now={() => NOW} storage={memoryStorage()} selectionStorage={memoryStorage()} autostart={autostart} />)
}

const group = (name: string): HTMLElement => within(screen.getByRole('group', { name: 'Group by' })).getByRole('button', { name })

beforeEach(() => history.replaceState(null, '', '/v2/rows'))
afterEach(cleanup)

describe('/v2/rows Group by Deps with epics', () => {
  it('draws one node per story and epic row and one edge per blockedBy link with SHOW DONE on', () => {
    mount()
    fireEvent.click(group('DEPS'))
    fireEvent.click(screen.getByRole('button', { name: 'SHOW DONE' }))
    const ids = screen.getAllByTestId('v2-dep-card').map((c) => c.getAttribute('data-node-id'))
    expect(ids.sort()).toEqual(['o/r#1', 'o/r#2', 'o/r#3', 'o/r#5', 'o/r#6', 'o/r#7', 'o/r#8'])
    const edges = [...document.querySelectorAll('[data-testid="v2-dep-arrow"]')].map((a) => a.getAttribute('data-edge'))
    expect(edges.sort()).toEqual(['o/r#1->o/r#5', 'o/r#2->o/r#7', 'o/r#5->o/r#6', 'o/r#6->o/r#7'])
  })

  it('draws an open epic that blocks a story as a node, not as "not in the open rows"', () => {
    mount()
    fireEvent.click(group('DEPS'))
    expect(screen.queryByText(/is not in the open rows/)).toBeNull()
    expect(screen.getByText('Epic five')).toBeTruthy()
  })
})

describe('/v2/rows Group by Epic with the same rows', () => {
  it('lists each story under its epic header and the unlinked story under Rows without an epic', () => {
    mount()
    fireEvent.click(group('EPIC'))
    const heads = screen.getAllByTestId('v2-epic-header')
    expect((heads[0] as HTMLElement).textContent).toContain('Epic one')
    expect((heads[0] as HTMLElement).textContent).toContain('1/2 done')
    expect(screen.getByText('Rows without an epic')).toBeTruthy()
    expect(screen.getByText('story two')).toBeTruthy()
    expect(screen.getByText('story eight')).toBeTruthy()
  })
})

// docketship#5458: every body of the Rows page applies the repo filter and the page URL's filter, and DEPS flags a dependency cycle.
describe('/v2/rows bodies respect the repo and URL filters (docketship#5458)', () => {
  const epicIn = (n: number, repo: string, title: string, children: number[]): PageRow => makeRow({ n, kind: 'epic', over: { repo, title, key: `epic:${repo}#${n}` as never, children: children.map((c) => ({ ref: `${repo}#${c}`, state: 'open' as const })) } })
  const storyIn = (n: number, repo: string, title: string, epic: PageRow | null, over: Partial<PageRow> = {}, state?: RowState): PageRow =>
    makeRow({ n, ...(state === undefined ? {} : { state }), over: { repo, title, key: `story:${repo}#${n}` as never, ...(epic === null ? {} : { epic: { key: epic.key, title: epic.title, url: '' } }), ...over } })
  const doneOpen = (repo: string, n: number): { ref: string; state: 'open' } => ({ ref: `${repo}#${n}`, state: 'open' })

  const eMine = epicIn(1, 'o/r', 'Epic mine', [2, 3])
  const eOther = epicIn(5, 'x/y', 'Epic other', [6, 7])
  const eOtherFinished = epicIn(8, 'x/y', 'Epic other finished', [9])
  const MIXED: PageRow[] = [
    eMine,
    storyIn(2, 'o/r', 'mine open', eMine),
    storyIn(3, 'o/r', 'mine done', eMine, {}, done),
    eOther,
    storyIn(6, 'x/y', 'other open', eOther),
    storyIn(7, 'x/y', 'other done', eOther, {}, done),
    eOtherFinished,
    storyIn(9, 'x/y', 'other finished done', eOtherFinished, {}, done),
  ]

  function mountRows(rows: PageRow[], extra: { urlFilter?: RowUrlFilter | null; loadLifecycle?: (q: LifecycleQuery) => Promise<LifecycleSummary> } = {}) {
    const health = makeHealth({ asOf: new Date(Date.parse(NOW) - 4_000).toISOString() })
    const api = {
      loadRows: vi.fn(async () => ({ rows, health })),
      connectRows: vi.fn(() => () => undefined),
      act: vi.fn(async () => ({ ok: true, status: 200, result: null })),
      refresh: vi.fn(async () => undefined),
      loadProviders: vi.fn(async () => ({ providers: [], runtimeModes: ['approval-required'], defaults: { modelSelection: null, runtimeMode: 'auto' } })),
      loadPrefs: vi.fn(async () => ({})),
      savePref: vi.fn(async () => undefined),
    } as unknown as PageApi
    const autostart = { load: vi.fn(async () => ({ paused: false, startsThisHour: 0, perHour: 5, running: 0, ready: 1 })), setPaused: vi.fn(async () => undefined) }
    return render(<RowsV2 initial={{ rows, health }} api={api} askWhy={vi.fn(async () => ({ threadId: 't' }))} now={() => NOW} storage={memoryStorage()} selectionStorage={memoryStorage()} autostart={autostart} urlFilter={extra.urlFilter ?? null} {...(extra.loadLifecycle === undefined ? {} : { loadLifecycle: extra.loadLifecycle })} />)
  }

  afterEach(() => localStorage.clear())

  it('leaves out an epic of a repo the filter hides, even when it has done stories, and keeps a finished epic of a repo in view', () => {
    history.replaceState(null, '', '/v2/rows')
    onlyReposOn('o/r')
    mountRows(MIXED)
    fireEvent.click(group('EPIC'))
    const heads = screen.getAllByTestId('v2-epic-header').map((h) => h.textContent ?? '')
    expect(heads).toHaveLength(1)
    expect(heads[0]).toContain('Epic mine')
    expect(screen.queryByText('Epic other')).toBeNull()
    expect(screen.queryByText('Epic other finished')).toBeNull()
  })

  it('shows a finished epic of a repo in view when no filter is active', () => {
    mountRows(MIXED)
    fireEvent.click(group('EPIC'))
    expect(screen.getByText('Epic other finished')).toBeTruthy()
  })

  it('drops an epic whose stories the text filter matches none of, instead of keeping its done count', () => {
    mountRows(MIXED)
    fireEvent.click(group('EPIC'))
    fireEvent.change(screen.getByLabelText('Filter by title or id'), { target: { value: 'mine open' } })
    const heads = screen.getAllByTestId('v2-epic-header').map((h) => h.textContent ?? '')
    expect(heads).toHaveLength(1)
    expect(heads[0]).toContain('Epic mine')
  })

  it('narrows the EPIC body to the repo the page URL names', () => {
    mountRows(MIXED, { urlFilter: { repo: 'x/y' } })
    fireEvent.click(group('EPIC'))
    const text = screen.getByTestId('v2-epics').textContent ?? ''
    expect(text).toContain('other open')
    expect(text).not.toContain('mine open')
  })

  it('narrows the DEPS cards to the repo filter and to the page URL', () => {
    history.replaceState(null, '', '/v2/rows')
    onlyReposOn('o/r')
    mountRows(MIXED)
    fireEvent.click(group('DEPS'))
    expect(screen.getAllByTestId('v2-dep-card').map((c) => c.getAttribute('data-node-id'))).toEqual(['o/r#1', 'o/r#2'])
    cleanup()
    onlyReposOn('o/r', 'x/y')
    mountRows(MIXED, { urlFilter: { repo: 'x/y' } })
    fireEvent.click(group('DEPS'))
    expect(screen.getAllByTestId('v2-dep-card').map((c) => c.getAttribute('data-node-id')).every((id) => id?.startsWith('x/y#'))).toBe(true)
  })

  it('draws a dismissible chip for the page URL filter and lists every row again once it is dismissed', () => {
    history.replaceState(null, '', '/v2/rows?repo=x/y&need=answer')
    mountRows(MIXED, { urlFilter: { repo: 'x/y', need: 'answer' } })
    const chip = screen.getByTestId('v2-url-filter')
    expect(chip.textContent).toContain('x/y')
    expect(chip.textContent?.toLowerCase()).toContain('answer')
    fireEvent.click(within(chip).getByRole('button', { name: 'Clear the URL filter' }))
    expect(screen.queryByTestId('v2-url-filter')).toBeNull()
    expect(location.search).not.toContain('need=')
    expect(location.search).not.toContain('repo=x/y')
    fireEvent.click(group('EPIC'))
    expect(screen.getByTestId('v2-epics').textContent).toContain('mine open')
  })

  it('draws no URL filter chip when the URL names no filter', () => {
    mountRows(MIXED)
    expect(screen.queryByTestId('v2-url-filter')).toBeNull()
  })

  it('draws every project\'s rows without an epic under one header, with no duplicate React key', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const inQ = (n: number, title: string): PageRow => makeRow({ n, over: { title, project: '/q', key: `story:o/q#${n}` as never, repo: 'o/q' } })
    mountRows([makeRow({ n: 40, over: { title: 'alone in p' } }), inQ(41, 'alone in q')])
    fireEvent.click(group('EPIC'))
    expect(screen.getAllByText('Rows without an epic')).toHaveLength(1)
    expect(screen.getByText('alone in p')).toBeTruthy()
    expect(screen.getByText('alone in q')).toBeTruthy()
    const duplicate = errors.mock.calls.some((call) => String(call[0]).includes('same key'))
    errors.mockRestore()
    expect(duplicate).toBe(false)
  })

  it('reads the lifecycle of the one repo the filter shows, or of the repo the page URL names', async () => {
    const SUMMARY = { stories: 0, stageMoves: [], topPaths: [], slowestPaths: [], loops: [], flags: [], needsYou: { entries: 0, totalMs: 0, byStatus: [], byCause: [] }, stuck: [], board: [], boardStatuses: [] } as LifecycleSummary
    const load = vi.fn(async (_q: LifecycleQuery) => SUMMARY)
    history.replaceState(null, '', '/v2/rows')
    onlyReposOn('o/r')
    mountRows(MIXED, { loadLifecycle: load })
    fireEvent.click(screen.getByRole('button', { name: 'FLOW' }))
    await waitFor(() => expect(load).toHaveBeenCalled())
    expect(load.mock.calls.at(-1)?.[0].repo).toBe('o/r')
    cleanup()
    load.mockClear()
    history.replaceState(null, '', '/v2/rows')
    localStorage.clear()
    mountRows(MIXED, { loadLifecycle: load, urlFilter: { repo: 'x/y' } })
    fireEvent.click(screen.getByRole('button', { name: 'FLOW' }))
    await waitFor(() => expect(load).toHaveBeenCalled())
    expect(load.mock.calls.at(-1)?.[0].repo).toBe('x/y')
  })

  it('reads the lifecycle of every repo when the filter shows all of them, and says so when it shows some', async () => {
    const SUMMARY = { stories: 0, stageMoves: [], topPaths: [], slowestPaths: [], loops: [], flags: [], needsYou: { entries: 0, totalMs: 0, byStatus: [], byCause: [] }, stuck: [], board: [], boardStatuses: [] } as LifecycleSummary
    const load = vi.fn(async (_q: LifecycleQuery) => SUMMARY)
    const three = [...MIXED, storyIn(60, 'z/w', 'third repo story', null)]
    history.replaceState(null, '', '/v2/rows')
    onlyReposOn('o/r', 'x/y')
    mountRows(three, { loadLifecycle: load })
    fireEvent.click(screen.getByRole('button', { name: 'FLOW' }))
    await waitFor(() => expect(load).toHaveBeenCalled())
    expect(load.mock.calls.at(-1)?.[0].repo).toBeNull()
    expect(await screen.findByTestId('v2-flow-scope')).toBeTruthy()
    expect(screen.getByTestId('v2-flow-scope').textContent).toContain('every project')
  })

  it('flags the stories of a dependency cycle in DEPS and names them', () => {
    const a = makeRow({ n: 70, over: { title: 'cycle a', blockedBy: [doneOpen('o/r', 71)] } })
    const b = makeRow({ n: 71, over: { title: 'cycle b', blockedBy: [doneOpen('o/r', 70)] } })
    const c = makeRow({ n: 72, over: { title: 'not in the cycle', blockedBy: [doneOpen('o/r', 70)] } })
    mountRows([a, b, c])
    fireEvent.click(group('DEPS'))
    const flagged = screen.getAllByTestId('v2-dep-card').filter((card) => card.getAttribute('data-cycle') === 'true').map((card) => card.getAttribute('data-node-id')).sort()
    expect(flagged).toEqual(['o/r#70', 'o/r#71'])
    expect(screen.getByTestId('v2-dep-cycles').textContent).toContain('o/r#70')
    expect(screen.getByTestId('v2-dep-cycles').textContent).toContain('o/r#71')
    expect(screen.getByTestId('v2-dep-cycles').textContent).not.toContain('o/r#72')
    expect(document.querySelectorAll('[data-testid="v2-dep-arrow"][data-cycle="true"]').length).toBe(2)
  })

  it('draws no cycle note when the graph has none', () => {
    mountRows(MIXED)
    fireEvent.click(group('DEPS'))
    expect(screen.queryByTestId('v2-dep-cycles')).toBeNull()
  })
})
