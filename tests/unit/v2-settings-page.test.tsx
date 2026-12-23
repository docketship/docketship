// @vitest-environment jsdom
// docketship v2 Settings (reqts/v2-subpages.md, S5): /v2/settings keeps every card of /settings, and each control calls the same SettingsApi method the current card calls.
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageHealth } from '../../src/core/page-rows-types.js'
import type { ModelSelectConfig } from '../../src/model-select/types.js'
import type { HubStatusReviewView } from '../../src/page/hub-setup-types.js'
import { emptyHealth } from '../../src/page/page-state.js'
import type { LimitsView, RepoSwitch, SettingsApi, SyncHealth } from '../../src/page/settings-types.js'
import { logEvent, pickerLog } from '../../src/page/picker-log.js'
import { SYNC_POLL_MS } from '../../src/page/settings-repos-card.js'
import { AUTO_MATCH_T3_THEME_KEY } from '../../src/page/t3-synced.js'
import { GH_APP_WRITE_KEY } from '../../src/util/pref-keys.js'
import { SettingsV2 } from '../../src/page/v2/settings-v2.js'
import { fakeSettingsApi } from '../helpers/settings-api.js'
import { memoryStorage } from '../helpers/memory-storage.js'
import { loadAttention } from '../helpers/v2-hidden-needs.js'
import { expectMoreMenuHoldsTheme } from '../helpers/v2-more-menu.js'

afterEach(cleanup)

const mount = (over: Partial<SettingsApi> = {}, extra: Partial<ComponentProps<typeof SettingsV2>> = {}) => {
  const api = fakeSettingsApi(over)
  const askWhy = vi.fn(async () => ({ threadId: 'thread-1' }))
  const storage = memoryStorage()
  render(<SettingsV2 api={api} askWhy={askWhy} storage={storage} {...extra} />)
  return { api, askWhy, storage }
}
const ALL_OPEN = { 'picker.v2.open.advanced.general': '1', 'picker.v2.open.advanced.limits': '1', 'picker.v2.open.advanced.models': '1' }
// A mount whose viewer already opened every Advanced expander (docketship#5473), for the tests of the expert fields.
const mountOpen = (over: Partial<SettingsApi> = {}, extra: Partial<ComponentProps<typeof SettingsV2>> = {}) => mount(over, { storage: memoryStorage(ALL_OPEN), ...extra })
const card = async (name: string): Promise<HTMLElement> => screen.findByRole('region', { name })
// A button the card disables while a save is in flight; a click on it before the answer lands does nothing.
const settled = async (scope: HTMLElement, name: string): Promise<void> => {
  await waitFor(() => expect(within(scope).getByRole('button', { name }).hasAttribute('disabled')).toBe(false))
}
const press = async (scope: HTMLElement, name: string | RegExp): Promise<void> => {
  fireEvent.click(within(scope).getByRole('button', { name }))
}

describe('SettingsV2 cards', () => {
  it('renders every card of the General, Autostart and Templates sections, with the GitHub App write card among the General ones', async () => {
    mountOpen()
    for (const name of ['Account and display', 'Automated GitHub writes', 'Passkeys', 'Signed-in browsers', 'Debug log', 'Policy ceiling', 'Thread limits', 'Story budget', 'Daily status review', 'Preview servers', 'Autostart models', 'Repos', 'Autostart repos', 'Templates']) {
      expect(await card(name)).toBeTruthy()
    }
    // the General section holds six cards here and the Autostart section seven since docketship#350
    expect(screen.getAllByText('6 CARDS').length).toBe(1)
    expect(screen.getAllByText('7 CARDS').length).toBe(1)
  })

  it('words the status line from the viewer, the passkey config and the ceiling', async () => {
    mount()
    await waitFor(() => expect(screen.getByRole('status', { name: '' }).textContent).toContain('2 need a look: passkeys (hub.origin unset), policy ceiling caps 1 repo'))
    expect(screen.getByTestId('v2-status').textContent).toContain('signed in as octo')
  })

  it('leaves out the passkeys, sessions and ceiling cards when the hub answers none', async () => {
    mount({ passkeys: vi.fn(async () => null), sessions: vi.fn(async () => null), policyCeiling: vi.fn(async () => null) } as Partial<SettingsApi>)
    await card('Account and display')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Passkeys' })).toBeNull())
    expect(screen.queryByRole('region', { name: 'Signed-in browsers' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Policy ceiling' })).toBeNull()
    expect(screen.getByText('3 CARDS')).toBeTruthy()
  })
})

describe('SettingsV2 System card (docketship#5126)', () => {
  const health = (): PageHealth => ({
    ...emptyHealth(), asOf: '2026-12-03T10:04:00.000Z', environmentLabels: { m2: 'Mini' },
    store: { backend: 'sqlite', status: 'up', latencyMs: 4, lastOkAt: null, lastWriteAt: null, freeBytes: 48_000_000_000, path: '/srv/docketship/hub/state.sqlite', reason: null },
    relay: { configured: true, status: 'up', connected: true, connectedAt: null, lastDeliveryAt: null, deliveries: 1, repos: ['acme/widgets'], sessionPath: null, reason: null },
  })

  it('renders the System card after the signed-in browsers and before the debug log, and counts it among the General cards', async () => {
    mountOpen({ systemHealth: vi.fn(async () => health()) })
    const system = await card('System')
    expect(within(system).getByRole('listitem', { name: 'State store' }).textContent).toContain('sqlite')
    expect(within(system).getByRole('listitem', { name: 'Relay' }).textContent).toContain('connected')
    const order = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))
    expect(order.indexOf('System')).toBe(order.indexOf('Signed-in browsers') + 1)
    expect(order.indexOf('Debug log')).toBeGreaterThan(order.indexOf('System'))
    // General with the System card, and Autostart
    expect(screen.getAllByText('7 CARDS').length).toBe(2)
  })

  it('leaves the card out when the api offers no health read or the page names no hub', async () => {
    mount({ systemHealth: vi.fn(async () => null) })
    await card('Account and display')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'System' })).toBeNull())
    // the General section holds six cards here and the Autostart section seven since docketship#350
    expect(screen.getAllByText('6 CARDS').length).toBe(1)
  })

  it('shows the failure text when the health read rejects', async () => {
    mount({ systemHealth: vi.fn(async () => { throw new Error('GET /api/system/health failed: 503') }) })
    const system = await card('System')
    expect(within(system).getByRole('alert').textContent).toContain('GET /api/system/health failed: 503')
  })
})

describe('SettingsV2 General controls', () => {
  it('saves the Auto-match switch and the GitHub App write switch as prefs', async () => {
    const { api } = mountOpen()
    const account = await card('Account and display')
    fireEvent.click(await within(account).findByRole('switch', { name: /Auto-match T3 theme/ }))
    await waitFor(() => expect(api.savePref).toHaveBeenCalledWith('picker.autoMatchT3Theme', 'true'))
    const gh = await card('Automated GitHub writes')
    await waitFor(() => expect(within(gh).getByRole('switch').getAttribute('aria-checked')).toBe('true'))
    fireEvent.click(within(gh).getByRole('switch'))
    await waitFor(() => expect(api.savePref).toHaveBeenCalledWith('hooks:gh-app-write', 'off'))
    await waitFor(() => expect(within(gh).getByRole('switch').getAttribute('aria-checked')).toBe('false'))
  })

  it('stores the palette under picker.theme and starts the T3 sync from the Match T3 entry', async () => {
    const { api, storage } = mount()
    const account = await card('Account and display')
    const palette = within(account).getByLabelText('Palette')
    fireEvent.change(palette, { target: { value: 'grove' } })
    expect(storage.data.get('picker.theme')).toBe('grove')
    fireEvent.change(palette, { target: { value: 't3-synced' } })
    await waitFor(() => expect(api.syncTheme).toHaveBeenCalledTimes(1))
  })

  it('lists the tailnet addresses and shows a failed read in red', async () => {
    mount({ tailnetAccess: vi.fn(async () => { throw new Error('tailnet down') }) } as Partial<SettingsApi>)
    const account = await card('Account and display')
    expect((await within(account).findByRole('alert')).textContent).toBe('tailnet down')
  })

  it('registers a passkey only when the hub has an origin, then reads the count again', async () => {
    const passkeys = vi.fn().mockResolvedValueOnce({ count: 0, configured: true }).mockResolvedValue({ count: 1, configured: true })
    const { api } = mount({ passkeys } as Partial<SettingsApi>)
    const panel = await card('Passkeys')
    await waitFor(() => expect(within(panel).getByRole('button', { name: /Register a passkey/ }).hasAttribute('disabled')).toBe(false))
    await press(panel, /Register a passkey/)
    await waitFor(() => expect(api.registerPasskey).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(within(panel).getByText('1 passkey registered')).toBeTruthy())
  })

  it('disables the passkey button and says why while hub.origin is unset', async () => {
    mount()
    const panel = await card('Passkeys')
    expect(within(panel).getByRole('button', { name: /Register a passkey/ }).hasAttribute('disabled')).toBe(true)
    expect(within(panel).getByText(/so a passkey cannot be registered/)).toBeTruthy()
  })

  it('names the config file, the JSON to add, and the restart when hub.origin is unset', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    mount()
    const panel = await card('Passkeys')
    expect(within(panel).getByText('~/.config/docketship/config.json')).toBeTruthy()
    const snippet = within(panel).getByTestId('v2-origin-snippet')
    expect(snippet.textContent).toContain('"hub": { "origin": "https://<host>:8977" }')
    expect(within(panel).getByText(/hub reads this file once at start, so restart the hub/)).toBeTruthy()
    await press(panel, 'Copy the hub.origin setting')
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(snippet.textContent))
  })

  it('revokes a browser session and drops its row', async () => {
    const { api } = mount()
    const panel = await card('Signed-in browsers')
    await within(panel).findByText('Safari on iPhone')
    await press(panel, 'Revoke Safari on iPhone')
    await waitFor(() => expect(api.revokeSession).toHaveBeenCalledWith('s2'))
    await waitFor(() => expect(within(panel).queryByText('Safari on iPhone')).toBeNull())
    expect(within(panel).getByText('THIS BROWSER')).toBeTruthy()
  })

  it('shows each signed-in browser by a short name and keeps the raw user agent as the tooltip', async () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
    mount({ sessions: vi.fn(async () => [{ id: 's1', createdAt: '2026-12-02T10:00:00Z', lastSeenAt: '2026-12-02T11:00:00Z', userAgent: ua, method: 'passkey', current: true }]) } as Partial<SettingsApi>)
    const panel = await card('Signed-in browsers')
    const name = await within(panel).findByText('Chrome 158 on macOS')
    expect(name.getAttribute('title')).toBe(ua)
    expect(within(panel).queryByText(/Mozilla/)).toBeNull()
  })

  it('names the config file and key that raise the policy ceiling', async () => {
    mount()
    const panel = await card('Policy ceiling')
    await within(panel).findByText('CAPPED: RISK')
    expect(panel.textContent).toContain('Raise it in the ceiling key of the file that defaultConfigPath names in ~/.config/docketship/config.json. The hub reads the default config on each request.')
  })

  it('draws the ceiling table with the capped repo marked', async () => {
    mount()
    const panel = await card('Policy ceiling')
    await within(panel).findByText('CAPPED: RISK')
    expect(within(panel).getAllByTestId('v2-ceiling-repo')).toHaveLength(2)
    expect(within(panel).getByText('CAPS 1 REPO')).toBeTruthy()
  })

  it('copies the debug log through the clipboard route and reports a refusal in red', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => { throw new Error('denied') }) } })
    mountOpen()
    const panel = await card('Debug log')
    await press(panel, 'Copy debug log')
    expect((await within(panel).findByRole('alert')).textContent).toContain('The browser refused the copy')
  })
})

