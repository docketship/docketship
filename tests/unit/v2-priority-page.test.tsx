// @vitest-environment jsdom
// docketship#5082: the /v2/priority page reads the same order service as /priority and keeps its functions: repo choice, drag reorder, Select with move actions, and the blocker rule.
import { onlyReposOn } from '../helpers/repo-switches.js'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageRow, PageRowsPayload } from '../../src/core/page-rows-types.js'
import type { PageApi } from '../../src/page/page-state.js'
import type { OrderView, PriorityApi } from '../../src/page/priority-types.js'
import type { AttentionRow } from '../../src/core/attention.js'
import { snoozeUntil } from '../../src/page/snooze-until.js'
import { navHref } from '../../src/page/v2/frame.js'
import { PriorityV2 } from '../../src/page/v2/priority-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { storeOrders } from '../../src/page/v2/use-orders.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { makeHealth, makeRow, ready, waiting, type RowSpec } from '../helpers/page-row.js'
import { TEST_OWNER } from '../helpers/test-owner.js'
import { expectMoreMenuHoldsTheme } from '../helpers/v2-more-menu.js'

const WIDE_PX = 1440
afterEach(() => {
  cleanup()
  // The components test project shares one window across files.
  window.innerWidth = WIDE_PX
})

const A = 'acme/app'
const ref = (n: number): string => `${A}#${n}`

const view = (stories: string[] = [ref(10), ref(11), ref(12)], version = 1): OrderView => ({
  order: { repo: A, version, epics: [{ epic: ref(1), stories }, { epic: ref(2), stories: [ref(20)] }, { epic: ref(3), stories: [30, 31, 32, 33, 34].map(ref) }] },
  epics: {
    [ref(1)]: { number: 1, title: 'EPIC: Alpha: the first outcome', url: 'u1', phase: null, closed: [{ number: 5, title: 'done five', url: 'u5' }, { number: 6, title: 'done six', url: 'u6' }, { number: 7, title: 'done seven', url: 'u7' }] },
    [ref(2)]: { number: 2, title: 'EPIC: Beta', url: 'u2', phase: null, closed: [] },
    [ref(3)]: { number: 3, title: 'EPIC: Gamma', url: 'u3', phase: null, closed: [] },
  },
  stories: Object.fromEntries([
    [ref(10), { number: 10, title: 'ten', url: 'u10', labels: ['story'], epic: ref(1), blockedBy: [] as string[], state: 'ready' as const, note: null }],
    [ref(11), { number: 11, title: 'eleven', url: 'u11', labels: ['story', 'bug'], epic: ref(1), blockedBy: [ref(10)], state: 'blocked' as const, note: null }],
    [ref(12), { number: 12, title: 'twelve', url: 'u12', labels: ['story'], epic: ref(1), blockedBy: [], state: 'needs-you' as const, note: null }],
    ...[30, 31, 32, 33, 34].map((n) => [ref(n), { number: n, title: `g${n}`, url: `u${n}`, labels: ['story'], epic: ref(3), blockedBy: [] as string[], state: 'ready' as const, note: null }] as const),
    [ref(20), { number: 20, title: 'twenty', url: 'u20', labels: ['story'], epic: ref(2), blockedBy: [], state: 'needs-you' as const, note: null }],
  ]),
  cycles: [],
})

const otherView = (): OrderView => ({
  order: { repo: 'acme/lib', version: 4, epics: [{ epic: 'acme/lib#1', stories: ['acme/lib#2'] }] },
  epics: { 'acme/lib#1': { number: 1, title: 'EPIC: Library', url: 'ul1', phase: null, closed: [] } },
  stories: { 'acme/lib#2': { number: 2, title: 'lib story', url: 'ul2', labels: ['story'], epic: 'acme/lib#1', blockedBy: [], state: 'ready', note: null } },
  cycles: [],
})

function mount(over: Partial<PriorityApi> = {}, rows?: PageApi, now?: string, extra: Partial<ComponentProps<typeof PriorityV2>> = {}) {
  const api = {
    repos: vi.fn(async () => [A, 'acme/lib']),
    load: vi.fn(async (repo: string) => (repo === A ? view() : otherView())),
    save: vi.fn(async (_repo: string, order: OrderView['order']) => ({ ...view(order.epics[0]!.stories, order.version + 1) })),
    ...over,
  } as unknown as PriorityApi & { load: ReturnType<typeof vi.fn>; save: ReturnType<typeof vi.fn> }
  const askWhy = vi.fn(async () => ({ threadId: 'thread-1' }))
  const utils = render(
    <PriorityV2
      api={api}
      askWhy={askWhy}
      initialRepo={null}
      storage={memoryStorage()}
      {...(rows === undefined ? {} : { rows })}
      {...(now === undefined ? {} : { now: () => now })}
      {...extra}
    />,
  )
  return { api, askWhy, ...utils }
}

const storiesOf = (save: ReturnType<typeof vi.fn>, call = 0): string[] => (save.mock.calls[call]![1] as OrderView['order']).epics[0]!.stories

