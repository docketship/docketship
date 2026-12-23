// @vitest-environment jsdom
// docketship#5082: /v2/stats reads the same hub statistics as /stats and keeps its functions: the three time windows, a thread list per step that links to each timeline, and the error and empty notices.
import { onlyReposOn } from '../helpers/repo-switches.js'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import type { StatRow, StatsApi } from '../../src/page/stats-types.js'
import { navHref } from '../../src/page/v2/frame.js'
import { StatsV2 } from '../../src/page/v2/stats-v2.js'
import { STEP_COLUMNS_PX, STEP_GAP_PX } from '../../src/page/v2/stats-v2-model.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { expectMoreMenuHoldsTheme } from '../helpers/v2-more-menu.js'

afterEach(cleanup)

const row = (over: Partial<StatRow>): StatRow => ({
  kind: 'rule.nudge', step: 'rule', name: 'nudge', count: 4, medianMs: 120, p90Ms: 900, failureRate: 0, refusedRate: 0, loopRate: 0,
  threadIds: ['t1'], failedThreadIds: [], refusedThreadIds: [], loopThreadIds: [], ...over,
})

const apiOf = (rows: StatRow[]): StatsApi & { stats: ReturnType<typeof vi.fn> } => ({ stats: vi.fn(async (since: string | null) => ({ since, rows })) })
const NOW = new Date('2026-12-02T12:00:00Z')
const mount = (api: StatsApi, askWhy = vi.fn(async () => ({ threadId: 'thread-1' })), extra: Partial<ComponentProps<typeof StatsV2>> = {}) => ({ askWhy, ...render(<StatsV2 api={api} askWhy={askWhy} now={() => NOW} storage={memoryStorage()} {...extra} />) })