describe('SettingsV2 Autostart controls', () => {
  it('saves the thread limits from the table and resets them to defaults', async () => {
    const { api } = mountOpen()
    const panel = await card('Thread limits')
    const input = await within(panel).findByLabelText('This machine running threads')
    expect((input as HTMLInputElement).value).toBe('7')
    fireEvent.change(input, { target: { value: '9' } })
    await press(panel, 'Save thread limits')
    await waitFor(() => expect(api.saveLimits).toHaveBeenCalledWith({ machine: { maxThreads: 9 } }))
    await press(panel, 'Reset to defaults')
    await waitFor(() => expect(api.resetLimits).toHaveBeenCalledTimes(1))
  })

  it('saves the story budget, refuses a fraction of a launch, and resets', async () => {
    const { api } = mountOpen()
    const panel = await card('Story budget')
    const launches = await within(panel).findByLabelText('Launches per story')
    fireEvent.change(launches, { target: { value: '2.5' } })
    await press(panel, 'Save story budget')
    expect((await within(panel).findByRole('alert')).textContent).toBe('Launches per story must be a whole number above 0.')
    expect(api.saveStoryBudget).not.toHaveBeenCalled()
    fireEvent.change(launches, { target: { value: '9' } })
    await press(panel, 'Save story budget')
    await waitFor(() => expect(api.saveStoryBudget).toHaveBeenCalledWith({ launches: 9, turns: 40, hours: 8 }))
    await press(panel, 'Reset to defaults')
    await waitFor(() => expect(api.resetStoryBudget).toHaveBeenCalledTimes(1))
  })

  it('shows both preview server limits, saves them, and saves an empty pinned limit as never (docketship#350)', async () => {
    const { api } = mountOpen({})
    const panel = await card('Preview servers')
    const minutes = await within(panel).findByRole('spinbutton', { name: 'Stop after (minutes)' }) as HTMLInputElement
    const pinned = within(panel).getByRole('spinbutton', { name: 'Pinned threads, stop after (hours)' }) as HTMLInputElement
    expect([minutes.value, pinned.value, pinned.placeholder]).toEqual(['15', '', 'never'])
    fireEvent.change(minutes, { target: { value: '30' } })
    fireEvent.change(pinned, { target: { value: '72' } })
    await press(panel, 'Save preview servers')
    await waitFor(() => expect(api.saveServerStop).toHaveBeenCalledWith({ minutes: 30, pinnedHours: 72 }))
    fireEvent.change(pinned, { target: { value: '' } })
    await within(panel).findByRole('button', { name: 'Save preview servers' }, { timeout: 5000 })
    await press(panel, 'Save preview servers')
    await waitFor(() => expect(api.saveServerStop).toHaveBeenLastCalledWith({ minutes: 30, pinnedHours: null }))
    fireEvent.change(minutes, { target: { value: '0' } })
    expect(within(panel).getByRole('alert').textContent).toBe('Enter whole minutes, 1 to 1440.')
    expect((await within(panel).findByRole('button', { name: 'Save preview servers' }, { timeout: 5000 }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the Daily status review toggle and time field, saves them, and shows the saved values after a reload (docketship#303)', async () => {
    const off = { settleFinished: false, settleReplaced: false, restartReview: false }
    let held = { enabled: false, time: '09:00', repairs: off, defaults: { enabled: false, time: '09:00', repairs: off }, reports: [] as never[] }
    const statusReview = vi.fn(async () => held)
    const saveStatusReview = vi.fn(async (setting: { enabled: boolean; time: string }) => { held = { ...held, ...setting }; return held })
    const first = mountOpen({ statusReview, saveStatusReview })
    const panel = await card('Daily status review')
    const toggle = await within(panel).findByRole('switch', { name: 'Daily status review' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    const time = within(panel).getByLabelText('Daily status review time (UTC)') as HTMLInputElement
    expect(time.value).toBe('09:00')
    fireEvent.change(time, { target: { value: '07:45' } })
    fireEvent.click(toggle)
    await waitFor(() => expect(saveStatusReview).toHaveBeenCalledWith({ enabled: true, time: '07:45' }))
    expect(first.api.saveStatusReview).toBe(saveStatusReview)
    cleanup()
    mountOpen({ statusReview, saveStatusReview })
    const reloaded = await card('Daily status review')
    await waitFor(() => expect(within(reloaded).getByRole('switch', { name: 'Daily status review' }).getAttribute('aria-checked')).toBe('true'))
    expect((within(reloaded).getByLabelText('Daily status review time (UTC)') as HTMLInputElement).value).toBe('07:45')
  })

  it('refuses a time that is not HH:MM before it calls the hub, and lists the newest report (docketship#303)', async () => {
    const statusReview = vi.fn(async () => ({
      enabled: true, time: '09:00', repairs: { settleFinished: false, settleReplaced: false, restartReview: false }, defaults: { enabled: false, time: '09:00', repairs: { settleFinished: false, settleReplaced: false, restartReview: false } },
      reports: [{ dueAt: '2026-12-21T09:00:00.000Z', kind: 'report' as const, stalls: [{ kind: 'owner-blocker' as const, subject: 'story:acme/app#10', held: 3, detail: 'acme/app#10 waits on the owner and holds 3 stories', clears: 'answer the parked question' }] }],
    }))
    const { api } = mountOpen({ statusReview })
    const panel = await card('Daily status review')
    expect((await within(panel).findByText(/Last report/)).textContent).toContain('1 stall')
    const time = within(panel).getByLabelText('Daily status review time (UTC)')
    fireEvent.change(time, { target: { value: '' } })
    await press(panel, 'Save time')
    expect((await within(panel).findByRole('alert')).textContent).toBe('Enter a time as HH:MM, 00:00 to 23:59 (UTC).')
    expect(api.saveStatusReview).not.toHaveBeenCalled()
  })

  it('shows a switch for each nightly repair kind, reads it from the view, and saves only the kind clicked (docketship#323)', async () => {
    const off = { settleFinished: false, settleReplaced: false, restartReview: false }
    let held = { enabled: true, time: '09:00', repairs: { ...off, settleReplaced: true }, defaults: { enabled: false, time: '09:00', repairs: off }, reports: [] as never[] }
    const statusReview = vi.fn(async () => held)
    const saveStatusReview = vi.fn(async (setting: { enabled: boolean; time: string; repairs?: Partial<typeof off> }) => { held = { ...held, ...setting, repairs: { ...held.repairs, ...setting.repairs } }; return held })
    mountOpen({ statusReview, saveStatusReview })
    const panel = await card('Daily status review')
    const finished = await within(panel).findByRole('switch', { name: 'Settle finished threads' })
    const replaced = within(panel).getByRole('switch', { name: 'Settle replaced threads' })
    const restart = within(panel).getByRole('switch', { name: 'Restart outdated reviews' })
    expect([finished, replaced, restart].map((el) => el.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
    fireEvent.click(restart)
    await waitFor(() => expect(saveStatusReview).toHaveBeenCalledWith({ enabled: true, time: '09:00', repairs: { restartReview: true } }))
    await waitFor(() => expect(within(panel).getByRole('switch', { name: 'Restart outdated reviews' }).getAttribute('aria-checked')).toBe('true'))
    fireEvent.click(within(panel).getByRole('switch', { name: 'Settle replaced threads' }))
    await waitFor(() => expect(saveStatusReview).toHaveBeenLastCalledWith({ enabled: true, time: '09:00', repairs: { settleReplaced: false } }))
  })

  it('says each repair kind is off until the owner turns it on, and no longer says the review repairs nothing (docketship#323)', async () => {
    mountOpen()
    const panel = await card('Daily status review')
    await within(panel).findByRole('switch', { name: 'Settle finished threads' })
    expect(panel.textContent).toContain('Each repair kind is off until you turn it on.')
    expect(panel.textContent).not.toContain('It files nothing and repairs nothing.')
  })

  it('counts the repairs made, skipped, failed and left from the newest report only (docketship#323)', async () => {
    const off = { settleFinished: false, settleReplaced: false, restartReview: false }
    const repair = (result: 'repaired' | 'skipped' | 'failed' | 'capped' | 'left', n: number) => ({ repair: 'settleFinished' as const, subject: `thread:t${n}`, result, detail: 'd' })
    const statusReview = vi.fn(async () => ({
      enabled: true, time: '09:00', repairs: off, defaults: { enabled: false, time: '09:00', repairs: off },
      reports: [
        { dueAt: '2026-12-21T09:00:00.000Z', kind: 'report' as const, stalls: [], repairs: [repair('repaired', 1), repair('repaired', 2), repair('skipped', 3), repair('capped', 4), repair('failed', 5), repair('left', 6), repair('left', 7), repair('left', 8)] },
        { dueAt: '2026-12-20T09:00:00.000Z', kind: 'report' as const, stalls: [], repairs: [repair('failed', 9)] },
      ],
    }))
    mountOpen({ statusReview })
    const panel = await card('Daily status review')
    const line = await within(panel).findByText(/Last report/)
    expect(line.textContent).toBe('Last report 2026-12-21 09:00 UTC: no stalls; repairs: 2 made, 2 skipped, 1 failed, 3 left')
  })

  it('counts zero repairs for a report that carries none (docketship#323)', async () => {
    const off = { settleFinished: false, settleReplaced: false, restartReview: false }
    const statusReview = vi.fn(async () => ({
      enabled: true, time: '09:00', repairs: off, defaults: { enabled: false, time: '09:00', repairs: off },
      reports: [{ dueAt: '2026-12-21T09:00:00.000Z', kind: 'report' as const, stalls: [{ kind: 'owner-blocker' as const, subject: 'story:acme/app#10', held: 3, detail: 'x', clears: 'y' }] }],
    }))
    mountOpen({ statusReview })
    const panel = await card('Daily status review')
    expect((await within(panel).findByText(/Last report/)).textContent).toBe('Last report 2026-12-21 09:00 UTC: 1 stall; repairs: 0 made, 0 skipped, 0 failed, 0 left')
  })

  describe('the report list (docketship#341)', () => {
    const off = { settleFinished: false, settleReplaced: false, restartReview: false }
    const view = (reports: HubStatusReviewView['reports'], repairs = off): HubStatusReviewView => ({ enabled: true, time: '09:00', repairs, defaults: { enabled: false, time: '09:00', repairs: off }, reports })
    const report = (day: number, extra: Record<string, unknown> = {}) => ({ dueAt: `2026-12-${day}T09:00:00.000Z`, kind: 'report' as const, stalls: [], repairs: [], ...extra })

    it('lists the three newest of four reports, newest first, each with its time (test: 1)', async () => {
      const statusReview = vi.fn(async () => view([report(21), report(20), report(19), report(18)]))
      mountOpen({ statusReview })
      const panel = await card('Daily status review')
      const items = await within(panel).findAllByRole('listitem')
      const reports = items.filter((item) => item.getAttribute('data-report') !== null)
      expect(reports.map((item) => item.getAttribute('data-report'))).toEqual(['2026-12-21T09:00:00.000Z', '2026-12-20T09:00:00.000Z', '2026-12-19T09:00:00.000Z'])
      expect(reports[0]!.textContent).toContain('2026-12-21 09:00 UTC')
      expect(panel.textContent).not.toContain('2026-12-18 09:00 UTC')
    })

    it('lists under a report every stall with its detail and what clears it, and every repair with kind, subject and result (test: 1)', async () => {
      const stall = { kind: 'thread-ended-silent' as const, subject: 'story:acme/app#10', detail: 'thread t1 ended with no outcome', clears: 'press Restart on the row' }
      const made = { repair: 'settleFinished' as const, subject: 'thread:t2', result: 'repaired' as const, detail: 'settled' }
      const failed = { repair: 'restartReview' as const, subject: 'pr:acme/app#11', result: 'failed' as const, detail: 'no head' }
      const statusReview = vi.fn(async () => view([report(21, { stalls: [stall], repairs: [made, failed] })]))
      mountOpen({ statusReview })
      const panel = await card('Daily status review')
      const item = (await within(panel).findAllByRole('listitem')).find((li) => li.getAttribute('data-report') !== null)!
      expect(item.textContent).toContain('story:acme/app#10')
      expect(item.textContent).toContain('thread t1 ended with no outcome')
      expect(item.textContent).toContain('press Restart on the row')
      expect(item.textContent).toContain('settleFinished thread:t2 repaired')
      expect(item.textContent).toContain('restartReview pr:acme/app#11 failed')
    })

    it('shows a skipped report with its time and its error (test: 2)', async () => {
      const statusReview = vi.fn(async () => view([{ dueAt: '2026-12-21T09:00:00.000Z', kind: 'skipped' as const, error: 'gh rate limit' }, report(20)]))
      mountOpen({ statusReview })
      const panel = await card('Daily status review')
      const item = (await within(panel).findAllByRole('listitem')).find((li) => li.getAttribute('data-report') === '2026-12-21T09:00:00.000Z')!
      expect(item.textContent).toContain('2026-12-21 09:00 UTC')
      expect(item.textContent).toContain('skipped')
      expect(item.textContent).toContain('gh rate limit')
    })

    it('shows a stall\'s repair value whether its repair switch is on or off (test: 3)', async () => {
      const stalls = ['settle', 'restart', 'review'].map((repair, n) => ({ kind: 'thread-superseded' as const, subject: `story:acme/app#${n}`, repair: repair as 'settle' | 'restart' | 'review', detail: `d${n}`, clears: 'c' }))
      for (const repairs of [off, { settleFinished: true, settleReplaced: true, restartReview: true }]) {
        const statusReview = vi.fn(async () => view([report(21, { stalls })], repairs))
        mountOpen({ statusReview })
        const panel = await card('Daily status review')
        const item = (await within(panel).findAllByRole('listitem')).find((li) => li.getAttribute('data-report') !== null)!
        for (const [n, value] of ['settle', 'restart', 'review'].entries()) expect(within(item).getByText(new RegExp(`story:acme/app#${n}`)).closest('li')!.textContent).toContain(`repair: ${value}`)
        cleanup()
      }
    })
  })

  it('saves the model table with the threshold, and resets it', async () => {
    const saveModelSelect = vi.fn(async (_config: ModelSelectConfig) => ({ warnings: [] as string[] }))
    const { api } = mountOpen({ saveModelSelect })
    const panel = await card('Autostart models')
    const threshold = await within(panel).findByLabelText('Claude 7-day threshold (%)')
    fireEvent.change(threshold, { target: { value: '55' } })
    fireEvent.change(within(panel).getByLabelText('Menial claude level'), { target: { value: 'low' } })
    await press(panel, 'Save models')
    await waitFor(() => expect(api.saveModelSelect).toHaveBeenCalledTimes(1))
    const sent = saveModelSelect.mock.calls[0]![0]
    expect(sent.threshold).toBe(55)
    expect(sent.table?.menial?.claude).toEqual({ instanceId: 'claudeAgent', model: 'sonnet', options: [{ id: 'effort', value: 'low' }] })
    await waitFor(() => expect(within(panel).getByText(/Saved. Applies to the next autostart/)).toBeTruthy())
    await press(panel, 'Reset to defaults')
    await waitFor(() => expect(api.resetModelSelect).toHaveBeenCalledTimes(1))
  })

  it('flips a repo switch through setRepoEnabled and counts the repos on', async () => {
    const { api } = mount()
    const panel = await card('Repos')
    const gadgets = await within(panel).findByRole('switch', { name: 'acme/gadgets' })
    expect(within(panel).getByText(/\/ 2 ON/)).toBeTruthy()
    fireEvent.click(gadgets)
    await waitFor(() => expect(api.setRepoEnabled).toHaveBeenCalledWith('acme/gadgets', true))
    await waitFor(() => expect(gadgets.getAttribute('aria-checked')).toBe('true'))
  })

  // Review of #5423: the GitHub list costs several gh calls on the hub, so the card reads it only when the owner opens the Add control.
  it('reads the GitHub repos only when Add a repo is opened', async () => {
    const offeredRepos = vi.fn(async () => ({ offered: ['acme/tool'], problem: null }))
    mount({ offeredRepos })
    const panel = await card('Repos')
    await within(panel).findByRole('button', { name: 'Add a repo' })
    expect(offeredRepos).not.toHaveBeenCalled()
    fireEvent.click(within(panel).getByRole('button', { name: 'Add a repo' }))
    await within(panel).findByRole('checkbox', { name: 'acme/tool' })
    expect(offeredRepos).toHaveBeenCalledTimes(1)
  })

  it('filters the repos GitHub offers, adds the picked ones through addRepos, and lists them as they land', async () => {
    const { api } = mount()
    const panel = await card('Repos')
    fireEvent.click(await within(panel).findByRole('button', { name: 'Add a repo' }))
    await within(panel).findByRole('checkbox', { name: 'acme/tool' })
    expect(within(panel).getAllByRole('checkbox')).toHaveLength(3)
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Filter GitHub repos' }), { target: { value: 'ACME' } })
    expect(within(panel).getAllByRole('checkbox').map((box) => box.getAttribute('aria-label'))).toEqual(['acme/tool', 'acme/docs'])
    expect((within(panel).getByRole('button', { name: 'Add repos' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'acme/tool' }))
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'acme/docs' }))
    await press(panel, 'Add repos')
    await waitFor(() => expect(api.addRepos).toHaveBeenCalledWith(['acme/tool', 'acme/docs']))
    expect(await within(panel).findByRole('switch', { name: 'acme/tool' })).toBeTruthy()
    expect(within(panel).getByText(/\/ 4 ON/)).toBeTruthy()
    expect(within(panel).queryByRole('checkbox', { name: 'acme/tool' })).toBeNull()
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Filter GitHub repos' }), { target: { value: '' } })
    expect(within(panel).getByRole('checkbox', { name: 'other/site' })).toBeTruthy()
  })

  it('names why no repo is offered: every repo listed, or the text gh failed with', async () => {
    const every = mount({ offeredRepos: vi.fn(async () => ({ offered: [], problem: null })) })
    const first = await card('Repos')
    fireEvent.click(await within(first).findByRole('button', { name: 'Add a repo' }))
    expect(await within(first).findByText("Every GitHub repo the hub's gh can see is already listed.")).toBeTruthy()
    expect(every.api.addRepos).not.toHaveBeenCalled()
    cleanup()
    mount({ offeredRepos: vi.fn(async () => ({ offered: [], problem: 'gh repo list failed on the hub machine: not signed in' })) })
    const second = await card('Repos')
    fireEvent.click(await within(second).findByRole('button', { name: 'Add a repo' }))
    expect(await within(second).findByText('gh repo list failed on the hub machine: not signed in')).toBeTruthy()
    expect(within(second).queryByText(/already listed/)).toBeNull()
  })

  it('shows the hub\'s error when an add fails, keeps the picks, and dismisses the error', async () => {
    const addRepos = vi.fn(async () => { throw new Error('could not add acme/tool to the registry: registry is read-only') })
    mount({ addRepos })
    const panel = await card('Repos')
    fireEvent.click(await within(panel).findByRole('button', { name: 'Add a repo' }))
    fireEvent.click(await within(panel).findByRole('checkbox', { name: 'acme/tool' }))
    await press(panel, 'Add repos')
    expect(await within(panel).findByText(/registry is read-only/)).toBeTruthy()
    expect((within(panel).getByRole('checkbox', { name: 'acme/tool' }) as HTMLInputElement).checked).toBe(true)
    await press(panel, 'Dismiss')
    expect(within(panel).queryByText(/registry is read-only/)).toBeNull()
  })

  it('orders, removes and adds autostart repos through saveAutostartRepos', async () => {
    // A save that answers a few timers late is what a loaded machine does; the card keeps its buttons disabled until the answer lands.
    const saveAutostartRepos = vi.fn(async (repos: string[]) => {
      await new Promise((resolve) => setTimeout(resolve, 60))
      return { set: true, repos: repos.map((repo, position) => ({ repo, position, max: 1, labels: [], running: 0 })) }
    })
    const { api } = mount({ saveAutostartRepos })
    const panel = await card('Autostart repos')
    await within(panel).findByText('acme/other')
    await press(panel, 'Move acme/other up')
    await waitFor(() => expect(api.saveAutostartRepos).toHaveBeenLastCalledWith(['acme/other', 'acme/widgets']))
    await settled(panel, 'Remove acme/widgets')
    await press(panel, 'Remove acme/widgets')
    await waitFor(() => expect(api.saveAutostartRepos).toHaveBeenLastCalledWith(['acme/other']))
    await settled(panel, 'Remove acme/other')
    fireEvent.change(within(panel).getByLabelText('Add autostart repo'), { target: { value: 'acme/gadgets' } })
    await press(panel, 'Add')
    await waitFor(() => expect(api.saveAutostartRepos).toHaveBeenLastCalledWith(['acme/other', 'acme/gadgets']))
  })
})

describe('SettingsV2 Autostart loading, retry and empty states', () => {
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined)

  // docketship#5472 (interface rule 4): a card whose read is pending draws blocks at its answer's size; the words "Loading…" are gone.
  it('draws skeleton blocks in the limits, budget and models cards while their reads are pending, with no Loading… text', async () => {
    mount({ limits: vi.fn(never) as SettingsApi['limits'], storyBudget: vi.fn(never) as SettingsApi['storyBudget'], modelSelect: vi.fn(never) as SettingsApi['modelSelect'] })
    for (const name of ['Thread limits', 'Story budget', 'Autostart models']) {
      const panel = await card(name)
      expect(within(panel).getByTestId('v2-skeleton'), name).toBeTruthy()
      expect(within(panel).queryByText('Loading…'), name).toBeNull()
    }
  })

  it('reads the limits again from Retry reading limits after a failed read, and the error clears', async () => {
    const limits = vi.fn<SettingsApi['limits']>()
    const ok = await fakeSettingsApi().limits()
    limits.mockRejectedValueOnce(new Error('hub offline')).mockResolvedValue(ok)
    mountOpen({ limits })
    const panel = await card('Thread limits')
    expect((await within(panel).findByRole('alert')).textContent).toContain('hub offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading limits' }))
    expect(await within(panel).findByLabelText('This machine running threads')).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
  })

  it('reads the story budget again from Retry reading budget after a failed read', async () => {
    const storyBudget = vi.fn<SettingsApi['storyBudget']>()
    const ok = await fakeSettingsApi().storyBudget()
    storyBudget.mockRejectedValueOnce(new Error('hub offline')).mockResolvedValue(ok)
    mount({ storyBudget })
    const panel = await card('Story budget')
    expect((await within(panel).findByRole('alert')).textContent).toContain('hub offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading budget' }))
    expect(await within(panel).findByLabelText('Launches per story')).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
  })

  it('reads the model table again from Retry reading models after a failed read', async () => {
    const modelSelect = vi.fn<SettingsApi['modelSelect']>()
    const ok = await fakeSettingsApi().modelSelect()
    modelSelect.mockRejectedValueOnce(new Error('hub offline')).mockResolvedValue(ok)
    mountOpen({ modelSelect })
    const panel = await card('Autostart models')
    expect((await within(panel).findByRole('alert')).textContent).toContain('hub offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading models' }))
    expect(await within(panel).findByLabelText('Claude 7-day threshold (%)')).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
  })

  it('shows the error text when the repo list read fails, and says no repo is on the autostart list when it is empty', async () => {
    mount({
      repos: vi.fn(async () => { throw new Error('repos read failed') }),
      autostartRepos: vi.fn(async () => ({ set: true, repos: [] })),
    })
    const panel = await card('Autostart repos')
    expect(await within(panel).findByText('No repo is on the autostart list yet.')).toBeTruthy()
    expect((await within(panel).findByRole('alert')).textContent).toContain('repos read failed')
  })
})