describe('PriorityV2 (docketship#5082)', () => {
  it('draws the status line, the repo tabs and the ranked epics from the order view', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    expect(api.load).toHaveBeenCalledWith(A)
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('RANKED')
    expect(status.textContent).toContain('3 epics · 9 open stories · autostart takes #10 next · 2 stories need you')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    expect(within(ranked).getByText('Alpha')).toBeTruthy()
    expect(within(ranked).getByText('Beta')).toBeTruthy()
    // 3 closed + 3 open: 50%; the bar title names the waiting story.
    expect(within(ranked).getByText('50', { exact: false }).textContent).toContain('50')
    expect(within(ranked).getByTitle(`3 of 6 stories closed, 1 waiting on ${TEST_OWNER.name}.`)).toBeTruthy()
    expect(within(ranked).getByText('3 LEFT')).toBeTruthy()
    // One label in both states: the short name, with owner/name as the tooltip.
    const selected = screen.getByRole('tab', { name: /^app\b/ })
    expect(selected.getAttribute('aria-selected')).toBe('true')
    expect(selected.getAttribute('title')).toBe('acme/app')
    expect(screen.getByRole('tab', { name: /^lib\b/ }).getAttribute('title')).toBe('acme/lib')
  })

  it('lists an epic of 3 stories or fewer in full, and a bigger one as its next 2 and "N more stories"', async () => {
    mount()
    await screen.findByText('Alpha')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    expect(within(ranked).getByText('twelve')).toBeTruthy()
    expect(within(ranked).getByText('g31')).toBeTruthy()
    expect(within(ranked).queryByText('g32')).toBeNull()
    fireEvent.click(within(ranked).getByRole('button', { name: '3 MORE STORIES ›' }))
    for (const n of [32, 33, 34]) expect(within(ranked).getByText(`g${n}`)).toBeTruthy()
  })

  it('opens a story title and a starts-next title in a new tab', async () => {
    mount()
    await screen.findByText('Alpha')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    const title = within(ranked).getByText('twelve').closest('a') as HTMLAnchorElement
    expect(title.getAttribute('target')).toBe('_blank')
    expect(title.getAttribute('rel')).toBe('noreferrer')
    const next = screen.getByRole('region', { name: 'Autostart queue' })
    expect((within(next).getByText('ten').closest('a') as HTMLAnchorElement).getAttribute('target')).toBe('_blank')
  })

  it('shows AFTER and the blocker on a blocked story, with the blocking rule as its tooltip', async () => {
    mount()
    await screen.findByText('Alpha')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    const chip = within(ranked).getByText('AFTER #10')
    expect(chip).toBeTruthy()
    const tip = within(ranked).getByRole('tooltip', { hidden: true })
    expect(tip.textContent).toContain('#11 waits on #10')
    expect(tip.textContent).toContain('A story never ranks above an open story that blocks it')
  })

  it('draws Starts next (ready stories by rank, with the epic) and Needs you (with REVIEW THE N)', async () => {
    mount()
    await screen.findByText('Alpha')
    const next = screen.getByRole('region', { name: 'Autostart queue' })
    expect(within(next).getByText('ten')).toBeTruthy()
    expect(within(next).getByText('g30')).toBeTruthy()
    expect(next.textContent).toContain('ALPHA · RANK 1')
    const needs = screen.getByRole('region', { name: 'Needs you' })
    expect(needs.textContent).toContain('twelve')
    // #20 is the last open story of Beta: answering it closes the epic.
    expect(needs.textContent).toContain('Closes Beta')
    const review = within(needs).getByRole('link', { name: /REVIEW THE 2/ })
    expect(review.getAttribute('href')).toBe(`/needs?repo=${A}`)
  })

  it('opens another repo from its tab and loads that repo', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('tab', { name: /lib/ }))
    expect(await screen.findByText('Library')).toBeTruthy()
    expect(api.load).toHaveBeenCalledWith('acme/lib')
  })

  it('moves the selected stories to the top and stores the order with the version it read', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    expect(screen.getByText('1 SELECTED')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Move to top' }))
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect(api.save.mock.calls[0]![0]).toBe(A)
    expect((api.save.mock.calls[0]![1] as OrderView['order']).version).toBe(1)
    expect(storiesOf(api.save)).toEqual([ref(12), ref(10), ref(11)])
  })

  it('moves the selection up and down one place from the Move above menu', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move above…' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Up one place' }))
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect(storiesOf(api.save)).toEqual([ref(10), ref(12), ref(11)])
  })

  it('moves the selection above a chosen story of its epic', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move above…' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Above #10/ }))
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect(storiesOf(api.save)).toEqual([ref(12), ref(10), ref(11)])
  })

  it('refuses a move that ranks a story above its blocker, names both, and stores nothing', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #11' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to top' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('#11 cannot rank above #10')
    expect(api.save).not.toHaveBeenCalled()
  })

  it('offers no Move to epic button, and says in text that a story stays in its epic (#5473)', async () => {
    mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    expect(screen.queryByRole('button', { name: /Move to epic/i })).toBeNull()
    expect(screen.getByText(/A story stays in its epic; change its parent on GitHub to move it\./)).toBeTruthy()
  })

  it('draws the repo scope as plain text, with no dropdown chevron and no control (#5473)', async () => {
    mount()
    await screen.findByText('Alpha')
    const scope = screen.getByText('One ranking per repo')
    expect(scope.tagName).toBe('SPAN')
    expect(scope.textContent).not.toContain('▾')
    expect(scope.closest('button')).toBeNull()
  })

  it('leaves Select with Cancel and clears the selection', async () => {
    mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('1 SELECTED')).toBeNull()
    expect(screen.getByRole('button', { name: 'Select' })).toBeTruthy()
  })

  it('reorders by dragging a story handle, the way /priority does', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    const rows = [...document.querySelectorAll<HTMLElement>('[data-story]')]
    rows.forEach((row, i) => {
      row.getBoundingClientRect = () => ({ x: 0, y: 100 + i * 40, top: 100 + i * 40, bottom: 140 + i * 40, left: 0, right: 900, width: 900, height: 40, toJSON: () => ({}) })
    })
    // Epic Alpha lists #10, #11, #12: drop #12 above #10.
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Drag #12' }), { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientY: 200 })
    fireEvent.pointerMove(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
    fireEvent.pointerUp(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect(storiesOf(api.save)[0]).toBe(ref(12))
  })

  it('reorders epics by dragging an epic handle', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    const epics = [...document.querySelectorAll<HTMLElement>('[data-epic]')]
    epics.forEach((el, i) => {
      el.getBoundingClientRect = () => ({ x: 0, y: 100 + i * 300, top: 100 + i * 300, bottom: 400 + i * 300, left: 0, right: 900, width: 900, height: 300, toJSON: () => ({}) })
    })
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Drag epic Beta' }), { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientY: 450 })
    fireEvent.pointerMove(window, { pointerType: 'mouse', pointerId: 1, clientY: 105 })
    fireEvent.pointerUp(window, { pointerType: 'mouse', pointerId: 1, clientY: 105 })
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect((api.save.mock.calls[0]![1] as OrderView['order']).epics.map((e) => e.epic)).toEqual([ref(2), ref(1), ref(3)])
  })

  it('shows the hub message and reloads the order when a write is refused', async () => {
    const api = {
      repos: vi.fn(async () => [A]),
      load: vi.fn(async () => view()),
      save: vi.fn(async () => { throw new Error('the order changed: reload') }),
    } as unknown as PriorityApi
    render(<PriorityV2 api={api} askWhy={vi.fn(async () => ({ threadId: 't' }))} initialRepo={null} storage={memoryStorage()} />)
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to top' }))
    expect((await screen.findByRole('alert')).textContent).toContain('the order changed: reload')
  })

  it('starts a thread about a panel with the panel text', async () => {
    const { askWhy } = mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the needs you panel in a new thread' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
    expect((askWhy.mock.calls[0] as unknown as [string])[0]).toContain('twelve')
  })

  it('says so when a repo has no open epic', async () => {
    const empty: OrderView = { order: { repo: A, version: 1, epics: [] }, epics: {}, stories: {}, cycles: [] }
    mount({ load: vi.fn(async () => empty) })
    expect(await screen.findByText('No open epics with open stories.')).toBeTruthy()
  })

  it('the nav PRIORITY link opens /priority', () => {
    expect(navHref('priority')).toBe('/priority')
  })
})