describe('StatsV2 (docketship#5082)', () => {
  it('draws the status line, the steps table worst first and the two side lists from the hub rows', async () => {
    const api = apiOf([
      row({ kind: 'launch.review', count: 74, failureRate: 0.01 }),
      row({ kind: 'delivery.nudge', count: 13, medianMs: 0, p90Ms: 376, failureRate: 0.69 }),
      row({ kind: 'rule.batch', count: 42, loopRate: 0.13, threadIds: ['a', 'b'] }),
    ])
    mount(api)
    await screen.findAllByText('delivery.nudge')
    expect(api.stats).toHaveBeenCalledWith(new Date(NOW.getTime() - 24 * 3_600_000).toISOString())
    expect(screen.getByRole('status').textContent).toBe('STEPS3 steps in the last 24 hours · 1 step fails on 69% of its runs · 1 step loops')
    const steps = screen.getByRole('region', { name: 'Steps' })
    const order = within(steps).getAllByTestId('v2-stat-step').map((r) => r.getAttribute('data-kind'))
    expect(order).toEqual(['delivery.nudge', 'launch.review', 'rule.batch'])
    expect(screen.getByRole('status').textContent).not.toContain('steps fail')
    const nudge = within(steps).getAllByTestId('v2-stat-step')[0]!
    expect(nudge.textContent).toContain('13')
    expect(nudge.textContent).toContain('376 ms')
    expect(nudge.textContent).toContain('69%')
    expect(within(screen.getByRole('region', { name: 'Fails most' })).getAllByText('delivery.nudge')).toHaveLength(1)
    expect(within(screen.getByRole('region', { name: 'Loops most' })).getByText('rule.batch')).toBeTruthy()
  })

  it('words the status line for two failing steps as the mockup does, and for none', async () => {
    const { unmount } = mount(apiOf([row({ kind: 'a', failureRate: 0.69 }), row({ kind: 'b', failureRate: 0.14 })]))
    await screen.findAllByText('a')
    expect(screen.getByRole('status').textContent).toContain('2 fail on 14% or more of their runs')
    unmount()
    forgetReads()
    mount(apiOf([row({})]))
    await screen.findByText('rule.nudge')
    expect(screen.getByRole('status').textContent).toBe('STEPS1 step in the last 24 hours · no step fails on 10% or more of its runs · no step loops')
  })

  // docketship#5467: Stats reads every repo whatever the filter says, so the header names that scope in place of a filter that does nothing.
  it('shows an ALL REPOS scope note in place of the repo filter, in the header and the phone menu', async () => {
    render(<StatsV2 api={apiOf([])} askWhy={vi.fn()} now={() => NOW} storage={memoryStorage()} />)
    const scope = await screen.findByTestId('v2-repo-scope')
    expect(scope.textContent).toBe('ALL REPOS')
    expect(scope.getAttribute('title')).toBe('Steps cover every repo. The repo filter does not narrow this page.')
    expect(screen.queryByRole('button', { name: /Repos:/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    expect(screen.getByTestId('v2-repo-scope-phone').textContent).toContain('every repo')
  })

  it('reads again for the window the owner picks', async () => {
    const api = apiOf([row({})])
    mount(api)
    await screen.findByText('rule.nudge')
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: '7d' } })
    await waitFor(() => expect(api.stats).toHaveBeenLastCalledWith(new Date(NOW.getTime() - 7 * 24 * 3_600_000).toISOString()))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('in the last 7 days'))
  })

  it('opens a step\'s threads and links each one to its timeline', async () => {
    mount(apiOf([row({ threadIds: ['t1', 'dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42'] })]))
    await screen.findByText('rule.nudge')
    expect(screen.queryByRole('link', { name: 't1' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /2 threads/ }))
    expect(screen.getByRole('link', { name: 't1' }).getAttribute('href')).toBe('/api/threads/t1/replay')
    expect(screen.getByRole('link', { name: 'a2f4e3bf' }).getAttribute('href')).toBe('/api/threads/dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42/replay')
    expect(screen.getByRole('button', { name: /2 threads/ }).getAttribute('aria-expanded')).toBe('true')
  })

  it('shows 20 steps first with SHOW N MORE STEPS, and all of them after it', async () => {
    mount(apiOf(Array.from({ length: 25 }, (_, i) => row({ kind: `step.${String(i).padStart(2, '0')}`, count: 100 - i }))))
    await screen.findByText('step.00')
    expect(screen.getAllByTestId('v2-stat-step')).toHaveLength(20)
    expect(screen.getByText('20 OF 25')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /SHOW 5 MORE STEPS/ }))
    expect(screen.getAllByTestId('v2-stat-step')).toHaveLength(25)
  })

  it('says so when the window holds no events, and shows the hub\'s refusal when the read fails', async () => {
    const { unmount } = mount(apiOf([]))
    expect(await screen.findByText('No journal events in this window.')).toBeTruthy()
    unmount()
    forgetReads()
    mount({ stats: vi.fn(async () => { throw new Error('hub said no') }) })
    expect((await screen.findByRole('alert')).textContent).toContain('hub said no')
  })

  it('starts a thread about a panel with the panel\'s values', async () => {
    const { askWhy } = mount(apiOf([row({ kind: 'delivery.nudge', failureRate: 0.69 })]))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the fails most panel in a new thread' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
    expect((askWhy.mock.calls[0] as unknown as [string])[0]).toContain('delivery.nudge')
  })

  // docketship#5321: the hub answers the thread's T3 link beside its id, so the note beside the panel opens the thread instead of printing an id nobody can use.
  it('links the started thread in the note after a panel\'s comment press (docketship#5321)', async () => {
    const url = 't3code://threads/env-1/thread-1'
    mount(apiOf([row({ kind: 'delivery.nudge', failureRate: 0.69 })]), vi.fn(async () => ({ threadId: 'thread-1', threadUrl: url })))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the fails most panel in a new thread' }))
    const note = await screen.findByTestId('v2-note')
    expect(note.textContent).toContain('Thread started')
    const link = within(note).getByRole('link', { name: 'Open thread' })
    expect(link.getAttribute('href')).toBe(url)
  })

  it('shows the thread id with no link when the hub answers no thread link (docketship#5321)', async () => {
    mount(apiOf([row({ kind: 'delivery.nudge', failureRate: 0.69 })]), vi.fn(async () => ({ threadId: 'thread-1', threadUrl: null })))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the fails most panel in a new thread' }))
    const note = await screen.findByTestId('v2-note')
    expect(note.textContent).toBe('Thread started: thread-1')
    expect(within(note).queryByRole('link')).toBeNull()
  })

  it('marks MORE · STATS in the nav and links to /stats', () => {
    expect(navHref('stats')).toBe('/stats')
    mount(apiOf([]))
    expect(screen.getByRole('button', { name: 'MORE · STATS' })).toBeTruthy()
  })
})

