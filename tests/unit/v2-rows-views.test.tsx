// @vitest-environment jsdom
// The /v2 Rows GROUP control (STATE / EPIC / DEPS) and FLOW chip, and the Epic, Deps and Flow bodies (reqts/mockups/v2-subpages/rows-views.html).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LifecycleSummary } from '../../packages/core/src/story-lifecycle.js'
import type { PageRow } from '../../src/core/page-rows-types.js'
import type { RowState } from '../../src/core/model.js'
import type { PageApi } from '../../src/page/page-state.js'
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
const DAY = 86_400_000
const done: RowState = { kind: 'idle', facts: { kind: 'closed', how: 'done', reviewItems: [] }, t3: 'ok' }
const open = (n: number): { ref: string; state: 'open' } => ({ ref: `o/r#${n}`, state: 'open' })
const epicRef = { key: 'epic:o/r#1', title: 'Epic one', url: 'https://github.com/o/r/issues/1' }

const ROWS: PageRow[] = [
  makeRow({ n: 1, kind: 'epic', over: { title: 'Epic one', children: [open(2), open(3)] } }),
  makeRow({ n: 2, over: { title: 'story two', epic: epicRef } }),
  makeRow({ n: 3, state: done, over: { title: 'story three', epic: epicRef } }),
  makeRow({ n: 4, over: { title: 'story four no epic' } }),
  makeRow({ n: 10, over: { title: 'dep root' } }),
  makeRow({ n: 11, over: { title: 'dep middle', blockedBy: [open(10)] } }),
  makeRow({ n: 12, over: { title: 'dep leaf', blockedBy: [open(10), open(11)] } }),
]

const SUMMARY: LifecycleSummary = {
  stories: 9,
  stageMoves: [],
  topPaths: [],
  slowestPaths: [],
  loops: [],
  flags: [],
  needsYou: { entries: 0, totalMs: 0, byStatus: [], byCause: [] },
  stuck: [{ subject: 'o/r#12', stage: 'Building', label: 'stalled', reason: 'no activity', ageMs: 2 * DAY, limitMs: DAY }],
  board: [
    { stage: 'Building', label: 'working', count: 3 },
    { stage: 'Merge', label: 'queued', count: 2 },
    { stage: 'Done', label: 'working', count: 4 },
  ],
  boardStatuses: [
    { stage: 'Needs you', status: 'Answer', count: 2 },
    { stage: 'Held', status: 'Hold', count: 1 },
  ],
}

function mount(storage = memoryStorage()) {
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
  const loadLifecycle = vi.fn(async (_q: LifecycleQuery) => SUMMARY)
  const autostart = { load: vi.fn(async () => ({ paused: false, startsThisHour: 0, perHour: 5, running: 0, ready: 1 })), setPaused: vi.fn(async () => undefined) }
  const props = { initial: { rows: ROWS, health }, api, askWhy: vi.fn(async () => ({ threadId: 't' })), now: () => NOW, storage: memoryStorage(), selectionStorage: storage, themeStorage: memoryStorage({ 'picker.v2.open.rows.more-views': '1' }), autostart, loadLifecycle }
  const view = render(<RowsV2 {...props} />)
  return { storage, loadLifecycle, ...view, props }
}

const group = (name: string): HTMLElement => within(screen.getByRole('group', { name: 'Group by' })).getByRole('button', { name })

beforeEach(() => history.replaceState(null, '', '/v2/rows'))
afterEach(cleanup)

describe('Rows GROUP control', () => {
  it('shows STATE, EPIC and DEPS beside SAVE VIEW with STATE pressed, and a FLOW chip', () => {
    mount()
    expect(group('STATE').getAttribute('aria-pressed')).toBe('true')
    expect(group('EPIC').getAttribute('aria-pressed')).toBe('false')
    expect(group('DEPS').getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: 'FLOW' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'SAVE VIEW' })).toBeTruthy()
  })

  it('keeps the section list in STATE', () => {
    mount()
    expect(screen.getByTestId('v2-blocked-count')).toBeTruthy()
    expect(screen.queryByTestId('v2-epic-header')).toBeNull()
  })

  it('persists the choice in the selection storage the current page uses, and restores it on remount', () => {
    const first = mount()
    fireEvent.click(group('DEPS'))
    expect(first.storage.getItem('picker.groupBy')).toBe('deps')
    first.unmount()
    mount(first.storage)
    expect(group('DEPS').getAttribute('aria-pressed')).toBe('true')
  })
})