describe('SettingsV2 Templates', () => {
  it('lists each action with its source, saves a personal copy, removes it and previews a row', async () => {
    const { api } = mount()
    const panel = await card('Templates')
    const list = await within(panel).findByRole('list', { name: 'Actions' })
    expect(within(list).getByText('PERSONAL')).toBeTruthy()
    expect(within(list).getByText('DEFAULT')).toBeTruthy()
    const editor = within(panel).getByLabelText('Answer issue template')
    fireEvent.change(editor, { target: { value: 'edited' } })
    await press(panel, 'Save personal copy')
    await waitFor(() => expect(api.save).toHaveBeenCalledWith('answer', 'edited'))
    await press(panel, 'Remove personal copy')
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('answer'))
    await press(panel, 'Preview')
    await waitFor(() => expect(api.preview).toHaveBeenCalledWith('answer', 'acme/widgets#1', 'edited'))
    expect(await within(panel).findByLabelText('Preview of Answer issue')).toBeTruthy()
  })

  it('reads the templates again from Retry reading templates after one read failed, and the error clears', async () => {
    const templates = vi.fn<SettingsApi['templates']>()
    const ok = await fakeSettingsApi().templates('/work/widgets')
    templates.mockRejectedValueOnce(new Error('hub offline')).mockResolvedValue(ok)
    mount({ templates })
    const panel = await card('Templates')
    expect((await within(panel).findByRole('alert')).textContent).toContain('hub offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading templates' }))
    expect(await within(panel).findByRole('list', { name: 'Actions' })).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
    expect(within(panel).getByLabelText('Answer issue template')).toBeTruthy()
  })

  it('says why Save personal copy is off while the draft is empty, and drops the hint once text is typed', async () => {
    mount()
    const panel = await card('Templates')
    const editor = await within(panel).findByLabelText('Answer issue template')
    fireEvent.change(editor, { target: { value: '' } })
    expect(within(panel).getByText('Type a template to save a copy.')).toBeTruthy()
    fireEvent.change(editor, { target: { value: 'text' } })
    expect(within(panel).queryByText('Type a template to save a copy.')).toBeNull()
  })

  it('links the empty state to the Setup page', async () => {
    mount({ projects: vi.fn(async () => []) })
    const panel = await card('Templates')
    const link = await within(panel).findByRole('link', { name: 'Add a repo in Setup' })
    expect(link.getAttribute('href')).toBe('/setup')
  })

  it('opens another action in the editor from the list', async () => {
    mount()
    const panel = await card('Templates')
    const list = await within(panel).findByRole('list', { name: 'Actions' })
    fireEvent.click(within(list).getByRole('button', { name: /Start issue/ }))
    expect(within(list).getByRole('button', { name: /Start issue/ }).getAttribute('aria-current')).toBe('true')
    expect((within(panel).getByLabelText('Start issue template') as HTMLTextAreaElement).closest('[hidden]')).toBeNull()
  })

  it('starts a Discuss thread that carries the panel title', async () => {
    const { askWhy } = mount()
    await card('Story budget')
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the story budget panel in a new thread' }))
    await waitFor(() => expect(askWhy).toHaveBeenCalledTimes(1))
    expect((askWhy.mock.calls[0] as unknown as [string])[0]).toContain('Story budget')
  })

  // docketship#5470: the card's Discuss button waits for the hub and shows its refusal, instead of a check mark at once.
  it('shows the hub\'s refusal beside a Discuss button when no thread starts', async () => {
    const { askWhy } = mount()
    askWhy.mockRejectedValue(new Error('no T3 environment'))
    await card('Story budget')
    fireEvent.click(screen.getByRole('button', { name: 'Discuss the story budget panel in a new thread' }))
    expect((await screen.findAllByRole('alert')).some((el) => el.textContent?.includes('no T3 environment'))).toBe(true)
  })
})