describe('StatsV2 MORE menu', () => {
  it('puts the page links in the frame menu, beside the theme switch at its foot', async () => {
    mount(apiOf([]))
    expectMoreMenuHoldsTheme('Docs')
  })
})

describe('StatsV2 build and hidden repos (docketship#5170)', () => {
  afterEach(() => history.replaceState(null, '', '/'))
  const needRow = (repo: string, n: number): AttentionRow => ({ repo, key: `story:${repo}#${n}`, kind: 'story', title: `Story ${n}`, updatedAt: '2026-11-01T00:00:00Z', presentation: { need: 'answer' } })

  it('shows the live build at the foot of the MORE menu as seven characters', async () => {
    mount(apiOf([row({})]), undefined, { loadBuild: async () => 'abcdef0123456789', loadAttention: async () => [] })
    fireEvent.click(screen.getByRole('button', { name: 'MORE · STATS' }))
    expect((await screen.findByTestId('v2-build')).textContent).toBe('Build abcdef0')
  })

  it('counts the owner-queue rows of repos the filter hides under the repo filter', async () => {
    history.replaceState(null, '', '/v2/stats')
    onlyReposOn('acme/app')
    mount(apiOf([row({})]), undefined, { loadBuild: async () => null, loadAttention: async () => [needRow('acme/app', 1), needRow('acme/lib', 2)] })
    expect((await screen.findByTestId('v2-hidden-needs')).textContent).toBe('1 hidden need you')
  })

  // docketship#5082 issues 20 and 21.
  it('labels a step\'s thread by its subject when the hub sends one, keeps the link, and falls back to the short id', async () => {
    mount(apiOf([row({ threadIds: ['dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42', 'dk.y.ab22a7d1-0000-4000-8000-000000000000'], subjects: { 'dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42': 'acme/app#12' } })]))
    await screen.findByText('rule.nudge')
    fireEvent.click(screen.getByRole('button', { name: /2 threads/ }))
    expect(screen.getByRole('link', { name: 'acme/app#12' }).getAttribute('href')).toBe('/api/threads/dk.x.a2f4e3bf-7f12-4e29-9ec6-01a90bb8db42/replay')
    expect(screen.getByRole('link', { name: 'ab22a7d1' })).toBeTruthy()
  })

  it('shows a step\'s recent failure messages with time and thread when its failures press opens', async () => {
    const recentFailures = [
      { at: '2026-12-02T11:00:00.000Z', threadId: 't1', subject: 'acme/app#12', outcome: 'failed', message: 'no live run' },
      { at: '2026-12-02T10:00:00.000Z', threadId: 't2', subject: 't2', outcome: 'lost', message: null },
    ]
    mount(apiOf([row({ kind: 'delivery.nudge', failureRate: 0.93, recentFailures })]))
    await screen.findAllByText('delivery.nudge')
    const steps = screen.getByRole('region', { name: 'Steps' })
    expect(within(steps).queryByText('no live run')).toBeNull()
    fireEvent.click(within(steps).getByRole('button', { name: /Show recent failures of delivery.nudge/ }))
    const list = within(steps).getByTestId('v2-stat-failures')
    expect(within(list).getByText('no live run')).toBeTruthy()
    expect(within(list).getByRole('link', { name: 'acme/app#12' }).getAttribute('href')).toBe('/api/threads/t1/replay')
    expect(list.textContent).toContain('2026-12-02 11:00')
    expect(list.textContent).toContain('The journal kept no error text for this failure.')
  })

  it('says plainly that the journal keeps no error text when the step has no failure record', async () => {
    mount(apiOf([row({ kind: 'delivery.nudge', failureRate: 0.5, recentFailures: [] })]))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(within(screen.getByRole('region', { name: 'Steps' })).getByRole('button', { name: /Show recent failures of delivery.nudge/ }))
    expect(screen.getByTestId('v2-stat-failures').textContent).toContain('The journal keeps no error text for this step.')
  })

  it('opens the same failure list from a Fails most row', async () => {
    mount(apiOf([row({ kind: 'delivery.nudge', failureRate: 0.69, recentFailures: [{ at: '2026-12-02T11:00:00.000Z', threadId: 't1', subject: 't1', outcome: 'failed', message: 'boom' }] })]))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(within(screen.getByRole('region', { name: 'Fails most' })).getByRole('button', { name: /Show recent failures of delivery.nudge/ }))
    expect(within(screen.getByRole('region', { name: 'Fails most' })).getByText('boom')).toBeTruthy()
  })

  it('puts a one-sentence description on each step name as its tooltip', async () => {
    mount(apiOf([row({ kind: 'delivery.settle-stalled' })]))
    const name = (await screen.findAllByText('delivery.settle-stalled'))[0]!
    expect(name.getAttribute('title')).toMatch(/^[A-Z].*\.$/)
    expect(name.getAttribute('title')).toContain('settle-stalled')
  })
})