describe('EPIC body', () => {
  it('draws a header per epic with handle area, issue, title, progress and count, and a group for rows without an epic', () => {
    mount()
    fireEvent.click(group('EPIC'))
    const heads = screen.getAllByTestId('v2-epic-header')
    expect(heads.length).toBe(2)
    const first = heads[0] as HTMLElement
    expect(first.textContent).toContain('#1')
    expect(first.textContent).toContain('Epic one')
    expect(first.textContent).toContain('1/2 done')
    expect(within(first).getByTestId('v2-epic-bar')).toBeTruthy()
    expect(screen.getByText('Rows without an epic')).toBeTruthy()
    expect(screen.getByText('story two')).toBeTruthy()
    expect(screen.getByText('story four no epic')).toBeTruthy()
  })
})

describe('DEPS body', () => {
  it('draws one card per open story and epic and one arrow per blocker edge, the secondary blocker dashed', () => {
    mount()
    fireEvent.click(group('DEPS'))
    const cards = screen.getAllByTestId('v2-dep-card')
    expect(cards.map((c) => c.getAttribute('data-node-id')).sort()).toEqual(['o/r#1', 'o/r#10', 'o/r#11', 'o/r#12', 'o/r#2', 'o/r#4'])
    const arrows = document.querySelectorAll('[data-testid="v2-dep-arrow"]')
    expect(arrows.length).toBe(3)
    expect(document.querySelectorAll('[data-testid="v2-dep-arrow"][data-kind="secondary"]').length).toBe(1)
  })

  it('highlights the blockers and unblocks of a tapped card and toggles SHOW DONE', () => {
    mount()
    fireEvent.click(group('DEPS'))
    fireEvent.click(screen.getAllByTestId('v2-dep-card').find((c) => c.getAttribute('data-node-id') === 'o/r#11') as HTMLElement)
    const chain = (id: string): string | null => screen.getAllByTestId('v2-dep-card').find((c) => c.getAttribute('data-node-id') === id)?.getAttribute('data-chain') ?? null
    expect(chain('o/r#10')).toBe('up')
    expect(chain('o/r#12')).toBe('down')
    const showDone = screen.getByRole('button', { name: 'SHOW DONE' })
    expect(showDone.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(showDone)
    expect(showDone.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByTestId('v2-dep-card').length).toBe(7)
  })
})

describe('FLOW body', () => {
  it('shows the board with seven columns and their counts, and persists the choice', async () => {
    const first = mount()
    fireEvent.click(screen.getByRole('button', { name: 'FLOW' }))
    await waitFor(() => expect(document.querySelectorAll('[data-board-stage]').length).toBe(7))
    const count = (stage: string): string => within(document.querySelector(`[data-board-stage="${stage}"]`) as HTMLElement).getByTestId('v2-board-count').textContent ?? ''
    expect([count('Building'), count('Merge'), count('Done'), count('Needs you'), count('Held')]).toEqual(['3', '2', '4', '2', '1'])
    expect(screen.getByRole('tab', { name: 'BOARD' }).getAttribute('aria-selected')).toBe('true')
    // a stalled story sits past its stage's usual dwell: an amber card
    expect(document.querySelector('[data-board-stage="Building"] [data-warn="true"]')).not.toBeNull()
    expect(first.storage.getItem('picker.view')).toBe('flow')
    first.unmount()
    mount(first.storage)
    await waitFor(() => expect(document.querySelectorAll('[data-board-stage]').length).toBe(7))
  })

  it('reads the range from the 7D, 30D and 90D buttons and switches tabs', async () => {
    const { loadLifecycle } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'FLOW' }))
    await waitFor(() => expect(loadLifecycle).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: '30D' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '7D' }))
    await waitFor(() => expect(loadLifecycle).toHaveBeenCalledTimes(2))
    const since = Date.parse(loadLifecycle.mock.calls[1]?.[0].since ?? '')
    expect(Date.now() - since).toBeGreaterThanOrEqual(7 * DAY - 60_000)
    expect(Date.now() - since).toBeLessThan(8 * DAY)
    expect(screen.getByRole('button', { name: '7D' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('tab', { name: 'STUCK' }))
    expect(await screen.findByText('no activity')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'FLOW' }))
    expect(document.querySelector('[data-testid="v2-flow-tab"]')).not.toBeNull()
  })
})