// Button feedback: Move to top shows a busy word and aria-busy while the order saves, then Moved; a refused save leaves the button usable.
describe('PriorityV2 button feedback', () => {
  it('Move to top is busy while the save runs, then reads Moved', async () => {
    let release: (value: OrderView) => void = () => undefined
    const held = new Promise<OrderView>((resolve) => { release = resolve })
    const { api } = mount({ save: vi.fn(() => held) as unknown as PriorityApi['save'] })
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to top' }))
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    const busy = await waitFor(() => {
      const button = screen.getByRole('button', { name: 'Move to top' })
      expect(button.getAttribute('aria-busy')).toBe('true')
      return button
    })
    expect(busy.textContent).toBe('MOVING…')
    expect(busy.querySelector('.v2-spin')).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Move above…' }) as HTMLButtonElement).disabled).toBe(true)
    release(view([ref(12), ref(10), ref(11)], 2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move to top' }).textContent).toBe('MOVED ✓'))
  })

  it('a refused save shows the message in red and leaves Move to top clickable', async () => {
    const { api } = mount({ save: vi.fn(async () => { throw new Error('the order changed: reload') }) as unknown as PriorityApi['save'] })
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to top' }))
    expect((await screen.findByRole('alert')).textContent).toContain('the order changed: reload')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Move to top' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.getByRole('button', { name: 'Move to top' }).getAttribute('aria-busy')).toBeNull()
    expect(api.save).toHaveBeenCalledTimes(1)
  })
})

/** Eleven one-story epics, so the ranked list runs past the 8 it draws first. */
const manyEpics = (): OrderView => {
  const nums = Array.from({ length: 11 }, (_, i) => 100 + i)
  return {
    order: { repo: A, version: 1, epics: nums.map((n) => ({ epic: ref(n), stories: [ref(n + 1000)] })) },
    epics: Object.fromEntries(nums.map((n) => [ref(n), { number: n, title: `EPIC: Epic${n}`, url: `u${n}`, phase: null, closed: [] }])),
    stories: Object.fromEntries(nums.map((n) => [ref(n + 1000), { number: n + 1000, title: `story${n}`, url: `u${n + 1000}`, labels: ['story'], epic: ref(n), blockedBy: [] as string[], state: 'ready' as const, note: null }])),
    cycles: [],
  }
}

describe('PriorityV2 width bands (docketship#5086)', () => {
  const at = (width: number): void => {
    window.innerWidth = width
  }

  it('keeps the 1440 markup and the first four epics open on a wide window', async () => {
    at(1440)
    mount({ load: vi.fn(async () => manyEpics()) as unknown as PriorityApi['load'] })
    await screen.findByText('Epic100')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    expect(within(ranked).getByRole('button', { name: 'Collapse Epic100' }).textContent).toBe('▾')
    expect(within(ranked).getByText('story103')).toBeTruthy()
    expect(within(ranked).queryByText('story104')).toBeNull()
    expect(within(ranked).getByRole('button', { name: '3 MORE EPICS ›' })).toBeTruthy()
  })

  it('at 768 draws the tablet chevrons, keeps four epics open and splits the rail into two columns', async () => {
    at(768)
    const { container } = mount({ load: vi.fn(async () => manyEpics()) as unknown as PriorityApi['load'] })
    await screen.findByText('Epic100')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    expect(within(ranked).getByRole('button', { name: 'Collapse Epic100' }).textContent).toBe('⌄')
    expect(within(ranked).getByRole('button', { name: 'Expand Epic104' }).textContent).toBe('›')
    expect(within(ranked).getByText('story103')).toBeTruthy()
    expect(within(ranked).queryByText('story104')).toBeNull()
    expect(within(ranked).getByRole('button', { name: '3 MORE EPICS ›' })).toBeTruthy()
    const rail = container.querySelector('.v2-pri-rail')
    expect(rail?.querySelectorAll('section').length).toBe(2)
  })

  it('at 390 opens two epics and shows 8 epics with SHOW N MORE, which lists the rest', async () => {
    at(390)
    mount({ load: vi.fn(async () => manyEpics()) as unknown as PriorityApi['load'] })
    await screen.findByText('Epic100')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    expect(within(ranked).getByText('story101')).toBeTruthy()
    expect(within(ranked).queryByText('story102')).toBeNull()
    expect(ranked.querySelectorAll('[data-epic]').length).toBe(8)
    expect(within(ranked).queryByText('Epic108')).toBeNull()
    fireEvent.click(within(ranked).getByRole('button', { name: 'SHOW 3 MORE EPICS ›' }))
    expect(ranked.querySelectorAll('[data-epic]').length).toBe(11)
    expect(within(ranked).getByText('Epic110')).toBeTruthy()
    expect(within(ranked).getByRole('button', { name: '‹ SHOW FEWER' })).toBeTruthy()
  })

  it('at 390 an epic row carries its rank for the "1. Name" label, and a drag handle for each epic and story', async () => {
    at(390)
    mount()
    await screen.findByText('Alpha')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    expect(within(ranked).getByRole('link', { name: 'Alpha' }).getAttribute('data-rank')).toBe('1')
    expect(within(ranked).getByRole('button', { name: 'Drag epic Alpha' })).toBeTruthy()
    expect(within(ranked).getByRole('button', { name: 'Drag #10' })).toBeTruthy()
  })

  it('the stylesheet steps down only at the 1100px rail edge and one pixel under the tablet and phone starts', () => {
    const css = readFileSync('src/page/v2/priority-v2.css', 'utf8')
    const queries = [...css.matchAll(/@media \(max-width: (\d+)px\)/g)].map((m) => Number(m[1]))
    expect([...new Set(queries)].sort((x, y) => y - x)).toEqual([1100, 1023, 719])
    expect(css.match(/@media/g)?.length).toBe(queries.length)
  })
})

describe('PriorityV2 MORE menu', () => {
  it('puts the page links in the frame menu, beside the theme switch at its foot', async () => {
    mount()
    expectMoreMenuHoldsTheme('Docs')
  })
})

/** A story row of the mounted repo, as the hub's `GET /api/rows` serves it. */
const storyRow = (n: number, spec: RowSpec = {}): PageRow => makeRow({ n, kind: 'story', state: ready, ...spec, over: { key: `story:${A}#${n}`, number: n, repo: A, title: `story ${n}`, url: `u${n}`, ...spec.over } })
const payload = (rows: PageRow[]): PageRowsPayload => ({ rows, health: makeHealth() })
const rowApi = (rows: PageRow[], act: PageApi['act'] = vi.fn(async () => ({ ok: true as const, status: 200 as const, result: {} }))) =>
  ({ loadRows: vi.fn(async () => payload(rows)), act } as unknown as PageApi & { loadRows: ReturnType<typeof vi.fn>; act: ReturnType<typeof vi.fn> })
const NOW = '2026-12-03T10:00:00-05:00'
const openMenu = (n: number): HTMLElement => {
  fireEvent.click(screen.getByRole('button', { name: `Actions for #${n}` }))
  return screen.getByRole('menu', { name: `Actions for #${n}` })
}

// The approved mockup draws no ⋯ on a story row, so the page had no way to act on the story it marks NEEDS YOU (the owner, 2026-12-03).
// The menu lists every action the hub presents for that row: the same list the Rows page's ⋯ shows.
describe('PriorityV2 story actions', () => {
  it('shows no ⋯ without the hub row reads', async () => {
    mount()
    await screen.findByText('Alpha')
    expect(screen.queryByRole('button', { name: /^Actions for #/ })).toBeNull()
  })

  it('lists the actions the hub presents for the story and sends the one pressed', async () => {
    const rows = rowApi([storyRow(11, { state: waiting })])
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    expect(within(menu).getByRole('menuitem', { name: 'Unblock' })).toBeTruthy()
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unblock' }))
    await waitFor(() => expect(rows.act).toHaveBeenCalledTimes(1))
    expect(rows.act.mock.calls[0]![0]).toBe(`story:${A}#11`)
    expect(rows.act.mock.calls[0]![1]).toBe('unblock')
  })

  // Live, 2026-12-04: Priority keyed a capitalised repo's stories by `acme/app#N` and the hub's rows by `story:Acme/App#N`, so none of its stories had a ⋯.
  it('finds the hub row of a repo whose owner has capitals', async () => {
    const rows = rowApi([storyRow(11, { state: waiting, over: { key: 'story:Acme/App#11', repo: 'Acme/App' } })])
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    expect(within(menu).getByRole('menuitem', { name: 'Unblock' })).toBeTruthy()
  })

  it('shows the hub reason on a disabled action and posts nothing', async () => {
    const row = storyRow(11)
    const disabled: PageRow = { ...row, presentation: { ...row.presentation, actions: [{ op: 'unblock', disabled: 'the epic is closed' }] } }
    const rows = rowApi([disabled])
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    const item = within(menu).getByRole('menuitem', { name: 'Unblock' })
    expect((item as HTMLButtonElement).disabled).toBe(true)
    expect(item.getAttribute('title')).toBe('the epic is closed')
    fireEvent.click(item)
    expect(rows.act).not.toHaveBeenCalled()
  })

  it('a link action opens the story on GitHub and posts nothing', async () => {
    const row = storyRow(11)
    const linked: PageRow = { ...row, presentation: { ...row.presentation, actions: [{ op: 'open-issue' }] } }
    const rows = rowApi([linked])
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    const link = within(menu).getByRole('menuitem', { name: 'Open issue' })
    expect(link.getAttribute('href')).toBe(`u11`)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(rows.act).not.toHaveBeenCalled()
  })

  it('asks before a press the hub marks with a question', async () => {
    const row = storyRow(11)
    const asking: PageRow = { ...row, presentation: { ...row.presentation, actions: [{ op: 'close', confirm: 'Close this story?' }] } }
    const rows = rowApi([asking])
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Close' }))
    const yes = within(menu).getByRole('menuitem', { name: 'Yes, close' })
    expect(yes.getAttribute('title')).toBe('Close this story?')
    expect(rows.act).not.toHaveBeenCalled()
    fireEvent.click(yes)
    await waitFor(() => expect(rows.act).toHaveBeenCalledTimes(1))
    expect(rows.act.mock.calls[0]![1]).toBe('close')
  })

  it('takes an answer in the menu, keeps the menu open while the box is used, and sends its text', async () => {
    const row = storyRow(12)
    const answering: PageRow = { ...row, presentation: { ...row.presentation, actions: [{ op: 'reply' }] } }
    const rows = rowApi([answering])
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(12))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Reply' }))
    // A click in the box stays inside the menu: the document's outside-click close must not swallow it.
    fireEvent.click(within(menu).getByRole('textbox', { name: 'Reply' }))
    expect(screen.getByRole('menu', { name: 'Actions for #12' })).toBeTruthy()
    fireEvent.change(within(menu).getByRole('textbox', { name: 'Reply' }), { target: { value: 'shipped in 5cb1955' } })
    fireEvent.click(within(menu).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(rows.act).toHaveBeenCalledTimes(1))
    expect(rows.act.mock.calls[0]![1]).toBe('reply')
    expect((rows.act.mock.calls[0]![2] as { text?: string }).text).toBe('shipped in 5cb1955')
  })

  it('snoozes until the chosen morning', async () => {
    // A blocked story is the one the hub presents Snooze for; a needs-you story's actions are its answer, its thread and Close.
    const rows = rowApi([storyRow(12, { state: waiting })])
    mount({}, rows, NOW)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(12))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Snooze' }))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Tomorrow' }))
    await waitFor(() => expect(rows.act).toHaveBeenCalledTimes(1))
    expect(rows.act.mock.calls[0]![1]).toBe('snooze')
    expect((rows.act.mock.calls[0]![2] as { until?: string | null }).until).toBe(snoozeUntil(1, new Date(NOW)))
  })

  it('re-reads the rows and the order after a press lands', async () => {
    const rows = rowApi([storyRow(11, { state: waiting })])
    const { api } = mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unblock' }))
    await waitFor(() => expect(rows.loadRows).toHaveBeenCalledTimes(2))
    expect(api.load.mock.calls.length).toBeGreaterThan(1)
  })

  it('keeps the menu open on a refusal and says what the hub answered', async () => {
    const refuse = vi.fn(async () => ({ ok: false as const, status: 409, message: 'the story moved on: reload' }))
    const rows = rowApi([storyRow(11, { state: waiting })], refuse as unknown as PageApi['act'])
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unblock' }))
    expect((await within(menu).findByRole('alert')).textContent).toContain('the story moved on: reload')
    expect(within(menu).getByRole('menuitem', { name: 'Unblock' })).toBeTruthy()
  })
})