describe('StatsV2 vacuous health, scales, drawer and layout (docketship#5461)', () => {
  afterEach(() => {
    history.replaceState(null, '', '/')
    forgetReads()
  })
  const side = (name: string): HTMLElement => screen.getByRole('region', { name })
  const FAILED_FIRST = row({ kind: 'delivery.nudge', count: 13, failureRate: 0.3, refusedRate: 0.1, loopRate: 0.2, medianMs: 376, p90Ms: 2400, threadIds: ['ok1', 'ok2', 'r1', 'l1', 'f1'], failedThreadIds: ['f1'], refusedThreadIds: ['r1'], loopThreadIds: ['l1'] })

  it('says nothing was recorded, never that no step fails, when the window holds zero steps', async () => {
    mount(apiOf([]))
    await screen.findByText('No journal events in this window.')
    const status = screen.getByRole('status').textContent!
    expect(status).toContain('0 steps recorded in the last 24 hours')
    expect(status).not.toContain('no step fails')
    expect(status).not.toContain('no step loops')
    expect(within(side('Fails most')).getByText('No steps recorded in this window.')).toBeTruthy()
    expect(within(side('Loops most')).getByText('No steps recorded in this window.')).toBeTruthy()
  })

  it('says 0 loop-tracked steps, never that no step loops, when no step tracks loops', async () => {
    mount(apiOf([row({ loopRate: null }), row({ kind: 'b', loopRate: null })]))
    await screen.findByText('rule.nudge')
    const status = screen.getByRole('status').textContent!
    expect(status).toContain('0 loop-tracked steps')
    expect(status).not.toContain('no step loops')
    expect(within(side('Loops most')).getByText('0 loop-tracked steps in this window.')).toBeTruthy()
  })

  it('shows a sub-1% failure rate as <1% in the table and keeps the step in Fails most', async () => {
    mount(apiOf([row({ kind: 'tiny', count: 250, failureRate: 0.004 })]))
    await screen.findAllByText('tiny')
    expect(within(screen.getByTestId('v2-stat-step')).getAllByText('<1%').length).toBeGreaterThan(0)
    expect(within(side('Fails most')).getByText('tiny')).toBeTruthy()
    expect(within(side('Fails most')).getByText('<1%')).toBeTruthy()
  })

  it('labels Fails most and Loops most with the bar ceiling and each line with its sample size', async () => {
    mount(apiOf([row({ kind: 'a', count: 13, failureRate: 0.69, loopRate: 0.33, threadIds: ['t1', 't2', 't3'] }), row({ kind: 'b', count: 1, failureRate: 0.14, loopRate: 0 })]))
    await screen.findAllByText('a')
    expect(side('Fails most').textContent).toContain('BARS END AT 70%')
    expect(side('Fails most').textContent).toContain('13 runs')
    expect(side('Fails most').textContent).toContain('1 run')
    expect(side('Loops most').textContent).toContain('BARS END AT 40%')
    expect(side('Loops most').textContent).toContain('3 threads')
  })

  it('expands the step from a side-panel row into a drawer with the failed, refused and looped threads first, badged', async () => {
    mount(apiOf([FAILED_FIRST]))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(within(side('Fails most')).getByRole('button', { name: /Show recent failures of delivery.nudge/ }))
    const drawer = within(side('Fails most')).getByTestId('v2-stat-drawer')
    const links = within(drawer).getAllByRole('link').map((a) => a.textContent)
    expect(links.slice(0, 3)).toEqual(['f1 failed', 'r1 refused', 'l1 looped'])
    expect(links.slice(3)).toEqual(['ok1', 'ok2'])
  })

  it('filters the drawer\'s threads by outcome', async () => {
    mount(apiOf([FAILED_FIRST]))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(within(screen.getByRole('region', { name: 'Steps' })).getByRole('button', { name: /5 threads/ }))
    const drawer = screen.getByTestId('v2-stat-drawer')
    const filters = within(drawer).getByRole('group', { name: 'Thread outcome' })
    fireEvent.click(within(filters).getByRole('button', { name: /Refused 1/ }))
    expect(within(drawer).getAllByRole('link').map((a) => a.textContent)).toEqual(['r1 refused'])
    expect(within(filters).getByRole('button', { name: /Refused 1/ }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(within(filters).getByRole('button', { name: /All 5/ }))
    expect(within(drawer).getAllByRole('link')).toHaveLength(5)
  })

  it('wraps the thread chips so +N MORE is never clipped', async () => {
    mount(apiOf([row({ threadIds: Array.from({ length: 12 }, (_, i) => `t${i}`) })]))
    await screen.findByText('rule.nudge')
    fireEvent.click(screen.getByRole('button', { name: /12 threads/ }))
    const more = screen.getByRole('button', { name: /\+5 MORE/ })
    const box = more.parentElement as HTMLElement
    expect(box.style.flexWrap).toBe('wrap')
    expect(box.style.overflow).not.toBe('hidden')
    fireEvent.click(more)
    expect((screen.getByRole('button', { name: /SHOW FEWER/ }).parentElement as HTMLElement).style.flexWrap).toBe('wrap')
  })

  it('carries count, median, p90, refused and loop rate in the drawer, the five columns a narrow table drops', async () => {
    mount(apiOf([FAILED_FIRST]))
    await screen.findAllByText('delivery.nudge')
    fireEvent.click(within(screen.getByRole('region', { name: 'Steps' })).getByRole('button', { name: /5 threads/ }))
    const metrics = screen.getByTestId('v2-stat-metrics')
    expect(metrics.textContent).toBe('COUNT13MEDIAN376 msP902.4 sREFUSED10%LOOP RATE20%')
  })

  it('reads the window from ?window= and writes it back when the owner picks one', async () => {
    history.replaceState(null, '', '/stats?window=7d&repos=acme/app')
    const api = apiOf([row({})])
    mount(api)
    await screen.findByText('rule.nudge')
    expect(api.stats).toHaveBeenCalledWith(new Date(NOW.getTime() - 7 * 24 * 3_600_000).toISOString())
    expect((screen.getByLabelText('Window') as HTMLSelectElement).value).toBe('7d')
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: '30d' } })
    expect(new URLSearchParams(location.search).get('window')).toBe('30d')
    expect(new URLSearchParams(location.search).get('repos')).toBe('acme/app')
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: '24h' } })
    expect(new URLSearchParams(location.search).get('window')).toBeNull()
  })

  it('ignores an unknown ?window= value', async () => {
    history.replaceState(null, '', '/stats?window=9y')
    mount(apiOf([row({})]))
    await screen.findByText('rule.nudge')
    expect((screen.getByLabelText('Window') as HTMLSelectElement).value).toBe('24h')
  })

  it('lets a press on the window chevron reach the select', async () => {
    mount(apiOf([row({})]))
    await screen.findByText('rule.nudge')
    const chevron = screen.getByText('▾')
    expect(chevron.style.pointerEvents).toBe('none')
  })

  it('puts the step name and its description in the title of a truncated name', async () => {
    mount(apiOf([row({ kind: 'delivery.settle-stalled', failureRate: 0.5 })]))
    const names = await screen.findAllByText('delivery.settle-stalled')
    for (const name of names) expect(name.getAttribute('title')).toContain('delivery.settle-stalled')
  })

  it('shows a Retry button beside a failed read and reads again when it is pressed', async () => {
    let fail = true
    const stats = vi.fn(async (since: string | null) => {
      if (fail) throw new Error('hub said no')
      return { since, rows: [row({})] }
    })
    mount({ stats })
    expect((await screen.findByRole('alert')).textContent).toContain('hub said no')
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry reading stats' }))
    await screen.findByText('rule.nudge')
    expect(stats).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('switches to the compact table above the width where STEP would shrink under 100px', () => {
    const css = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'page', 'v2', 'stats-v2.css'), 'utf8')
    const block = /@media \(max-width: (\d+)px\) \{[^@]*?\.v2-stat-row, \.v2-root \.v2-stat-head \{ grid-template-columns[^}]*\}/.exec(css)
    expect(block).not.toBeNull()
    const breakpoint = Number(block![1])
    const STEP_FIXED_PX = STEP_COLUMNS_PX.reduce((sum, w) => sum + w, 0) + STEP_COLUMNS_PX.length * STEP_GAP_PX
    // v2-root padding 24px a side up to 1023px, panel padding 26px a side.
    const stepAtBreakpointPlusOne = breakpoint + 1 - 2 * 24 - 2 * 26 - STEP_FIXED_PX
    expect(breakpoint).toBeGreaterThanOrEqual(768)
    expect(stepAtBreakpointPlusOne).toBeGreaterThanOrEqual(100)
    expect(css).toMatch(/@media \(max-width: \d+px\) \{[^@]*\.v2-stat-metrics \{ display: /)
  })
})