// docketship#5458: the toolbar is one state machine. A click on STATE, EPIC, DEPS, FLOW or a built-in chip lands in exactly one rendered view.
describe('Rows toolbar state machine (docketship#5458)', () => {
  const chip = (name: string): HTMLElement => screen.getByRole('button', { name })
  const panelText = (): string => screen.getByRole('region', { name: 'Rows' }).textContent ?? ''
  const openFlow = async (): Promise<void> => {
    fireEvent.click(chip('FLOW'))
    await screen.findByTestId('v2-flow')
  }

  it.each([
    ['STATE', 'v2-blocked-count'],
    ['EPIC', 'v2-epics'],
    ['DEPS', 'v2-deps'],
  ])('leaves FLOW when %s is clicked and draws only that view', async (name, testId) => {
    mount()
    await openFlow()
    fireEvent.click(group(name))
    expect(screen.queryByTestId('v2-flow')).toBeNull()
    expect(screen.getByTestId(testId)).toBeTruthy()
    expect(chip('FLOW').getAttribute('aria-pressed')).toBe('false')
    expect(group(name).getAttribute('aria-pressed')).toBe('true')
  })

  it.each(['PRS', 'FIRES', 'STALE', 'DEFAULT'])('leaves the EPIC body when %s is clicked', (name) => {
    const { storage } = mount()
    fireEvent.click(group('EPIC'))
    expect(screen.getByTestId('v2-epics')).toBeTruthy()
    fireEvent.click(chip(name))
    expect(screen.queryByTestId('v2-epics')).toBeNull()
    expect(group('STATE').getAttribute('aria-pressed')).toBe('true')
    expect(storage.getItem('picker.groupBy')).toBe('state')
  })

  it.each(['PRS', 'FIRES', 'STALE', 'DEFAULT'])('leaves the DEPS body when %s is clicked', (name) => {
    mount()
    fireEvent.click(group('DEPS'))
    expect(screen.getByTestId('v2-deps')).toBeTruthy()
    fireEvent.click(chip(name))
    expect(screen.queryByTestId('v2-deps')).toBeNull()
    expect(group('STATE').getAttribute('aria-pressed')).toBe('true')
  })

  it('shows the section heading and count only in the STATE grouping', () => {
    mount()
    expect(panelText()).toContain('BLOCKED ON YOU')
    fireEvent.click(group('EPIC'))
    expect(panelText()).not.toContain('BLOCKED ON YOU')
    expect(screen.queryByTestId('v2-blocked-count')).toBeNull()
    expect(within(screen.getByRole('region', { name: 'Rows' })).getByRole('heading', { name: 'EPIC' })).toBeTruthy()
    fireEvent.click(group('DEPS'))
    expect(panelText()).not.toContain('BLOCKED ON YOU')
    expect(within(screen.getByRole('region', { name: 'Rows' })).getByRole('heading', { name: 'DEPS' })).toBeTruthy()
  })

  it('names the FLOW view in the panel heading instead of Blocked on you', async () => {
    mount()
    await openFlow()
    expect(panelText()).not.toContain('BLOCKED ON YOU')
    expect(within(screen.getByRole('region', { name: 'Rows' })).getByRole('heading', { name: 'FLOW' })).toBeTruthy()
  })

  it('draws no BACK TO BLOCKED ON YOU link on FLOW, EPIC or DEPS after a section was soloed', async () => {
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'SHOW ›' })[0] as HTMLElement)
    expect(screen.getByRole('button', { name: '‹ BACK TO BLOCKED ON YOU' })).toBeTruthy()
    await openFlow()
    expect(screen.queryByRole('button', { name: '‹ BACK TO BLOCKED ON YOU' })).toBeNull()
    fireEvent.click(group('EPIC'))
    expect(screen.queryByRole('button', { name: '‹ BACK TO BLOCKED ON YOU' })).toBeNull()
    fireEvent.click(group('DEPS'))
    expect(screen.queryByRole('button', { name: '‹ BACK TO BLOCKED ON YOU' })).toBeNull()
  })

  it('starts the sections again from the full list once a soloed section was left', () => {
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'SHOW ›' })[0] as HTMLElement)
    fireEvent.click(group('EPIC'))
    fireEvent.click(group('STATE'))
    expect(screen.queryByRole('button', { name: '‹ ALL SECTIONS' })).toBeNull()
    expect(screen.queryByRole('button', { name: '‹ BACK TO BLOCKED ON YOU' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'SHOW ›' }).length).toBeGreaterThan(0)
  })

  it('keeps a built-in view\'s filter out of the EPIC body by dropping the view when EPIC is chosen', () => {
    mount()
    fireEvent.click(chip('STALE'))
    expect(chip('STALE').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(group('EPIC'))
    expect(chip('STALE').getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByTestId('v2-epics')).toBeTruthy()
  })
})