describe('PriorityV2 build and hidden repos (docketship#5170)', () => {
  afterEach(() => history.replaceState(null, '', '/'))
  const needRow = (repo: string, n: number): AttentionRow => ({ repo, key: `story:${repo}#${n}`, kind: 'story', title: `Story ${n}`, updatedAt: '2026-11-01T00:00:00Z', presentation: { need: 'answer' } })

  it('shows the live build at the foot of the MORE menu as seven characters', async () => {
    mount({}, undefined, undefined, { loadBuild: async () => 'abcdef0123456789', loadAttention: async () => [] })
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    expect((await screen.findByTestId('v2-build')).textContent).toBe('Build abcdef0')
  })

  it('counts the owner-queue rows of repos the filter hides under the repo filter', async () => {
    history.replaceState(null, '', '/v2/priority')
    onlyReposOn('acme/app')
    mount({}, undefined, undefined, { loadBuild: async () => null, loadAttention: async () => [needRow('acme/app', 1), needRow('acme/lib', 2)] })
    expect((await screen.findByTestId('v2-hidden-needs')).textContent).toBe('1 hidden need you')
  })

  it('shows no count when the filter hides no waiting row', async () => {
    mount({}, undefined, undefined, { loadBuild: async () => null, loadAttention: async () => [needRow('acme/app', 1)] })
    await screen.findByText('Alpha')
    expect(screen.queryByTestId('v2-hidden-needs')).toBeNull()
  })

  it('draws young cached orders at once, then reads them again every 60 seconds and redraws', async () => {
    forgetReads()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      storeOrders([A], { [A]: view() }, Date.now())
      const { api } = mount({ repos: vi.fn(async () => [A]), load: vi.fn(async () => view([ref(10), ref(11), ref(12), ref(13)], 2)) })
      expect(screen.getByText('Alpha')).toBeTruthy()
      expect(api.load).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(api.load).toHaveBeenCalledWith(A)
      expect(api.repos).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      forgetReads()
    }
  })

  // Review of #5449: a refused save rolled back to the view the drag began on, so the page showed the old order beside "it is reloaded".
  it('shows the reloaded order when the pre-save read finds a newer one, and sends no save', async () => {
    forgetReads()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      storeOrders([A], { [A]: view() }, Date.now())
      const { api } = mount({ repos: vi.fn(async () => [A]), load: vi.fn(async () => view([ref(11), ref(12), ref(10)], 2)) })
      vi.setSystemTime(Date.now() + 45_000)
      await screen.findByText('Alpha')
      const rows = [...document.querySelectorAll<HTMLElement>('[data-story]')]
      rows.forEach((row, i) => {
        row.getBoundingClientRect = () => ({ x: 0, y: 100 + i * 40, top: 100 + i * 40, bottom: 140 + i * 40, left: 0, right: 900, width: 900, height: 40, toJSON: () => ({}) })
      })
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Drag #12' }), { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientY: 200 })
      fireEvent.pointerMove(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
      fireEvent.pointerUp(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
      await new Promise((r) => setTimeout(r, 50))
      expect(api.save).not.toHaveBeenCalled()
      expect([...document.querySelectorAll<HTMLElement>('[data-story]')].map((el) => el.getAttribute('data-story')).slice(0, 3)).toEqual([ref(11), ref(12), ref(10)])
    } finally {
      vi.useRealTimers()
      forgetReads()
    }
  })

  it('reads the orders again before a save when the cached ones are older than 30 seconds', async () => {
    forgetReads()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      storeOrders([A], { [A]: view() }, Date.now())
      const { api } = mount({ repos: vi.fn(async () => [A]), load: vi.fn(async () => view([ref(10), ref(11), ref(12)], 1)) })
      vi.setSystemTime(Date.now() + 45_000)
      await screen.findByText('Alpha')
      const rows = [...document.querySelectorAll<HTMLElement>('[data-story]')]
      rows.forEach((row, i) => {
        row.getBoundingClientRect = () => ({ x: 0, y: 100 + i * 40, top: 100 + i * 40, bottom: 140 + i * 40, left: 0, right: 900, width: 900, height: 40, toJSON: () => ({}) })
      })
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Drag #12' }), { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientY: 200 })
      fireEvent.pointerMove(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
      fireEvent.pointerUp(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
      // waitFor's clock is the faked Date here, so the save is awaited on a real timer.
      await new Promise((r) => setTimeout(r, 50))
      expect(api.save).toHaveBeenCalledTimes(1)
      expect(api.load).toHaveBeenCalledWith(A)
    } finally {
      vi.useRealTimers()
      forgetReads()
    }
  })
})

// docketship#5459: concurrent drags, load races, keyboard reorder, menus and cues on /priority. Interface rules 2, 5, 6, 8, 9, 11, 12 (reqts/interface-rules.md).
const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const box = (top: number, height: number) => ({ x: 0, y: top, top, bottom: top + height, left: 0, right: 900, width: 900, height, toJSON: () => ({}) })
const layoutStories = (): void => [...document.querySelectorAll<HTMLElement>('[data-story]')].forEach((el, i) => { el.getBoundingClientRect = () => box(100 + i * 40, 40) })
const layoutEpics = (): void => [...document.querySelectorAll<HTMLElement>('[data-epic]')].forEach((el, i) => { el.getBoundingClientRect = () => box(100 + i * 300, 300) })
const pointer = (handle: string, from: number, to: number): void => {
  fireEvent.pointerDown(screen.getByRole('button', { name: handle }), { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientY: from })
  fireEvent.pointerMove(window, { pointerType: 'mouse', pointerId: 1, clientY: to })
  fireEvent.pointerUp(window, { pointerType: 'mouse', pointerId: 1, clientY: to })
}
const dragStory = (n: number, from: number, to: number): void => { layoutStories(); pointer(`Drag #${n}`, from, to) }
const savedAs = (order: OrderView['order']): OrderView => ({ ...view(), order: { ...order, version: order.version + 1 } })
const storiesInDom = (): string[] => [...document.querySelectorAll('[data-story]')].map((el) => el.getAttribute('data-story')!)
const epicsInDom = (): string[] => [...document.querySelectorAll('[data-epic]')].map((el) => el.getAttribute('data-epic')!)
const live = (): string => screen.getByTestId('v2-priority-live').textContent ?? ''
const key = (name: string, k: string): void => { fireEvent.keyDown(screen.getByRole('button', { name }), { key: k }) }
const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('PriorityV2 saves and reads (docketship#5459)', () => {
  it('queues a second drag behind the first save, then sends it on the version the first save returned', async () => {
    const first = deferred<OrderView>()
    let calls = 0
    const save = vi.fn((_repo: string, order: OrderView['order']) => (++calls === 1 ? first.promise : Promise.resolve(savedAs(order)))) as unknown as PriorityApi['save']
    const { api } = mount({ save })
    await screen.findByText('Alpha')
    dragStory(12, 200, 101)
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    layoutEpics()
    pointer('Drag epic Beta', 450, 105)
    await tick()
    expect(api.save).toHaveBeenCalledTimes(1)
    first.resolve(view([ref(12), ref(10), ref(11)], 2))
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(2))
    const second = api.save.mock.calls[1]![1] as OrderView['order']
    expect(second.version).toBe(2)
    expect(second.epics.map((e) => e.epic)).toEqual([ref(2), ref(1), ref(3)])
    expect(second.epics.find((e) => e.epic === ref(1))!.stories).toEqual([ref(12), ref(10), ref(11)])
    await waitFor(() => expect(epicsInDom()).toEqual([ref(2), ref(1), ref(3)]))
    expect(storiesInDom().slice(1, 4)).toEqual([ref(12), ref(10), ref(11)])
  })

  it('keeps the second drag on screen while the first save lands and its own save is still out', async () => {
    const first = deferred<OrderView>()
    const second = deferred<OrderView>()
    let calls = 0
    const save = vi.fn(() => (++calls === 1 ? first.promise : second.promise)) as unknown as PriorityApi['save']
    const { api } = mount({ save })
    await screen.findByText('Alpha')
    dragStory(12, 200, 101)
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    layoutEpics()
    pointer('Drag epic Beta', 450, 105)
    await waitFor(() => expect(epicsInDom()[0]).toBe(ref(2)))
    first.resolve(view([ref(12), ref(10), ref(11)], 2))
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(2))
    await tick()
    expect(epicsInDom()[0]).toBe(ref(2))
  })

  it('does not send a queued drag behind a save that failed, and shows the failure with the hub order back', async () => {
    const first = deferred<OrderView>()
    const save = vi.fn(() => first.promise) as unknown as PriorityApi['save']
    const { api } = mount({ save })
    await screen.findByText('Alpha')
    dragStory(12, 200, 101)
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    layoutEpics()
    pointer('Drag epic Beta', 450, 105)
    await waitFor(() => expect(epicsInDom()[0]).toBe(ref(2)))
    first.resolve(Promise.reject(new Error('the order changed: reload')) as unknown as OrderView)
    expect((await screen.findByRole('alert')).textContent).toContain('the order changed: reload')
    await tick()
    expect(api.save).toHaveBeenCalledTimes(1)
    expect(epicsInDom()).toEqual([ref(1), ref(2), ref(3)])
    expect(storiesInDom().slice(0, 3)).toEqual([ref(10), ref(11), ref(12)])
  })

  it('does not let a load that started before a confirmed save overwrite it', async () => {
    const stale = deferred<OrderView>()
    let hold = false
    const rows = rowApi([storyRow(11, { state: waiting })])
    const load = vi.fn(async (repo: string) => (repo !== A ? otherView() : hold ? stale.promise : view())) as unknown as PriorityApi['load']
    const save = vi.fn(async (_repo: string, order: OrderView['order']) => savedAs(order)) as unknown as PriorityApi['save']
    const { api } = mount({ load, save }, rows)
    await screen.findByText('Alpha')
    hold = true
    const before = api.load.mock.calls.length
    const menu = await waitFor(() => openMenu(11))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unblock' }))
    await waitFor(() => expect(api.load.mock.calls.length).toBeGreaterThan(before))
    dragStory(12, 200, 101)
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(storiesInDom()[0]).toBe(ref(12)))
    stale.resolve(view())
    await tick()
    expect(storiesInDom()[0]).toBe(ref(12))
  })

  it('reads each repo once on mount', async () => {
    // A read that takes a moment, as the hub's does: the repo's tab effect fires while the first read is still out.
    const later = <T,>(value: T): Promise<T> => new Promise((r) => setTimeout(() => r(value), 15))
    const { api } = mount({ load: vi.fn((repo: string) => later(repo === A ? view() : otherView())) as unknown as PriorityApi['load'] })
    await screen.findByText('Alpha')
    await waitFor(() => expect(api.load).toHaveBeenCalledWith('acme/lib'))
    await tick()
    expect(api.load.mock.calls.filter(([repo]) => repo === A)).toHaveLength(1)
    expect(api.load.mock.calls.filter(([repo]) => repo === 'acme/lib')).toHaveLength(1)
  })

  it('reads each repo once on mount when a read takes 150 ms (docketship#104)', async () => {
    // A loaded CI runner stretches the 15 ms read above; ten times as long must leave the same counts.
    const later = <T,>(value: T): Promise<T> => new Promise((r) => setTimeout(() => r(value), 150))
    const { api } = mount({ load: vi.fn((repo: string) => later(repo === A ? view() : otherView())) as unknown as PriorityApi['load'] })
    await screen.findByText('Alpha')
    await waitFor(() => expect(api.load).toHaveBeenCalledWith('acme/lib'))
    await tick()
    expect(api.load.mock.calls.filter(([repo]) => repo === A)).toHaveLength(1)
    expect(api.load.mock.calls.filter(([repo]) => repo === 'acme/lib')).toHaveLength(1)
  })

  it('reads each repo once even when the initial load settles before the tab effect flushes', async () => {
    // Reproduces the CI passive-effect race: after React commits the repo tabs with `views = {}` (scheduling the tab effect as a passive task),
    // the in-flight `readAll` load settles first, populating `viewsRef.current[repo]` and deleting `reading.current[repo]`. When the passive
    // tab effect then runs with stale `views = {}`, it must check `viewsRef.current[repo]` and not fire a duplicate `api.load(repo)`.
    const dA = deferred<OrderView>()
    const dB = deferred<OrderView>()
    let resolved = false
    const observer = new MutationObserver(() => {
      if (!resolved && document.querySelector('[role="tab"]')) {
        resolved = true
        dA.resolve(view())
        dB.resolve(otherView())
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    try {
      const { api } = mount({ load: vi.fn((repo: string) => (repo === A ? dA.promise : dB.promise)) as unknown as PriorityApi['load'] })
      await screen.findByText('Alpha')
      await waitFor(() => expect(api.load).toHaveBeenCalledWith('acme/lib'))
      await tick()
      expect(resolved).toBe(true)
      expect(api.load.mock.calls.filter(([repo]) => repo === A)).toHaveLength(1)
      expect(api.load.mock.calls.filter(([repo]) => repo === 'acme/lib')).toHaveLength(1)
    } finally {
      observer.disconnect()
    }
  })

  it('never draws one repo with another repo\'s order when a tab opens', async () => {
    mount()
    await screen.findByText('Alpha')
    await screen.findByRole('tab', { name: /lib\s+1/ })
    // A frame that drew app's order over lib's stories leaves epic nodes of app that React created and then removed again: a removed node keeps its attributes, so the observer reads them.
    const before = new WeakSet<Element>(document.querySelectorAll('[data-epic]'))
    const drawn = new Set<string>()
    const note = (node: Node): void => {
      if (!(node instanceof Element)) return
      for (const el of [node, ...node.querySelectorAll('[data-epic]')]) if (el.hasAttribute('data-epic') && !before.has(el)) drawn.add(el.getAttribute('data-epic')!)
    }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach(note)
        record.removedNodes.forEach(note)
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    fireEvent.click(screen.getByRole('tab', { name: /lib/ }))
    await screen.findByText('Library')
    await tick()
    observer.disconnect()
    expect([...drawn].filter((id) => !id.startsWith('acme/lib'))).toEqual([])
  })

  it('says there are no repos instead of loading forever', async () => {
    mount({ repos: vi.fn(async () => []) })
    expect(await screen.findByText(/No repos to rank/)).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()
  })

  it('keeps a failed read to its own repo tab and offers Retry there', async () => {
    let failLib = true
    mount({ load: vi.fn(async (repo: string) => { if (repo === 'acme/lib' && failLib) throw new Error('lib read failed'); return repo === A ? view() : otherView() }) as unknown as PriorityApi['load'] })
    await screen.findByText('Alpha')
    expect(screen.queryByText(/lib read failed/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /lib/ }))
    expect(await screen.findByText(/lib read failed/)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /^app/ }))
    await screen.findByText('Alpha')
    expect(screen.queryByText(/lib read failed/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /lib/ }))
    await screen.findByText(/lib read failed/)
    failLib = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Library')).toBeTruthy()
    expect(screen.queryByText(/lib read failed/)).toBeNull()
  })

  it('says the story actions did not load and retries them', async () => {
    let fail = true
    const rows = { loadRows: vi.fn(async () => { if (fail) throw new Error('rows are down'); return payload([storyRow(11, { state: waiting })]) }), act: vi.fn() } as unknown as PageApi
    mount({}, rows)
    await screen.findByText('Alpha')
    expect(await screen.findByText(/Story actions did not load/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Actions for #/ })).toBeNull()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading story actions' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Actions for #11' })).toBeTruthy())
    expect(screen.queryByText(/Story actions did not load/)).toBeNull()
  })

  it('keeps the ⋯ menu open until the row and order refresh has landed', async () => {
    const slowRows = deferred<PageRowsPayload>()
    let reads = 0
    const rows = { loadRows: vi.fn(async () => (++reads === 1 ? payload([storyRow(11, { state: waiting })]) : slowRows.promise)), act: vi.fn(async () => ({ ok: true as const, status: 200 as const, result: {} })) } as unknown as PageApi & { loadRows: ReturnType<typeof vi.fn>; act: ReturnType<typeof vi.fn> }
    mount({}, rows)
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unblock' }))
    await waitFor(() => expect(rows.loadRows).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('menu', { name: 'Actions for #11' })).not.toBeNull()
    expect(screen.getByText('Working on #11…')).toBeTruthy()
    slowRows.resolve(payload([storyRow(11, { state: waiting })]))
    await waitFor(() => expect(screen.queryByRole('menu', { name: 'Actions for #11' })).toBeNull())
    expect(await screen.findByText('Unblock done for #11 ✓')).toBeTruthy()
  })

  it('shows Saving order… while a drag saves and Order saved ✓ after', async () => {
    const held = deferred<OrderView>()
    const { api } = mount({ save: vi.fn(() => held.promise) as unknown as PriorityApi['save'] })
    await screen.findByText('Alpha')
    dragStory(12, 200, 101)
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Saving order…')).toBeTruthy()
    held.resolve(view([ref(12), ref(10), ref(11)], 2))
    expect(await screen.findByText('Order saved ✓')).toBeTruthy()
    expect(screen.queryByText('Saving order…')).toBeNull()
  })
})

