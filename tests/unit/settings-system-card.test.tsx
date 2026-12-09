// @vitest-environment jsdom
// docketship#5126: the Settings page's System card shows the state store, the relay and the machines from `GET /api/system/health`.
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageHealth } from '../../src/core/page-rows-types.js'
import { emptyHealth } from '../../src/page/page-state.js'
import { SystemCard } from '../../src/page/settings-system-card.js'

const NOW = '2026-12-03T10:05:00.000Z'
// The components project runs with `isolate: false`, so a `vi.mock` of `browser.js` does not reach a module another file already imported. Faking `Date` reaches `browserNow` in every worker.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse(NOW)) })
afterEach(() => { cleanup(); vi.useRealTimers() })

const store = (over: Partial<NonNullable<PageHealth['store']>> = {}): NonNullable<PageHealth['store']> => ({
  backend: 'sqlite', status: 'up', latencyMs: 4, lastOkAt: '2026-12-03T10:04:30.000Z', lastWriteAt: '2026-12-03T10:02:00.000Z', freeBytes: 48_000_000_000, path: '/srv/docketship/hub/state.sqlite', reason: null, ...over,
})
const relay = (over: Partial<NonNullable<PageHealth['relay']>> = {}): NonNullable<PageHealth['relay']> => ({
  configured: true, status: 'up', connected: true, connectedAt: '2026-12-03T09:00:00.000Z', lastDeliveryAt: '2026-12-03T10:00:00.000Z', deliveries: 12, repos: ['acme/widgets', 'acme/gears'], sessionPath: null, reason: null, ...over,
})
const healthy = (over: Partial<PageHealth> = {}): PageHealth => ({
  ...emptyHealth(), asOf: '2026-12-03T10:04:00.000Z', store: store(), relay: relay(), environmentLabels: { m2: 'Mini', m3: 'Studio' }, ...over,
})

const mount = (health: PageHealth | null, error: string | null = null) => {
  const discuss = vi.fn()
  const view = render(<SystemCard health={health} error={error} discuss={discuss} />)
  return { discuss, ...view, region: screen.getByRole('region', { name: 'System' }) }
}
const row = (region: HTMLElement, name: string): HTMLElement => within(region).getByRole('listitem', { name })

describe('the System card (#5126)', () => {
  it('shows three rows, each up: the store as sqlite with its facts, the relay as connected, the machines', async () => {
    const { region } = mount(healthy())
    const items = within(region).getAllByRole('listitem').map((li) => li.getAttribute('aria-label'))
    expect(items).toEqual(['State store', 'Relay', 'Machines'])
    const s = row(region, 'State store')
    expect(s.textContent).toContain('sqlite')
    expect(s.textContent).toContain('state.sqlite')
    expect(s.textContent).toContain('up')
    expect(s.textContent).toContain('4 ms')
    expect(s.textContent).toContain('written 3m ago')
    expect(s.textContent).toContain('48 GB free')
    expect(s.textContent).not.toContain('/srv')
    const r = row(region, 'Relay')
    expect(r.textContent).toContain('connected')
    expect(r.textContent).toContain('acme/widgets, acme/gears')
    expect(r.textContent).toContain('last delivery 5m ago')
    const m = row(region, 'Machines')
    expect(m.textContent).toContain('Mini')
    expect(m.textContent).toContain('Studio')
    expect(m.getAttribute('data-status')).toBe('up')
    expect(s.getAttribute('data-status')).toBe('up')
  })

  it('shows when the health was checked, so a stale value is visible', async () => {
    const { region } = mount(healthy())
    expect(region.textContent).toContain('checked 1m ago')
  })

  it('shows the store down and the relay closed, each with the text the hub reports', async () => {
    const { region } = mount(healthy({
      store: store({ status: 'down', latencyMs: null, lastWriteAt: null, freeBytes: null, reason: 'SQLITE_CORRUPT: database disk image is malformed' }),
      relay: relay({ status: 'down', connected: false, connectedAt: null, reason: 'the relay answered 401: session expired' }),
    }))
    const s = row(region, 'State store')
    expect(s.getAttribute('data-status')).toBe('down')
    expect(s.textContent).toContain('SQLITE_CORRUPT: database disk image is malformed')
    const r = row(region, 'Relay')
    expect(r.getAttribute('data-status')).toBe('down')
    expect(r.textContent).toContain('closed')
    expect(r.textContent).toContain('the relay answered 401: session expired')
    expect(row(region, 'Machines').getAttribute('data-status')).toBe('up')
  })

  it('shows a degraded store with the reason it reports', async () => {
    const { region } = mount(healthy({ store: store({ status: 'degraded', reason: 'free disk 300 MB is under 512 MB' }) }))
    const s = row(region, 'State store')
    expect(s.getAttribute('data-status')).toBe('degraded')
    expect(s.textContent).toContain('free disk 300 MB is under 512 MB')
  })

  it('shows off and the polling notice for a hub with no relay', async () => {
    const { region } = mount(healthy({ relay: relay({ configured: false, status: 'off', connected: false, connectedAt: null, lastDeliveryAt: null, repos: [] }) }))
    const r = row(region, 'Relay')
    expect(r.textContent).toContain('off')
    expect(r.textContent).toContain('GitHub updates every 15 minutes')
    expect(r.getAttribute('data-status')).toBe('off')
  })

  it('lists each unreachable machine with its reason, apart from the machines that report', async () => {
    const { region } = mount(healthy({ unreachable: [{ id: 'm3', label: 'Studio', reason: 'connect ECONNREFUSED' }] }))
    const m = row(region, 'Machines')
    expect(m.getAttribute('data-status')).toBe('down')
    expect(m.textContent).toContain('Mini')
    expect(m.textContent).toContain('Studio')
    expect(m.textContent).toContain('connect ECONNREFUSED')
  })

  it('says so when a hub reports no store probe or no relay watch', async () => {
    const { region } = mount(healthy({ store: null, relay: null }))
    expect(row(region, 'State store').textContent).toContain('not reported')
    expect(row(region, 'Relay').textContent).toContain('not reported')
  })

  it('has no button except the Discuss bubble the v2 panels share', async () => {
    const { region } = mount(healthy())
    expect(within(region).queryAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.getAttribute('title'))).toEqual(['Discuss the system panel in a new thread'])
  })

  it('shows the failure text when the health read failed', async () => {
    const { region } = mount(null, 'GET /api/system/health failed: 503')
    expect(within(region).getByRole('alert').textContent).toBe('GET /api/system/health failed: 503')
    expect(within(region).queryAllByRole('listitem')).toEqual([])
  })
})