describe('SettingsV2 MORE menu', () => {
  it('puts the page links in the frame menu, beside the theme switch at its foot', async () => {
    mount()
    expectMoreMenuHoldsTheme('Docs')
  })
})

describe('SettingsV2 hidden repos (docketship#5357)', () => {
  afterEach(() => history.replaceState(null, '', '/'))

  // docketship#5467: Settings applies to every repo whatever the filter says, so the header names that scope in place of a filter that does nothing.
  it('shows an ALL REPOS scope note in place of the repo filter', async () => {
    mount({}, { loadBuild: async () => null, loadAttention })
    expect((await screen.findByTestId('v2-repo-scope')).textContent).toBe('ALL REPOS')
    expect(screen.queryByRole('button', { name: /^Repos:/ })).toBeNull()
  })

  it('counts the owner-queue rows of repos the filter hides under the repo filter', async () => {
    history.replaceState(null, '', '/v2/settings?repos=acme/app')
    mount({}, { loadBuild: async () => null, loadAttention })
    expect((await screen.findByTestId('v2-hidden-needs')).textContent).toBe('1 hidden need you')
  })
})

// docketship#5463: validation, request sequencing, read failures and zero states of the Settings cards.
const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const alertNamed = (scope: HTMLElement, name: string): HTMLElement | null => within(scope).queryByRole('alert', { name })