describe('PriorityV2 keyboard and blocked drops (docketship#5459)', () => {
  it('picks a story up with Space, moves it with the arrows, announces each step and drops it with Space', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    key('Drag #12', ' ')
    expect(live()).toContain('Picked up #12')
    expect(live()).toContain('position 3 of 3')
    key('Drag #12', 'ArrowUp')
    key('Drag #12', 'ArrowUp')
    expect(live()).toContain('#12 moved to position 1 of 3')
    key('Drag #12', ' ')
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect(storiesOf(api.save)).toEqual([ref(12), ref(10), ref(11)])
    expect(live()).toContain('#12 dropped at position 1 of 3')
  })

  it('cancels a keyboard move with Escape and saves nothing', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    key('Drag #12', 'Enter')
    key('Drag #12', 'ArrowUp')
    key('Drag #12', 'Escape')
    expect(live()).toContain('Move cancelled')
    expect(live()).toContain('position 3 of 3')
    expect(document.querySelector('[data-drop-line]')).toBeNull()
    await tick()
    expect(api.save).not.toHaveBeenCalled()
    expect(storiesInDom().slice(0, 3)).toEqual([ref(10), ref(11), ref(12)])
  })

  it('reorders an epic from its grip with the keyboard', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    key('Drag epic Beta', ' ')
    expect(live()).toContain('Picked up Beta')
    key('Drag epic Beta', 'ArrowUp')
    expect(live()).toContain('Beta moved to position 1 of 3')
    key('Drag epic Beta', ' ')
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1))
    expect((api.save.mock.calls[0]![1] as OrderView['order']).epics.map((e) => e.epic)).toEqual([ref(2), ref(1), ref(3)])
  })

  it('announces the blocker when the keyboard moves a story over it, and refuses the drop naming it', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    key('Drag #11', ' ')
    key('Drag #11', 'ArrowUp')
    expect(live()).toContain('#11 cannot rank above #10')
    key('Drag #11', ' ')
    expect((await screen.findByRole('alert')).textContent).toContain('#11 cannot rank above #10, which blocks it')
    expect(api.save).not.toHaveBeenCalled()
  })

  it('refuses a pointer drop onto a slot above the blocker and names the blocker', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    dragStory(11, 150, 101)
    expect((await screen.findByRole('alert')).textContent).toContain('#11 cannot rank above #10, which blocks it')
    expect(api.save).not.toHaveBeenCalled()
  })

  it('draws a trailing drop line after the last epic while an epic is dragged to the end', async () => {
    mount()
    await screen.findByText('Alpha')
    layoutEpics()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Drag epic Alpha' }), { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientY: 150 })
    fireEvent.pointerMove(window, { pointerType: 'mouse', pointerId: 1, clientY: 2000 })
    const epics = [...document.querySelectorAll('[data-epic]')]
    expect(epics.at(-1)!.nextElementSibling?.hasAttribute('data-drop-line')).toBe(true)
    expect(document.querySelectorAll('[data-drop-line]')).toHaveLength(1)
    fireEvent.pointerUp(window, { pointerType: 'mouse', pointerId: 1, clientY: 2000 })
  })

  it('cancels a pointer drag with Escape', async () => {
    const { api } = mount()
    await screen.findByText('Alpha')
    layoutStories()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Drag #12' }), { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientY: 200 })
    fireEvent.pointerMove(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.pointerUp(window, { pointerType: 'mouse', pointerId: 1, clientY: 101 })
    await tick()
    expect(api.save).not.toHaveBeenCalled()
    expect(document.querySelector('[data-drop-line]')).toBeNull()
  })

  it('moves between repo tabs with the arrow keys and ties the tab to a tabpanel', async () => {
    mount()
    await screen.findByText('Alpha')
    const [app, lib] = screen.getAllByRole('tab')
    expect(app!.getAttribute('tabindex')).toBe('0')
    expect(lib!.getAttribute('tabindex')).toBe('-1')
    fireEvent.keyDown(app!, { key: 'ArrowRight' })
    expect(await screen.findByText('Library')).toBeTruthy()
    expect(screen.getByRole('tab', { name: /lib/ }).getAttribute('aria-selected')).toBe('true')
    const panel = screen.getByRole('tabpanel')
    expect(panel.getAttribute('aria-labelledby')).toBe(screen.getByRole('tab', { name: /lib/ }).id)
  })
})