// docketship#5472 (interface rule 4): first paint is the layout at final size; a window switch keeps the last answer on screen under "Updating…".
describe('StatsV2 skeletons and stale-while-revalidate (docketship#5472)', () => {
  it('paints skeleton blocks in the three panels while the read hangs, with no Loading… text and no spinner role', () => {
    forgetReads()
    mount({ stats: vi.fn(() => new Promise<never>(() => undefined)) })
    for (const name of ['Steps', 'Fails most', 'Loops most']) {
      const panel = screen.getByRole('region', { name })
      expect(within(panel).getByTestId('v2-skeleton'), name).toBeTruthy()
      expect(panel.getAttribute('aria-busy'), name).toBe('true')
    }
    expect(screen.queryByText(/Loading/)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('keeps the last window\'s steps on screen under "Updating…" while the next window\'s read runs, then swaps them', async () => {
    forgetReads()
    let release: (rows: StatsApi['stats'] extends (s: string | null) => Promise<infer R> ? R : never) => void = () => undefined
    const stats = vi.fn((since: string | null) =>
      since === new Date(NOW.getTime() - 24 * 3_600_000).toISOString()
        ? Promise.resolve({ since, rows: [row({ kind: 'day.step' })] })
        : new Promise<{ since: string | null; rows: StatRow[] }>((resolve) => { release = (v) => resolve({ ...v, since }) }),
    )
    mount({ stats })
    await screen.findByText('day.step')
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: '7d' } })
    // The new window's read is pending: the old rows stay, the label says so, and no skeleton replaces them.
    expect(screen.getByText('day.step')).toBeTruthy()
    expect(screen.getByTestId('v2-updating').textContent).toBe('Updating…')
    expect(screen.queryByTestId('v2-skeleton')).toBeNull()
    release({ since: null, rows: [row({ kind: 'week.step' })] })
    await screen.findByText('week.step')
    expect(screen.queryByText('day.step')).toBeNull()
    expect(screen.queryByTestId('v2-updating')).toBeNull()
  })

  it('drops the old window\'s steps when the new window\'s read fails, and says the read failed', async () => {
    forgetReads()
    const stats = vi.fn(async (since: string | null) => {
      if (since !== new Date(NOW.getTime() - 24 * 3_600_000).toISOString()) throw new Error('hub said no')
      return { since, rows: [row({ kind: 'day.step' })] }
    })
    mount({ stats })
    await screen.findByText('day.step')
    fireEvent.change(screen.getByLabelText('Window'), { target: { value: '7d' } })
    await screen.findByText(/hub said no/)
    expect(screen.queryByText('day.step')).toBeNull()
    expect(screen.queryByTestId('v2-updating')).toBeNull()
  })
})