describe('SettingsV2 ModelsCard and LimitsCard validation (#5463)', () => {
  it('refuses a blank, negative or over-100 threshold with an inline error and never calls saveModelSelect', async () => {
    const { api } = mountOpen()
    const panel = await card('Autostart models')
    const threshold = await within(panel).findByLabelText('Claude 7-day threshold (%)')
    for (const value of ['', '-1', '101']) {
      fireEvent.change(threshold, { target: { value } })
      await press(panel, 'Save models')
      await waitFor(() => expect(alertNamed(panel, 'Claude 7-day threshold (%) problem')?.textContent).toBe('Enter a number from 0 to 100.'))
      await settled(panel, 'Save models')
    }
    expect(api.saveModelSelect).not.toHaveBeenCalled()
    fireEvent.change(threshold, { target: { value: '55' } })
    expect(alertNamed(panel, 'Claude 7-day threshold (%) problem')).toBeNull()
    await press(panel, 'Save models')
    await waitFor(() => expect(api.saveModelSelect).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.saveModelSelect).mock.calls[0]![0].threshold).toBe(55)
  })

  it('keeps an edit made while the model table saves, instead of overwriting it with the reload', async () => {
    const gate = deferred<{ warnings: string[] }>()
    const { api } = mountOpen({ saveModelSelect: vi.fn(() => gate.promise) })
    const panel = await card('Autostart models')
    const threshold = await within(panel).findByLabelText('Claude 7-day threshold (%)')
    fireEvent.change(threshold, { target: { value: '55' } })
    await press(panel, 'Save models')
    await waitFor(() => expect(api.saveModelSelect).toHaveBeenCalledTimes(1))
    fireEvent.change(threshold, { target: { value: '60' } })
    fireEvent.change(within(panel).getByLabelText('Menial claude level'), { target: { value: 'low' } })
    await act(async () => gate.resolve({ warnings: [] }))
    await waitFor(() => expect(api.modelSelect).toHaveBeenCalledTimes(2))
    await within(panel).findByText(/Saved. Applies to the next autostart/)
    expect((threshold as HTMLInputElement).value).toBe('60')
    expect((within(panel).getByLabelText('Menial claude level') as HTMLSelectElement).value).toBe('low')
  })

  it('shows a per-field error for each invalid Thread limits field and never calls saveLimits', async () => {
    const { api } = mountOpen()
    const panel = await card('Thread limits')
    fireEvent.change(await within(panel).findByLabelText('This machine running threads'), { target: { value: '0' } })
    fireEvent.change(within(panel).getByLabelText('This machine admit CPU busy'), { target: { value: '1.5' } })
    fireEvent.change(within(panel).getByLabelText('Park after (minutes)'), { target: { value: '2.5' } })
    await press(panel, 'Save thread limits')
    await waitFor(() => expect(alertNamed(panel, 'This machine running threads problem')?.textContent).toBe('Enter a whole number, 1 or more.'))
    expect(alertNamed(panel, 'This machine admit CPU busy problem')?.textContent).toBe('Enter a number from 0.01 to 1.')
    expect(alertNamed(panel, 'Park after (minutes) problem')?.textContent).toBe('Enter a whole number, 0 or more.')
    expect(alertNamed(panel, 'This machine autostarts per hour problem')).toBeNull()
    expect(api.saveLimits).not.toHaveBeenCalled()
    fireEvent.change(within(panel).getByLabelText('This machine running threads'), { target: { value: '3' } })
    expect(alertNamed(panel, 'This machine running threads problem')).toBeNull()
  })
})