describe('PriorityV2 story menus (docketship#5459)', () => {
  it('closes the open ⋯ menu of one story when the ⋯ of another opens', async () => {
    const rows = rowApi([storyRow(11, { state: waiting }), storyRow(12, { state: waiting })])
    mount({}, rows)
    await screen.findByText('Alpha')
    await waitFor(() => openMenu(11))
    fireEvent.click(screen.getByRole('button', { name: 'Actions for #12' }))
    expect(screen.getAllByRole('menu').map((m) => m.getAttribute('aria-label'))).toEqual(['Actions for #12'])
  })

  it('closes with Escape while focus is still on the ⋯ button', async () => {
    mount({}, rowApi([storyRow(11, { state: waiting })]))
    await screen.findByText('Alpha')
    await waitFor(() => openMenu(11))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for #11' }), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('forgets a half-typed answer when ⋯ is toggled off and on', async () => {
    const row = storyRow(12)
    const answering: PageRow = { ...row, presentation: { ...row.presentation, actions: [{ op: 'reply' }] } }
    mount({}, rowApi([answering]))
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(12))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Reply' }))
    expect(screen.getByRole('textbox', { name: 'Reply' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for #12' }))
    expect(screen.queryByRole('menu')).toBeNull()
    openMenu(12)
    expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull()
  })

  it('shows a thrown press as an error in the menu instead of an unhandled rejection', async () => {
    const act = vi.fn(async () => { throw new Error('network down') }) as unknown as PageApi['act']
    mount({}, rowApi([storyRow(11, { state: waiting })], act))
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unblock' }))
    expect((await within(menu).findByRole('alert')).textContent).toContain('network down')
    expect(within(menu).getByRole('menuitem', { name: 'Unblock' })).toBeTruthy()
  })

  it('writes the confirm question as visible text above the Yes button', async () => {
    const row = storyRow(11)
    const asking: PageRow = { ...row, presentation: { ...row.presentation, actions: [{ op: 'close', confirm: 'Close this story?' }] } }
    mount({}, rowApi([asking]))
    await screen.findByText('Alpha')
    const menu = await waitFor(() => openMenu(11))
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Close' }))
    const question = within(menu).getByText('Close this story?')
    const yes = within(menu).getByRole('menuitem', { name: 'Yes, close' })
    expect(question.hasAttribute('title')).toBe(false)
    expect(question.compareDocumentPosition(yes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('closes Move above… with Escape and with a click outside it', async () => {
    mount()
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select #12' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move above…' }))
    expect(screen.getByRole('menu', { name: 'Move above' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move above…' }), { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: 'Move above' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Move above…' }))
    fireEvent.click(document.body)
    expect(screen.queryByRole('menu', { name: 'Move above' })).toBeNull()
  })
})

describe('PriorityV2 labels and phone layout (docketship#5459)', () => {
  it('labels each state dot in words, not the raw state name', async () => {
    mount()
    await screen.findByText('Alpha')
    const ranked = screen.getByRole('region', { name: 'Ranked epics' })
    expect(within(ranked).getAllByRole('img', { name: 'Ready to start' }).length).toBeGreaterThan(0)
    expect(within(ranked).getByRole('img', { name: 'Blocked' })).toBeTruthy()
    expect(within(ranked).getAllByRole('img', { name: `Waiting on ${TEST_OWNER.name}` }).length).toBeGreaterThan(0)
    for (const raw of ['needs-you', 'in-review', 'ready']) expect(ranked.querySelector(`[title="${raw}"]`)).toBeNull()
  })

  it('wraps the AFTER chip and keeps the menus inside a 390px window', () => {
    const css = readFileSync('src/page/v2/priority-v2.css', 'utf8')
    const phone = css.slice(css.indexOf('@media (max-width: 719px)'))
    expect(phone).toMatch(/\.v2-pri-after[^{]*\{[^}]*white-space: normal/)
    expect(phone).toMatch(/\.v2-menu[^{]*\{[^}]*max-width: calc\(100vw/)
  })
})

// docketship#5472 (interface rule 4): first paint is the three panels at final size, not a dash in a frame.
describe('PriorityV2 skeletons (docketship#5472)', () => {
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined)
  const panels = ['Ranked epics', 'Autostart queue', 'Needs you']

  it('draws skeleton blocks in all three panels while the repo list hangs, with no Loading… text', () => {
    mount({ repos: vi.fn(never) as PriorityApi['repos'] })
    for (const name of panels) {
      const panel = screen.getByRole('region', { name })
      expect(within(panel).getAllByTestId('v2-skeleton').length, name).toBeGreaterThan(0)
      expect(panel.getAttribute('aria-busy'), name).toBe('true')
    }
    expect(screen.queryByText(/Loading/)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('keeps the skeleton while the first repo\'s order hangs, then replaces it with the ranked epics', async () => {
    const answers: Array<(v: OrderView) => void> = []
    mount({ load: vi.fn(() => new Promise<OrderView>((resolve) => { answers.push(resolve) })) as PriorityApi['load'] })
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Ranked epics' })).getByTestId('v2-skeleton')).toBeTruthy())
    await waitFor(() => expect(answers.length).toBeGreaterThan(0))
    for (const answer of answers) answer(view())
    await screen.findAllByText(/Alpha/)
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
  })

  it('draws no skeleton once a failed read says so', async () => {
    mount({ load: vi.fn(async () => { throw new Error('order down') }) as PriorityApi['load'] })
    await screen.findByText(/order down/)
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
  })
})
