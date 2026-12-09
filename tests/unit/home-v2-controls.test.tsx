// @vitest-environment jsdom
// The /v2 home's v1 controls: the autostart toggle, a down machine, the Investigate dialog and the merge lane link.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from '@testing-library/react'
import type { EnvView } from '../../packages/hub/src/env-service.ts'
import type { AutostartApi, AutostartState } from '../../src/page/autostart-api.js'
import type { LaneView } from '../../src/core/merge-lane-card.js'
import { HomeV2, StalledRows } from '../../src/page/v2/home-v2.js'
import { fleetView, type StalledRow } from '../../src/page/v2/model.js'
import type { OrderView } from '../../src/page/priority-types.js'
import './../helpers/test-owner.js'

afterEach(cleanup)

const offChip = { id: 'merges', label: 'Merges per day', today: 3, normal: 35, day: '2026-12-01', state: 'off', deltaPct: -91 } as unknown as EnvView['chips'][number]
const okChip = (id: 'stories' | 'epics') => ({ id, label: id, today: 12, normal: 12, day: '2026-12-01', state: 'ok', deltaPct: 0 }) as unknown as EnvView['chips'][number]

const env: EnvView = {
  owner: { login: 'example-owner', name: 'Jane Doe' },
  machines: [{ machine: 'HOST-A.local', state: 'ok', loadOne: 1, maxLoad: 12, cores: 4, loadPerCore: 0.2, cpuBusy: 0.5, freeMemoryPct: 40, slots: { total: 4, busy: 1, reserved: 0, waiting: 0 } }],
  machinesDown: [{ machine: 'HOST-B.local', reason: 'agent not connected' }],
  reserveSlots: 0, chips: [offChip, okChip('stories'), okChip('epics')],
  ci: [{ repo: 'o/alpha', off: true, deltaMin: 4, lastWeekMin: 6, thisWeekMin: 10 }], releases: [], develop: [],
  series: { days: [], repos: [] },
  workLeft: { days: 9, estimate: false, addEpicBy: null, epics: [], repos: [{ repo: 'o/alpha', days: 9, addEpicBy: null, open: 18, perDay: 2, donePct: 50 }] },
}
const order: OrderView = { order: { version: 1, epics: [] } as unknown as OrderView['order'], epics: {}, stories: {}, cycles: [] }
const lane = { repo: 'o/alpha', paused: null, frozen: null, checks: [], formWindowMs: 0, testTimeoutMs: 0, batches: [{ prs: [1, 2] }] } as unknown as LaneView

const autoState = (paused: boolean): AutostartState => ({ paused, startsThisHour: 1, perHour: 4, running: 1, ready: 3 })

function setup(opts: { autostart?: Partial<AutostartApi>; askWhy?: (brief: string) => Promise<{ threadId: string }>; envPollMs?: number } = {}) {
  let paused = false
  const api: AutostartApi = {
    load: vi.fn(async () => autoState(paused)),
    setPaused: vi.fn(async (p: boolean) => { paused = p }),
    ...opts.autostart,
  }
  const askWhy = vi.fn(opts.askWhy ?? (async () => ({ threadId: 'thread-9' })))
  render(<HomeV2 loadEnv={async () => env} priority={{ repos: async () => ['o/alpha'], load: async () => order, save: async () => order }} askWhy={askWhy} loadAttention={async () => []} loadRows={async () => []} mergeLane={{ load: async () => [lane] }} autostart={api} envPollMs={opts.envPollMs ?? 3_600_000} storage={{ getItem: () => 'light', setItem: () => undefined }} />)
  return { api, askWhy }
}

describe('fleetView down machines', () => {
  it('lists each machine the hub knows with no load reading and its reason', () => {
    expect(fleetView(env, null, null).down).toEqual([{ name: 'HOST-B', reason: 'agent not connected' }])
    expect(fleetView({ machines: [] }, null, null).down).toEqual([])
  })
})