describe('SettingsV2 LimitsCard machine switches (#5463)', () => {
  const machineView = async (machine: string, threads: number, machines = ['m1', 'm2', 'm3']): Promise<LimitsView> => ({ ...(await fakeSettingsApi().limits()), limits: { machine: { maxThreads: threads } }, forMachine: machine, machines })
  const threadsInput = (panel: HTMLElement): HTMLInputElement => within(panel).getByLabelText('This machine running threads') as HTMLInputElement

  it('ignores a late answer for a machine the owner already left', async () => {
    const slow = deferred<LimitsView>()
    const limits = vi.fn(async (machine?: string) => (machine === 'm2' ? slow.promise : machineView(machine ?? 'm1', machine === 'm3' ? 33 : 11)))
    mountOpen({ limits })
    const panel = await card('Thread limits')
    await within(panel).findByLabelText('This machine running threads')
    fireEvent.click(within(panel).getByRole('button', { name: 'M2' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'M3' }))
    await waitFor(() => expect(threadsInput(panel).value).toBe('33'))
    await act(async () => slow.resolve(await machineView('m2', 22)))
    expect(threadsInput(panel).value).toBe('33')
    expect(within(panel).getByRole('button', { name: 'M3' }).getAttribute('aria-pressed')).toBe('true')
    expect(within(panel).getByRole('button', { name: 'M2' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('disables Save while another machine loads, and saves the numbers to the machine they were loaded for', async () => {
    const slow = deferred<LimitsView>()
    const limits = vi.fn(async (machine?: string) => (machine === 'm2' ? slow.promise : machineView(machine ?? 'm1', 11)))
    const { api } = mountOpen({ limits })
    const panel = await card('Thread limits')
    await within(panel).findByLabelText('This machine running threads')
    fireEvent.click(within(panel).getByRole('button', { name: 'M2' }))
    expect(within(panel).getByRole('button', { name: 'Save thread limits' }).hasAttribute('disabled')).toBe(true)
    await act(async () => slow.resolve(await machineView('m2', 22)))
    await waitFor(() => expect(threadsInput(panel).value).toBe('22'))
    fireEvent.change(threadsInput(panel), { target: { value: '5' } })
    await press(panel, 'Save thread limits')
    await waitFor(() => expect(api.saveLimits).toHaveBeenCalledWith({ machine: { maxThreads: 5 } }, 'm2'))
  })

  it('warns before a machine switch drops unsaved numbers, and keeps them on Keep editing', async () => {
    const limits = vi.fn(async (machine?: string) => machineView(machine ?? 'm1', machine === 'm2' ? 22 : 11))
    mountOpen({ limits })
    const panel = await card('Thread limits')
    await within(panel).findByLabelText('This machine running threads')
    fireEvent.change(threadsInput(panel), { target: { value: '9' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'M2' }))
    expect(within(panel).getByRole('status', { name: 'Unsaved limits' }).textContent).toMatch(/unsaved.*M1.*M2/i)
    expect(limits).not.toHaveBeenCalledWith('m2')
    fireEvent.click(within(panel).getByRole('button', { name: 'Keep editing' }))
    expect(threadsInput(panel).value).toBe('9')
    expect(within(panel).queryByRole('status', { name: 'Unsaved limits' })).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'M2' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Discard and switch' }))
    await waitFor(() => expect(threadsInput(panel).value).toBe('22'))
    expect(limits).toHaveBeenCalledWith('m2')
  })

  it('shows a failed switch in red and clears the banner once a later switch loads', async () => {
    const limits = vi.fn(async (machine?: string) => machineView(machine ?? 'm1', 11))
    limits.mockImplementationOnce(async () => machineView('m1', 11)).mockRejectedValueOnce(new Error('machine m2 offline'))
    mountOpen({ limits })
    const panel = await card('Thread limits')
    await within(panel).findByLabelText('This machine running threads')
    fireEvent.click(within(panel).getByRole('button', { name: 'M2' }))
    expect((await within(panel).findByRole('alert')).textContent).toContain('machine m2 offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'M3' }))
    await waitFor(() => expect(within(panel).queryByRole('alert')).toBeNull())
  })

  it('names the totals column by the number of machines the hub reads', async () => {
    const three = mountOpen({ limits: vi.fn(async () => machineView('m1', 11)) })
    const panel = await card('Thread limits')
    await within(panel).findByLabelText('This machine running threads')
    expect(within(panel).getByText('ALL 3 MACHINES')).toBeTruthy()
    expect(within(panel).queryByText('BOTH MACHINES')).toBeNull()
    expect(within(panel).getByLabelText('All 3 machines running threads')).toBeTruthy()
    expect(three.api.limits).toHaveBeenCalled()
  })

  it('says BOTH MACHINES for two machines and THIS MACHINE ONLY when the hub lists one', async () => {
    cleanup()
    mountOpen({ limits: vi.fn(async () => machineView('m1', 11, ['m1', 'm2'])) })
    expect(await within(await card('Thread limits')).findByText('BOTH MACHINES')).toBeTruthy()
    cleanup()
    mount({ limits: vi.fn(async () => machineView('m1', 11, ['m1'])) })
    expect(await within(await card('Thread limits')).findByText('THIS MACHINE ONLY')).toBeTruthy()
  })
})

describe('SettingsV2 TemplatesCard project switches (#5463)', () => {
  const projects = [{ project: '/p1', label: 'p1', ready: 1, total: 1 }, { project: '/p2', label: 'p2', ready: 1, total: 1 }, { project: '/p3', label: 'p3', ready: 1, total: 1 }]
  const entries = async () => (await fakeSettingsApi().templates('/p1')).templates
  const projectSelect = (panel: HTMLElement): HTMLSelectElement => within(panel).getByLabelText('Project') as HTMLSelectElement

  it('ignores a late templates answer for a project the owner already left', async () => {
    const templates = await entries()
    const slow = deferred<{ repo: string | null; templates: typeof templates }>()
    mount({
      projects: vi.fn(async () => projects),
      templates: vi.fn(async (project: string) => (project === '/p2' ? slow.promise : { repo: project === '/p3' ? 'new/repo' : 'first/repo', templates })),
    })
    const panel = await card('Templates')
    await within(panel).findByText('first/repo')
    fireEvent.change(projectSelect(panel), { target: { value: '/p2' } })
    fireEvent.change(projectSelect(panel), { target: { value: '/p3' } })
    await within(panel).findByText('new/repo')
    await act(async () => slow.resolve({ repo: 'late/repo', templates }))
    expect(within(panel).queryByText('late/repo')).toBeNull()
    expect(within(panel).getByText('new/repo')).toBeTruthy()
  })

  it('warns before a project switch drops an unsaved template edit, and keeps it on Keep editing', async () => {
    const { api } = mount({ projects: vi.fn(async () => projects) })
    const panel = await card('Templates')
    const editor = await within(panel).findByLabelText('Answer issue template')
    fireEvent.change(editor, { target: { value: 'edited' } })
    fireEvent.change(projectSelect(panel), { target: { value: '/p2' } })
    expect(within(panel).getByRole('status', { name: 'Unsaved templates' }).textContent).toMatch(/unsaved/i)
    expect(api.templates).not.toHaveBeenCalledWith('/p2')
    fireEvent.click(within(panel).getByRole('button', { name: 'Keep editing' }))
    expect(projectSelect(panel).value).toBe('/p1')
    expect((within(panel).getByLabelText('Answer issue template') as HTMLTextAreaElement).value).toBe('edited')
    fireEvent.change(projectSelect(panel), { target: { value: '/p2' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Discard and switch' }))
    await waitFor(() => expect(api.templates).toHaveBeenCalledWith('/p2'))
  })

  it('keeps an edit made while a template saves, instead of overwriting it with the reload', async () => {
    const [answer, start] = await entries() as [Awaited<ReturnType<typeof entries>>[number], Awaited<ReturnType<typeof entries>>[number]]
    const gate = deferred<undefined>()
    const templates = vi.fn(async (_project: string) => ({ repo: 'acme/widgets', templates: [answer, start] }))
    mount({ templates, save: vi.fn(() => gate.promise) })
    const panel = await card('Templates')
    const editor = await within(panel).findByLabelText('Answer issue template') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'saved v1' } })
    await press(panel, 'Save personal copy')
    fireEvent.change(editor, { target: { value: 'saved v1 and more' } })
    templates.mockImplementation(async () => ({ repo: 'acme/widgets', templates: [{ ...answer, text: 'saved v1' }, start] }))
    await act(async () => gate.resolve(undefined))
    await waitFor(() => expect(templates).toHaveBeenCalledTimes(2))
    expect(editor.value).toBe('saved v1 and more')
  })

  it('keeps the Project selector usable when the templates read fails, and clears the error when another project loads', async () => {
    const templates = await entries()
    const read = vi.fn(async (project: string) => {
      if (project === '/p1') throw new Error('templates offline')
      return { repo: 'acme/other', templates }
    })
    mount({ projects: vi.fn(async () => projects), templates: read })
    const panel = await card('Templates')
    expect((await within(panel).findByRole('alert')).textContent).toContain('templates offline')
    expect(within(panel).getByRole('button', { name: 'Retry reading templates' })).toBeTruthy()
    fireEvent.change(projectSelect(panel), { target: { value: '/p2' } })
    expect(await within(panel).findByRole('list', { name: 'Actions' })).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
  })
})

describe('SettingsV2 Repos cards stay in step (#5463)', () => {
  it('re-reads the autostart list and the registry after a repo switch flips', async () => {
    const { api } = mount()
    const repos = await card('Repos')
    await within(await card('Autostart repos')).findByText('acme/other')
    expect(api.autostartRepos).toHaveBeenCalledTimes(1)
    fireEvent.click(within(repos).getByRole('switch', { name: 'acme/gadgets' }))
    await waitFor(() => expect(api.autostartRepos).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.repos).mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('runs concurrent repo toggles one after the other, so a stale answer cannot undo an earlier one', async () => {
    const gates: Array<() => void> = []
    const state: Record<string, boolean> = { 'acme/widgets': true, 'acme/gadgets': false }
    const list = (): RepoSwitch[] => Object.entries(state).map(([repo, enabled]) => ({ repo, enabled }))
    const setRepoEnabled = vi.fn(async (repo: string, enabled: boolean) => {
      await new Promise<void>((release) => gates.push(release))
      state[repo] = enabled
      return list()
    })
    mount({ setRepoEnabled })
    const repos = await card('Repos')
    const widgets = await within(repos).findByRole('switch', { name: 'acme/widgets' })
    fireEvent.click(widgets)
    fireEvent.click(within(repos).getByRole('switch', { name: 'acme/gadgets' }))
    await waitFor(() => expect(setRepoEnabled).toHaveBeenCalledTimes(1))
    expect(gates.length).toBe(1)
    await act(async () => gates[0]!())
    await waitFor(() => expect(setRepoEnabled).toHaveBeenCalledTimes(2))
    await act(async () => gates[1]!())
    await waitFor(() => expect(within(repos).getByRole('switch', { name: 'acme/gadgets' }).getAttribute('aria-checked')).toBe('true'))
    expect(within(repos).getByRole('switch', { name: 'acme/widgets' }).getAttribute('aria-checked')).toBe('false')
  })
})

describe('SettingsV2 read failures show a card error and a Retry button (#5463)', () => {
  it('shows a failed sessions read in the Signed-in browsers card and reads it again from Retry', async () => {
    const ok = await fakeSettingsApi().sessions!()
    const sessions = vi.fn<NonNullable<SettingsApi['sessions']>>().mockRejectedValueOnce(new Error('sessions offline')).mockResolvedValue(ok)
    mount({ sessions })
    const panel = await card('Signed-in browsers')
    expect((await within(panel).findByRole('alert')).textContent).toContain('sessions offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading browsers' }))
    expect((await within(panel).findAllByRole('button', { name: /^Revoke/ })).length).toBe(2)
    expect(within(panel).queryByRole('alert')).toBeNull()
  })

  it('shows a failed API tokens read in its card and reads it again from Retry', async () => {
    const apiTokens = vi.fn<NonNullable<SettingsApi['apiTokens']>>().mockRejectedValueOnce(new Error('tokens offline')).mockResolvedValue([])
    mount({ apiTokens, createApiToken: vi.fn(), revokeApiToken: vi.fn() } as Partial<SettingsApi>)
    const panel = await card('API tokens')
    expect((await within(panel).findByRole('alert')).textContent).toContain('tokens offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading API tokens' }))
    expect(await within(panel).findByText('No API token exists.')).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
  })

  it('frames a failed passkeys read in the Passkeys card with a Retry button', async () => {
    const passkeys = vi.fn<NonNullable<SettingsApi['passkeys']>>().mockRejectedValueOnce(new Error('passkeys offline')).mockResolvedValue({ count: 2, configured: true })
    mount({ passkeys })
    const panel = await card('Passkeys')
    expect((await within(panel).findByRole('alert')).textContent).toContain('passkeys offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading passkeys' }))
    expect(await within(panel).findByText('2 passkeys registered')).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
  })

  it('shows a failed repos read in the Repos card with Retry, and Add a repo returns once it reads', async () => {
    let fail = true
    const repos = vi.fn(async () => {
      if (fail) throw new Error('repos offline')
      return [{ repo: 'acme/widgets', enabled: true }]
    })
    mount({ repos })
    const panel = await card('Repos')
    expect((await within(panel).findByRole('alert')).textContent).toContain('repos offline')
    expect(within(panel).queryByRole('button', { name: 'Add a repo' })).toBeNull()
    fail = false
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading repos' }))
    expect(await within(panel).findByRole('button', { name: 'Add a repo' })).toBeTruthy()
    expect(within(panel).queryByRole('alert')).toBeNull()
  })

  it('shows a first failed sync health read with Retry', async () => {
    const ok: SyncHealth = { repos: [], stale: false, store: 'ok', leaseExpiresAt: null }
    const syncHealth = vi.fn<SettingsApi['syncHealth']>().mockRejectedValueOnce(new Error('sync offline')).mockResolvedValue(ok)
    mount({ syncHealth })
    const panel = await card('Repos')
    expect((await within(panel).findByRole('alert', { name: 'Sync health problem' })).textContent).toContain('sync offline')
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading sync health' }))
    await waitFor(() => expect(within(panel).queryByRole('alert', { name: 'Sync health problem' })).toBeNull())
  })

  it('keeps the last good sync health under a stale warning when a later poll fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const good: SyncHealth = { repos: [{ repo: 'acme/widgets', tracker: 'github acme/widgets', issuesAt: null, prsAt: null, error: null, failingSince: null, rateLimitedResetAt: null }], stale: false, store: 'ok', leaseExpiresAt: null }
      const syncHealth = vi.fn<SettingsApi['syncHealth']>().mockResolvedValueOnce(good).mockRejectedValue(new Error('sync offline'))
      mount({ syncHealth })
      const panel = await card('Repos')
      await within(panel).findByTestId('repo-health-acme/widgets')
      await act(async () => { vi.advanceTimersByTime(SYNC_POLL_MS) })
      expect((await within(panel).findByRole('status', { name: 'Sync health is stale' })).textContent).toMatch(/could not be read.*sync offline/)
      expect(within(panel).getByTestId('repo-health-acme/widgets')).toBeTruthy()
      expect(within(panel).getByRole('button', { name: 'Retry reading sync health' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a Retry button beside a failed registry read in the Autostart repos card', async () => {
    let fail = true
    const repos = vi.fn(async () => {
      if (fail) throw new Error('registry offline')
      return [{ repo: 'acme/widgets', enabled: true }]
    })
    mount({ repos })
    const panel = await card('Autostart repos')
    await waitFor(() => expect(within(panel).getByRole('alert').textContent).toContain('registry offline'))
    fail = false
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry reading repos' }))
    await waitFor(() => expect(within(panel).queryByRole('alert')).toBeNull())
  })
})

describe('SettingsV2 zero states and the Palette scope (#5463)', () => {
  it('tells an empty Policy ceiling card what to do next', async () => {
    mount({ policyCeiling: vi.fn(async () => ({ ceiling: {}, repos: [] })) })
    const panel = await card('Policy ceiling')
    expect(await within(panel).findByText(/No repo is registered, so the ceiling caps nothing/)).toBeTruthy()
    expect(within(panel).getByRole('link', { name: 'Add a repo in the Repos card' }).getAttribute('href')).toBe('#repos')
  })

  it('says NO REPOS instead of 0 / 0 ON in an empty Repos card, and names the next action', async () => {
    mount({ repos: vi.fn(async () => []) })
    const panel = await card('Repos')
    expect(await within(panel).findByText('NO REPOS')).toBeTruthy()
    expect(within(panel).queryByText(/0 \/ 0 ON/)).toBeNull()
    expect(within(panel).getByText('No repo is registered yet. Press Add a repo to track one.')).toBeTruthy()
    expect(within(panel).getByRole('button', { name: 'Add a repo' })).toBeTruthy()
  })

  it('names the next action in an empty Autostart repos card: pick a repo, or add one to the registry first', async () => {
    mount({ autostartRepos: vi.fn(async () => ({ set: true, repos: [] })) })
    const panel = await card('Autostart repos')
    expect(await within(panel).findByText('No repo is on the autostart list yet.')).toBeTruthy()
    expect(within(panel).getByText('Pick a repo below and press Add.')).toBeTruthy()
    cleanup()
    mount({ autostartRepos: vi.fn(async () => ({ set: true, repos: [] })), repos: vi.fn(async () => []) })
    const bare = await card('Autostart repos')
    expect(await within(bare).findByText('No repo is on the autostart list yet.')).toBeTruthy()
    expect(within(bare).getByRole('link', { name: 'Add a repo in the Repos card' }).getAttribute('href')).toBe('#repos')
  })

  it('re-reads the Debug log event count while the page stays open', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const held = pickerLog().length
      mountOpen()
      const panel = await card('Debug log')
      expect(within(panel).getByText(new RegExp(`Holds ${held} events`))).toBeTruthy()
      logEvent('probe')
      await act(async () => { vi.advanceTimersByTime(1_000) })
      expect(within(panel).getByText(new RegExp(`Holds ${held + 1} events`))).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('labels the Palette as the classic pages only and points the v2 theme to MORE', async () => {
    mount()
    const account = await card('Account and display')
    const note = within(account).getByTestId('palette-note')
    expect(note.textContent).toMatch(/classic pages/)
    expect(note.textContent).toMatch(/MORE/)
    expect(note.textContent).not.toMatch(/switch in the header/)
  })
})

// docketship#5471: the Policy ceiling table crushed repo names between 901 and 1100 px, and card rows clipped wrapped text inside a fixed height.
describe('SettingsV2 layout at 1024 and 390 px', () => {
  const realMatchMedia = window.matchMedia
  // A `max-width: N` query matches a window `px` wide when N >= px.
  const widthQueryMatches = (px: number): void => {
    window.matchMedia = ((query: string) => ({ matches: Number(query.match(/max-width: (\d+)px/)?.[1] ?? 0) >= px && /max-width/.test(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia
  }
  afterEach(() => { window.matchMedia = realMatchMedia })

  it('draws the ceiling as one expandable row per repo at 1024 px, where the 250 px columns left the repo name about 80 px', async () => {
    widthQueryMatches(1024)
    mount()
    const panel = await card('Policy ceiling')
    await within(panel).findByText('CAPPED: RISK')
    expect(within(panel).queryByText('CEILING')).toBeNull()
    for (const row of within(panel).getAllByTestId('v2-ceiling-repo')) expect(within(row).getAllByRole('button')[0]!.getAttribute('aria-expanded')).not.toBeNull()
  })

  it('keeps the ceiling table above 1100 px, with a row that grows instead of clipping a wrapped repo name', async () => {
    widthQueryMatches(1280)
    mount()
    const panel = await card('Policy ceiling')
    await within(panel).findByText('CAPPED: RISK')
    expect(within(panel).getByText('CEILING')).toBeTruthy()
    for (const row of within(panel).getAllByTestId('v2-ceiling-repo')) {
      expect(row.style.minHeight).toBe('38px')
      expect(row.style.height).toBe('')
    }
  })

  it('gives the budget, repos and autostart-repo rows a minimum height, so wrapped text grows the row', async () => {
    mount()
    await card('Story budget')
    await card('Repos')
    await card('Autostart repos')
    await waitFor(() => expect(document.querySelectorAll('.v2-set-bud').length).toBeGreaterThan(0))
    const rows = [...document.querySelectorAll<HTMLElement>('.v2-set-bud, .v2-set-repos > div, .v2-set-ar')]
    expect(rows.length).toBeGreaterThan(2)
    for (const row of rows) {
      expect(row.style.minHeight, row.className || row.textContent || '').toMatch(/^\d+px$/)
      expect(row.style.height).toBe('')
    }
  })
})

describe('SettingsV2 first paint and preference toggles (docketship#5472)', () => {
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined)

  it('keeps the Auto-match and GitHub-writes switches out of reach, as skeleton blocks, until loadPrefs answers, then enables them with the saved values', async () => {
    // Several cards read the prefs (the palette, Auto-match, the GitHub-writes switch); each call gets its own promise.
    const answers: Array<(prefs: Record<string, string>) => void> = []
    const loadPrefs = vi.fn(() => new Promise<Record<string, string>>((resolve) => { answers.push(resolve) }))
    mountOpen({ loadPrefs })
    const account = await card('Account and display')
    const gh =await card('Automated GitHub writes')
    for (const [panel, name] of [[account, /Auto-match/], [gh, /Deny gh writes/]] as const) {
      expect(within(panel).queryByRole('switch', { name })).toBeNull()
      expect(within(panel).getByTestId('v2-skeleton')).toBeTruthy()
    }
    for (const answer of answers) answer({ [AUTO_MATCH_T3_THEME_KEY]: 'true', [GH_APP_WRITE_KEY]: 'off' })
    const autoMatch = await within(account).findByRole('switch', { name: /Auto-match/ })
    expect(autoMatch.getAttribute('aria-checked')).toBe('true')
    expect(autoMatch.hasAttribute('disabled')).toBe(false)
    const writes = await within(gh).findByRole('switch', { name: /Deny gh writes/ })
    expect(writes.getAttribute('aria-checked')).toBe('false')
  })

  it('leaves both switches disabled, not defaulted, when loadPrefs fails', async () => {
    mountOpen({ loadPrefs: vi.fn(async () => { throw new Error('prefs down') }) })
    const account = await card('Account and display')
    await waitFor(() => expect(within(account).getByRole('switch', { name: /Auto-match/ }).hasAttribute('disabled')).toBe(true))
    expect(within(await card('Automated GitHub writes')).getByRole('switch', { name: /Deny gh writes/ }).hasAttribute('disabled')).toBe(true)
  })

  it('draws skeleton rows, not a line of text, in the Repos card while the GitHub repo list is read', async () => {
    mount({ offeredRepos: vi.fn(() => new Promise<never>(() => undefined)) as SettingsApi['offeredRepos'] })
    const panel = await card('Repos')
    fireEvent.click(await within(panel).findByRole('button', { name: 'Add a repo' }))
    await waitFor(() => expect(within(panel).getByTestId('v2-skeleton')).toBeTruthy())
    expect(within(panel).queryByText(/Reading the GitHub repos/)).toBeNull()
  })

  it('paints skeleton blocks in every General card whose read is pending, and marks the card busy', async () => {
    mount({ viewer: vi.fn(never) as SettingsApi['viewer'], tailnetAccess: vi.fn(never) as SettingsApi['tailnetAccess'], passkeys: vi.fn(never) as NonNullable<SettingsApi['passkeys']>, sessions: vi.fn(never) as NonNullable<SettingsApi['sessions']> })
    for (const name of ['Account and display', 'Passkeys', 'Signed-in browsers']) {
      const panel = await card(name)
      expect(within(panel).getAllByTestId('v2-skeleton').length, name).toBeGreaterThan(0)
    }
    expect(screen.queryByText(/Loading/)).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })
})

// docketship#5473 (interface rule 7): the default render shows the fields most owners change; one press on "Advanced" shows the rest, and the page remembers the press per viewer.
describe('SettingsV2 Basic and Advanced (#5473)', () => {
  it('shows Running threads and Autostarts per hour by default and keeps the expert limit fields behind Advanced', async () => {
    mount()
    const limits = await card('Thread limits')
    await within(limits).findByLabelText('This machine running threads')
    expect(within(limits).getByLabelText('This machine autostarts per hour')).toBeTruthy()
    expect(within(limits).queryByLabelText('This machine load limit')).toBeNull()
    expect(within(limits).queryByLabelText('Park after (minutes)')).toBeNull()
    const advanced = within(limits).getByRole('button', { name: 'Advanced thread limits' })
    expect(advanced.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(advanced)
    expect(within(limits).getByLabelText('This machine load limit')).toBeTruthy()
    expect(within(limits).getByLabelText('Park after (minutes)')).toBeTruthy()
    expect(advanced.getAttribute('aria-expanded')).toBe('true')
  })

  it('summarises the model table by default and shows the 24 dropdowns only behind Advanced', async () => {
    mount()
    const models = await card('Autostart models')
    await within(models).findByLabelText('Claude 7-day threshold (%)')
    expect(within(models).getByTestId('v2-models-summary').textContent).toContain('Menial')
    expect(within(models).queryByLabelText('Menial claude model')).toBeNull()
    fireEvent.click(within(models).getByRole('button', { name: 'Advanced model table' }))
    expect(within(models).getByLabelText('Menial claude model')).toBeTruthy()
    expect(within(models).getAllByRole('combobox')).toHaveLength(24)
  })

  it('keeps the Debug log and Automated GitHub writes cards behind a General Advanced expander', async () => {
    mount()
    await card('Account and display')
    expect(screen.queryByRole('region', { name: 'Debug log' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Automated GitHub writes' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Advanced general settings' }))
    expect(await card('Debug log')).toBeTruthy()
    expect(await card('Automated GitHub writes')).toBeTruthy()
  })

  it('remembers an open Advanced expander per viewer across a reload', async () => {
    const storage = memoryStorage()
    mount({}, { storage })
    const limits = await card('Thread limits')
    await within(limits).findByLabelText('This machine running threads')
    fireEvent.click(within(limits).getByRole('button', { name: 'Advanced thread limits' }))
    cleanup()
    render(<SettingsV2 api={fakeSettingsApi()} askWhy={vi.fn(async () => ({ threadId: 't' }))} storage={storage} />)
    const again = await card('Thread limits')
    await within(again).findByLabelText('This machine running threads')
    expect(within(again).getByLabelText('This machine load limit')).toBeTruthy()
    expect(within(again).getByRole('button', { name: 'Advanced thread limits' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('opens Advanced by itself when a Save refuses a field that sits behind it', async () => {
    const { api } = mount()
    const limits = await card('Thread limits')
    await within(limits).findByLabelText('This machine running threads')
    fireEvent.click(within(limits).getByRole('button', { name: 'Advanced thread limits' }))
    fireEvent.change(within(limits).getByLabelText('Park after (minutes)'), { target: { value: '-3' } })
    fireEvent.click(within(limits).getByRole('button', { name: 'Advanced thread limits' }))
    await press(limits, 'Save thread limits')
    await waitFor(() => expect(within(limits).getByLabelText('Park after (minutes)')).toBeTruthy())
    expect(api.saveLimits).not.toHaveBeenCalled()
  })

  it('marks the section the viewer scrolled to in the sidebar', async () => {
    const watchers: Array<{ run: IntersectionObserverCallback; targets: Element[] }> = []
    class FakeObserver {
      private readonly mine: { run: IntersectionObserverCallback; targets: Element[] }
      constructor(run: IntersectionObserverCallback) { this.mine = { run, targets: [] }; watchers.push(this.mine) }
      observe(el: Element): void { this.mine.targets.push(el) }
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('IntersectionObserver', FakeObserver)
    try {
      mount()
      await card('Account and display')
      const side = screen.getAllByRole('navigation', { name: 'Settings sections' })[1]!
      expect(within(side).getByRole('button', { name: 'GENERAL' }).getAttribute('aria-current')).toBe('true')
      const autostart = document.getElementById('autostart')!
      await waitFor(() => expect(watchers.some((w) => w.targets.includes(autostart))).toBe(true))
      const watcher = watchers.find((w) => w.targets.includes(autostart))!
      act(() => watcher.run([{ target: document.getElementById('general')!, isIntersecting: false } as unknown as IntersectionObserverEntry, { target: autostart, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
      expect(within(side).getByRole('button', { name: 'AUTOSTART' }).getAttribute('aria-current')).toBe('true')
      expect(within(side).getByRole('button', { name: 'GENERAL' }).getAttribute('aria-current')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows Policy ceiling beside Passkeys in the sidebar when the ceiling caps a repo', async () => {
    mount()
    await waitFor(() => expect(screen.getByRole('status', { name: '' }).textContent).toContain('policy ceiling caps 1 repo'))
    const side = screen.getAllByRole('navigation', { name: 'Settings sections' })[1]!
    expect(within(side).getByText('Policy ceiling')).toBeTruthy()
  })

  it('names the primary save buttons by verb and object', async () => {
    mount()
    const limits = await card('Thread limits')
    expect(within(limits).getByRole('button', { name: 'Save thread limits' })).toBeTruthy()
    expect(within(await card('Story budget')).getByRole('button', { name: 'Save story budget' })).toBeTruthy()
    expect(within(await card('Autostart models')).getByRole('button', { name: 'Save models' })).toBeTruthy()
  })
})

describe('SettingsV2 labels and descriptions (docketship#5474)', () => {
  /** The text of the element an `aria-describedby` points at. */
  const described = (control: HTMLElement): string => {
    const id = control.getAttribute('aria-describedby')
    expect(id).not.toBeNull()
    return document.getElementById(id!)?.textContent ?? ''
  }

  /** The title element of a row, which must be a `<label>` whose control is `control`: a press on it focuses a field and presses a switch. jsdom does not move focus on a label press, so the test reads the label's `control` instead of `document.activeElement`. */
  const labelFor = (scope: HTMLElement, text: string, control: HTMLElement): HTMLLabelElement => {
    const label = within(scope).getByText(text, { selector: 'label' }) as HTMLLabelElement
    expect(label.control).toBe(control)
    return label
  }

  it('names the Palette select from its title and describes it by the row note', async () => {
    mount()
    const account = await card('Account and display')
    const palette = within(account).getByLabelText('Palette')
    labelFor(account, 'Palette', palette)
    expect(described(palette)).toContain('The colors of the classic pages')
  })

  it('flips the Auto-match and Deny gh writes switches from their titles and describes them by the row notes', async () => {
    const { api } = mountOpen()
    const account = await card('Account and display')
    const autoMatch = await within(account).findByRole('switch', { name: /Auto-match T3 theme/ })
    expect(described(autoMatch)).toContain('When on, the bridge asks T3')
    fireEvent.click(labelFor(account, 'Auto-match T3 theme', autoMatch))
    await waitFor(() => expect(api.savePref).toHaveBeenCalledWith('picker.autoMatchT3Theme', 'true'))
    await waitFor(() => expect(autoMatch.getAttribute('aria-checked')).toBe('true'))
    const gh = await card('Automated GitHub writes')
    const deny = await within(gh).findByRole('switch')
    expect(described(deny)).toContain('When on, a thread’s gh comment'.replace('’', "'"))
    await waitFor(() => expect(deny.getAttribute('aria-checked')).toBe('true'))
    fireEvent.click(labelFor(gh, "Deny gh writes on the owner's login", deny))
    await waitFor(() => expect(api.savePref).toHaveBeenCalledWith('hooks:gh-app-write', 'off'))
    await waitFor(() => expect(deny.getAttribute('aria-checked')).toBe('false'))
  })

  it('names the first field of a Thread limits line from its title', async () => {
    mountOpen()
    const panel = await card('Thread limits')
    const machine = await within(panel).findByRole('spinbutton', { name: 'This machine running threads' })
    labelFor(panel, 'Running threads at once', machine)
    // A line whose first cell is a dash labels its second cell.
    const park = within(panel).getByRole('spinbutton', { name: 'Park after (minutes)' })
    labelFor(panel, 'Park after (minutes)', park)
  })

  it('names the Claude 7-day threshold field from its title', async () => {
    mountOpen()
    const panel = await card('Autostart models')
    const threshold = await within(panel).findByLabelText('Claude 7-day threshold (%)')
    labelFor(panel, 'Claude 7-day threshold (%)', threshold)
  })

  it('flips a repo switch from the repo name', async () => {
    const { api } = mount()
    const panel = await card('Repos')
    await within(panel).findByRole('switch', { name: 'acme/widgets' })
    const repoSwitch = await within(panel).findByRole('switch', { name: 'acme/widgets' })
    fireEvent.click(labelFor(panel, 'acme/widgets', repoSwitch))
    await waitFor(() => expect(api.setRepoEnabled).toHaveBeenCalledWith('acme/widgets', false))
  })

  it('names the Templates project select and editor from their visible titles', async () => {
    mount()
    const panel = await card('Templates')
    const editor = await within(panel).findByLabelText('Answer issue template')
    labelFor(panel, 'Answer issue', editor)
    labelFor(panel, 'Project', within(panel).getByLabelText('Project'))
  })
})

describe('SettingsV2 model cell hints and disabled selects (docketship#5474)', () => {
  /** A model view whose first cell names a provider T3 does not list, so `cellProblem` words a hint at first paint. */
  const withBadCell = async (): Promise<Partial<SettingsApi>> => {
    const view = await fakeSettingsApi().modelSelect()
    const bad = { instanceId: 'gone', model: 'sonnet' }
    return { modelSelect: vi.fn(async () => ({ ...view, table: { ...view.table, menial: { ...view.table.menial, claude: bad } } })) }
  }

  it('announces a hint derived from loaded data as a status, never an alert', async () => {
    mountOpen(await withBadCell())
    const panel = await card('Autostart models')
    const hint = await within(panel).findByRole('status', { name: 'Menial claude problem' })
    expect(hint.textContent).toContain('T3 has no ready provider "gone"')
    expect(within(panel).queryByRole('alert', { name: 'Menial claude problem' })).toBeNull()
  })

  it('keeps role alert for a failure the owner caused by saving', async () => {
    mountOpen(await withBadCell())
    const panel = await card('Autostart models')
    await within(panel).findByRole('status', { name: 'Menial claude problem' })
    fireEvent.change(within(panel).getByLabelText('Claude 7-day threshold (%)'), { target: { value: '' } })
    await press(panel, 'Save models')
    expect((await within(panel).findByRole('alert', { name: 'Claude 7-day threshold (%) problem' })).textContent).toBe('Enter a number from 0 to 100.')
    expect(within(panel).queryByRole('alert', { name: 'Menial claude problem' })).toBeNull()
  })

  it('renders a disabled select for a model with no levels, and the stylesheet no longer draws it at full strength', async () => {
    mountOpen()
    const panel = await card('Autostart models')
    const level = await within(panel).findByRole('combobox', { name: 'Menial openrouter level' })
    expect((level as HTMLSelectElement).disabled).toBe(true)
    const css = readFileSync('src/page/v2/settings-v2.css', 'utf8')
    const rule = /\.v2-set-sel select:disabled\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(rule).not.toBe('')
    expect(rule).not.toMatch(/opacity:\s*1\b/)
    expect(rule).toMatch(/opacity:\s*0\.55/)
    expect(rule).toMatch(/cursor:\s*not-allowed/)
  })
})

describe('Story budget labels (docketship#5474)', () => {
  it('names each budget field by its visible label', async () => {
    mountOpen()
    const panel = await card('Story budget')
    const launches = (await within(panel).findByLabelText('Launches per story')) as HTMLInputElement
    expect(launches.labels?.length).toBe(1)
    expect(launches.labels?.[0]?.tagName).toBe('LABEL')
    expect(launches.labels?.[0]?.textContent).toBe('Launches per story')
  })
})