describe('autostart toggle', () => {
  it('pauses autostart through setPaused, then shows the new state', async () => {
    const { api } = setup()
    const btn = await screen.findByRole('button', { name: /pause autostart/i })
    expect(btn.textContent).toContain('ON')
    expect(btn.getAttribute('title')).toMatch(/pause/i)
    fireEvent.click(btn)
    await waitFor(() => expect(api.setPaused).toHaveBeenCalledWith(true))
    await waitFor(() => expect(screen.getByRole('button', { name: /resume autostart/i }).textContent).toContain('Done ✓'))
    await waitFor(() => expect(screen.getByRole('button', { name: /resume autostart/i }).textContent).toContain('PAUSED'), { timeout: 3_000 })
  })
  it('disables the button while the write is pending', async () => {
    let release: () => void = () => undefined
    const { api } = setup({ autostart: { setPaused: vi.fn(() => new Promise<void>((r) => { release = r })) } })
    const btn = await screen.findByRole('button', { name: /pause autostart/i })
    fireEvent.click(btn)
    await waitFor(() => expect((screen.getByRole('button', { name: /pause autostart/i }) as HTMLButtonElement).disabled).toBe(true))
    expect(btn.querySelector('.v2-spin')).not.toBeNull()
    release()
    await waitFor(() => expect(screen.getByRole('button', { name: /autostart/i }).textContent).toContain('Done ✓'))
    await waitFor(() => expect((screen.getByRole('button', { name: /autostart/i }) as HTMLButtonElement).disabled).toBe(false))
    expect(api.setPaused).toHaveBeenCalledTimes(1)
  })
  it('shows a red one-line error when the write fails', async () => {
    setup({ autostart: { setPaused: vi.fn(async () => { throw new Error('hub said no') }) } })
    fireEvent.click(await screen.findByRole('button', { name: /pause autostart/i }))
    const alert = await screen.findByTestId('v2-autostart-problem')
    expect(alert.textContent).toBe("Couldn't change autostart: hub said no")
    expect(alert.getAttribute('style')).toContain('--v2-red-text')
  })
  it('shows a red error when the read fails', async () => {
    setup({ autostart: { load: vi.fn(async () => { throw new Error('read broke') }) } })
    const problem = await screen.findByTestId('v2-autostart-problem')
    expect(problem.getAttribute('role')).toBe('alert')
    expect(problem.textContent).toMatch(/Couldn't read autostart/)
  })
})

// docketship#5465: a poll that started before the toggle's write cannot put the old state back when it lands.
describe('autostart toggle against an in-flight poll', () => {
  it('keeps the state the write set when an older poll answers after it', async () => {
    let paused = false
    let armed = false
    let first = true
    const inFlight: Array<(state: AutostartState) => void> = []
    // The first read answers at once. Each poll before the write stays in flight; once the write lands, every read answers with the server's state.
    const load = vi.fn((): Promise<AutostartState> => {
      if (armed || first) {
        first = false
        return Promise.resolve(autoState(paused))
      }
      return new Promise<AutostartState>((resolve) => { inFlight.push(resolve) })
    })
    const { api } = setup({ envPollMs: 1_500, autostart: { load, setPaused: vi.fn(async (p: boolean) => { paused = p; armed = true }) } })
    const btn = await screen.findByRole('button', { name: /pause autostart/i })
    await waitFor(() => expect(inFlight.length).toBeGreaterThanOrEqual(1), { timeout: 4_000 })
    fireEvent.click(btn)
    await waitFor(() => expect(api.setPaused).toHaveBeenCalledWith(true))
    // The button's label names the next press at once (the word inside it waits out the Done phase), so the stale poll lands right after the write.
    await screen.findByRole('button', { name: /resume autostart/i })
    await act(async () => { inFlight[inFlight.length - 1]?.(autoState(false)) })
    await new Promise((r) => setTimeout(r, 100))
    expect(screen.queryByRole('button', { name: /^pause autostart/i })).toBeNull()
    expect(screen.getByRole('button', { name: /resume autostart/i })).toBeTruthy()
  })
})

describe('down machine', () => {
  it('draws a NAME DOWN row with its reason in the emergency band (#5468), inverted rather than amber or red', async () => {
    setup()
    const row = await screen.findByText('HOST-B DOWN: agent not connected')
    expect(row.closest('[data-testid="v2-emergency"]')).not.toBeNull()
    expect(row.closest('[data-emergency]')?.getAttribute('data-emergency')).toBe('machine-down')
    expect(row.closest('[data-emergency]')?.getAttribute('title')).toContain('agent not connected')
    expect(screen.getByTestId('v2-emergency').getAttribute('style')).not.toContain('--v2-red')
  })
})

describe('investigate dialog', () => {
  it('opens from an off-normal Moving row, closes on Cancel, Escape and the backdrop', async () => {
    setup()
    const row = await screen.findByRole('button', { name: /PRs landed/ })
    fireEvent.click(row)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Investigate the drop in merges per day\?/i)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(row)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(row)
    fireEvent.click(screen.getByTestId('v2-investigate-backdrop'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('starts the thread with the v1 brief and notes the thread id', async () => {
    const { askWhy } = setup()
    fireEvent.click(await screen.findByRole('button', { name: /PRs landed/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start investigation' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
    const brief = askWhy.mock.calls[0]?.[0] ?? ''
    expect(brief).toContain('Merges per day changed by -91% on 2026-12-01')
    expect(brief).toContain('Look for: ')
    expect(brief).toContain('Rule out: ')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect((await screen.findByTestId('v2-note')).textContent).toBe('Investigation started: thread-9')
  })
  it('notes the failure when the thread does not start', async () => {
    setup({ askWhy: async () => { throw new Error('no slot') } })
    fireEvent.click(await screen.findByRole('button', { name: /PRs landed/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start investigation' }))
    expect((await screen.findByTestId('v2-note')).textContent).toBe("Couldn't start the investigation: no slot")
  })
  // docketship#5465: one confirm sends one thread, and a request that settles closes only its own dialog.
  it('sends one thread when Start investigation is confirmed twice in the same tick', async () => {
    let release: (v: { threadId: string }) => void = () => undefined
    const { askWhy } = setup({ askWhy: () => new Promise((r) => { release = r }) })
    fireEvent.click(await screen.findByRole('button', { name: /PRs landed/ }))
    const start = await screen.findByRole('button', { name: 'Start investigation' })
    act(() => { fireEvent.click(start); fireEvent.click(start) })
    expect(askWhy).toHaveBeenCalledTimes(1)
    await act(async () => { release({ threadId: 'thread-1' }) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(askWhy).toHaveBeenCalledTimes(1)
  })
  it('keeps a dialog opened while an earlier request was still sending', async () => {
    let release: (v: { threadId: string }) => void = () => undefined
    setup({ askWhy: () => new Promise((r) => { release = r }) })
    fireEvent.click(await screen.findByRole('button', { name: /PRs landed/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Start investigation' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: /alpha CI.*slower/i }))
    expect(within(await screen.findByRole('dialog')).getByText(/Investigate the slower CI in o\/alpha\?/)).toBeTruthy()
    await act(async () => { release({ threadId: 'thread-1' }) })
    await waitFor(() => expect(screen.getByTestId('v2-note').textContent).toBe('Investigation started: thread-1'))
    expect(within(screen.getByRole('dialog')).getByText(/Investigate the slower CI in o\/alpha\?/)).toBeTruthy()
  })
  it('leaves a Moving row within normal non-clickable', async () => {
    setup()
    await screen.findByRole('button', { name: /PRs landed/ })
    expect(screen.queryByRole('button', { name: /Stories closed/ })).toBeNull()
  })
  it('opens from a slow CI cell in By repo with the CI brief', async () => {
    const { askWhy } = setup()
    fireEvent.click(await screen.findByRole('button', { name: /alpha CI.*slower/i }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Investigate the slower CI in o\/alpha\?/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start investigation' }))
    await waitFor(() => expect(askWhy.mock.calls[0]?.[0]).toContain('o/alpha CI run time changed by +4 min'))
  })
})

describe('merge lane link', () => {
  it('links the merge-lane count to the merge lane page', async () => {
    setup()
    const link = await screen.findByRole('link', { name: /merge lane/i })
    expect(link.getAttribute('href')).toBe('/merge-lane')
    expect(link.textContent).toBe('2')
  })
})

// docketship#5474: keyboard and focus on the home page.
describe('investigate dialog focus (#5474)', () => {
  it('moves focus into the dialog, wraps Tab at both ends, and hands focus back to the trigger on close', async () => {
    setup()
    const row = await screen.findByRole('button', { name: /PRs landed/ })
    row.focus()
    fireEvent.click(row)
    const dialog = await screen.findByRole('dialog')
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' })
    const start = within(dialog).getByRole('button', { name: 'Start investigation' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(start)
    // Tab past the last button wraps to the first; Shift+Tab before the first wraps to the last.
    expect(fireEvent.keyDown(start, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(cancel)
    expect(fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(start)
    fireEvent.click(cancel)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(row)
  })
  it('returns focus to a By repo CI button after Escape', async () => {
    setup()
    const ci = await screen.findByRole('button', { name: /alpha CI.*slower/i })
    ci.focus()
    fireEvent.click(ci)
    await screen.findByRole('dialog')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(ci)
  })
  it('locks the page scroll while open and restores the prior value on close and on unmount', async () => {
    document.body.style.overflow = 'scroll'
    const { unmount } = (() => { setup(); return { unmount: () => cleanup() } })()
    const row = await screen.findByRole('button', { name: /PRs landed/ })
    fireEvent.click(row)
    await screen.findByRole('dialog')
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(document.body.style.overflow).toBe('scroll')
    fireEvent.click(row)
    await screen.findByRole('dialog')
    expect(document.body.style.overflow).toBe('hidden')
    unmount()
    expect(document.body.style.overflow).toBe('scroll')
    document.body.style.overflow = ''
  })
})

describe('Moving row keys (#5474)', () => {
  it('stops the page scrolling when Space or Enter opens the investigation', async () => {
    setup()
    const row = await screen.findByRole('button', { name: /PRs landed/ })
    expect(fireEvent.keyDown(row, { key: ' ' })).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(fireEvent.keyDown(row, { key: 'Enter' })).toBe(false)
  })
})

describe('Needs you and Stalled follow the drawn order (#5474)', () => {
  const widthIs = (width: number): void => { Object.defineProperty(window, 'innerWidth', { configurable: true, value: width }) }
  const follows = (a: HTMLElement, b: HTMLElement): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
  it('puts Needs you ahead of Stalled below 1440 px, where the panels stack with Needs first', async () => {
    widthIs(1280)
    setup()
    expect(follows(await screen.findByTestId('v2-needs-you'), await screen.findByTestId('v2-stalled'))).toBe(true)
  })
  it('puts Stalled ahead of Needs you at 1440 px and wider, where the grid draws Stalled on the left', async () => {
    widthIs(1440)
    setup()
    expect(follows(await screen.findByTestId('v2-stalled'), await screen.findByTestId('v2-needs-you'))).toBe(true)
  })
  it('keeps CSS order rules off both panels', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/page/v2/home-v2.css'), 'utf8')
    expect(css).not.toMatch(/\.v2-p-(needs|stalled)\s*\{[^}]*\border\s*:/)
  })
})

describe('reasons shown as text (#5474)', () => {
  it('wraps the autostart failure line instead of clipping it with an ellipsis', async () => {
    setup({ autostart: { setPaused: vi.fn(async () => { throw new Error('hub said no') }) } })
    fireEvent.click(await screen.findByRole('button', { name: /pause autostart/i }))
    const alert = await screen.findByTestId('v2-autostart-problem')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.style.textOverflow).not.toBe('ellipsis')
    expect(alert.style.whiteSpace).not.toBe('nowrap')
  })
  it('wraps the autostart read failure line too', async () => {
    setup({ autostart: { load: vi.fn(async () => { throw new Error('read broke') }) } })
    const problem = await screen.findByTestId('v2-autostart-problem')
    expect(problem.style.textOverflow).not.toBe('ellipsis')
  })
  it('prints a disabled Stalled button\'s reason as text under the row, and a row with no refusal prints none', () => {
    const base = { key: 'acme/app#2', name: 'Checkout', cause: 'ci-red', tag: 'CI RED', tone: 'red', detail: 'PR #4522 · test-app failing', button: 'Retry CI' } as const
    const refused = { ...base, press: { kind: 'unavailable', reason: 'The hub cannot rerun this check.' } } as unknown as StalledRow
    const ok = { ...base, key: 'b', name: 'Billing', press: { kind: 'discuss' } } as unknown as StalledRow
    render(<StalledRows rows={[refused, ok]} kickstart={undefined} discuss={() => undefined} />)
    const why = screen.getAllByTestId('v2-stalled-why')
    expect(why).toHaveLength(1)
    expect(why[0]?.textContent).toBe('The hub cannot rerun this check.')
    expect(why[0]?.closest('[data-testid="v2-stalled-row"]')?.textContent).toContain('Checkout')
    expect(screen.getAllByTestId('v2-stalled-row')[1]?.querySelector('[data-testid="v2-stalled-why"]')).toBeNull()
  })
})
