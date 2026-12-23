// @vitest-environment jsdom
// The /v2 frame's MORE menu foot (build) and repo filter notice (hidden needs).
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DASH, EMERGENCY_KINDS, EmergencyBand, navHref, Panel, PanelErrorBoundary, useRead, V2Frame, type EmergencyItem, type EmergencyKind } from '../../src/page/v2/frame.js'
import { BUSY_TIMEOUT_MS, useBusy } from '../../src/page/v2/busy.js'
import { useUndoable } from '../../src/page/use-undoable.js'
import { Toggle } from '../../src/page/v2/settings-v2-parts.js'
import { readFileSync } from 'node:fs'
import { READ_TIMEOUT_MS } from '../../src/page/v2/read-cache.js'
import { holdRepoSwitches } from '../../src/page/repo-switches.js'
import { settingsApi } from '../../src/page/settings-api.js'
import './../helpers/test-owner.js'

const frame = (extra: { loadBuild?: () => Promise<string | null>; hiddenNeeds?: number | { total: number; byRepo: Readonly<Record<string, number>> }; knownRepos?: string[]; repoScope?: string; emergencies?: readonly EmergencyItem[] }, active: Parameters<typeof V2Frame>[0]['active'] = 'rows') =>
  render(<V2Frame active={active} choice="system" onPick={() => undefined} knownRepos={['o/a']} moreMenu={<span>menu</span>} {...extra}>body</V2Frame>)
afterEach(cleanup)

describe('V2Frame', () => {
  it('shows Build with seven characters at the foot of MORE when the frame reads a build', async () => {
    frame({ loadBuild: async () => '0123456789abcdef' })
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    expect((await screen.findByTestId('v2-build')).textContent).toBe('Build 0123456')
  })

  it('shows no build line when the read answers null', async () => {
    frame({ loadBuild: async () => null })
    await Promise.resolve()
    fireEvent.click(screen.getByRole('button', { name: 'MORE' }))
    expect(screen.queryByTestId('v2-build')).toBeNull()
  })

  it('shows "N hidden need you" under the repo trigger when the page passes a count', () => {
    frame({ hiddenNeeds: 3 })
    expect(within(screen.getAllByRole('banner')[0] as HTMLElement).getByTestId('v2-hidden-needs').textContent).toBe('3 hidden need you')
  })

  it('names the hidden repos and their counts in the notice tooltip', () => {
    frame({ hiddenNeeds: { total: 3, byRepo: { 'acme/app': 2, 'acme/lib': 1 } }, knownRepos: ['acme/app', 'acme/lib'] })
    const banner = within(screen.getAllByRole('banner')[0] as HTMLElement)
    expect(banner.getByTestId('v2-hidden-needs').getAttribute('title')).toBe('Waiting on the owner in repos that are off: acme/app 2, acme/lib 1')
  })

  it('shows a loading label, not "0 OF 0 REPOS", until the repo list has loaded', () => {
    frame({ knownRepos: [] })
    expect(within(screen.getAllByRole('banner')[0] as HTMLElement).getByRole('button', { name: /^Repos:/ }).textContent).toBe('REPOS… ▾')
  })

  it('says no repos are known, with a Settings link, when the repo list is empty', () => {
    frame({ knownRepos: [] })
    const banner = within(screen.getAllByRole('banner')[0] as HTMLElement)
    fireEvent.click(banner.getByRole('button', { name: /^Repos:/ }))
    const group = banner.getByRole('group', { name: 'Repos docketship works in' })
    expect(within(group).getByText('No repos read yet')).toBeTruthy()
    expect(within(group).getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe(navHref('settings'))
  })

  it('shows no notice for a zero count', () => {
    frame({ hiddenNeeds: 0 })
    expect(screen.queryByTestId('v2-hidden-needs')).toBeNull()
  })

  it('marks Lessons as the current page in the phone menu on the Lessons page, and lists no "Current home" row', () => {
    frame({}, 'lessons')
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    const panel = screen.getByRole('navigation', { name: 'Pages menu', hidden: true })
    expect(within(panel).getByRole('link', { name: 'Lessons', hidden: true }).getAttribute('aria-current')).toBe('page')
    expect(within(panel).queryByRole('link', { name: 'Current home', hidden: true })).toBeNull()
  })
})

describe('Panel Discuss brief (#5455)', () => {
  it('leaves every [data-sensitive] element out of the brief and keeps the rest of the panel text', async () => {
    const onDiscuss = vi.fn()
    render(
      <Panel id="p" label="Secrets" title="Secrets" style="" onDiscuss={onDiscuss}>
        {(bubble) => <div>{bubble}<span>Visible value 42</span><code data-sensitive>DOCKETSHIP_API_TOKEN=dsk_topsecret</code><span data-sensitive><b>nested dsk_nested</b></span><span>Tail text</span></div>}
      </Panel>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Discuss the secrets panel/i }))
    await vi.waitFor(() => expect(onDiscuss).toHaveBeenCalledTimes(1))
    const brief = onDiscuss.mock.calls[0]![0] as string
    expect(brief).toContain('Visible value 42')
    expect(brief).toContain('Tail text')
    expect(brief).not.toContain('dsk_topsecret')
    expect(brief).not.toContain('dsk_nested')
    // The page keeps showing the token: only the brief drops it.
    expect(screen.getByText('DOCKETSHIP_API_TOKEN=dsk_topsecret')).toBeTruthy()
  })
})


const hang = <T,>(): Promise<T> => new Promise<T>(() => undefined)

describe('useRead timeout and abort (#5462)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('aborts a load that hangs and moves to { status: "error", error } after the timeout', async () => {
    let signal: AbortSignal | undefined
    const load = vi.fn((s: AbortSignal) => { signal = s; return hang<string>() })
    const { result } = renderHook(() => useRead(load, 0))
    expect(result.current.status).toBe('loading')
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1) })
    expect(result.current.status).toBe('loading')
    expect(signal?.aborted).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(signal?.aborted).toBe(true)
    expect(result.current.status).toBe('error')
    expect(result.current.failed).toBe(true)
    expect(result.current.data).toBeNull()
    expect(String((result.current.error as Error).message)).toMatch(/timed out/)
  })

  it('keeps the error message of a load that rejects', async () => {
    const load = (): Promise<string> => Promise.reject(new Error('hub says 503'))
    const { result } = renderHook(() => useRead(load, 0))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.status).toBe('error')
    expect((result.current.error as Error).message).toBe('hub says 503')
  })

  it('aborts the read a reload supersedes, and the unmount aborts the one in flight', async () => {
    const signals: AbortSignal[] = []
    const load = vi.fn((s: AbortSignal) => { signals.push(s); return hang<string>() })
    const { result, unmount } = renderHook(() => useRead(load, 0))
    expect(signals).toHaveLength(1)
    act(() => { void result.current.reload() })
    expect(signals[0]?.aborted).toBe(true)
    expect(signals).toHaveLength(2)
    expect(signals[1]?.aborted).toBe(false)
    unmount()
    expect(signals[1]?.aborted).toBe(true)
  })

  it('reaches status "ok" when the load answers', async () => {
    const load = async (): Promise<string> => 'v1'
    const { result } = renderHook(() => useRead(load, 0))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current).toMatchObject({ status: 'ok', data: 'v1', failed: false })
  })
})

describe('Panel inline error and Retry (#5462)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function Harness({ load, pollMs = 0 }: { load: (s: AbortSignal) => Promise<string>; pollMs?: number }) {
    const read = useRead(load, pollMs)
    return (
      <Panel id="q" label="Queue" title="Queue" style="" stale={read} onDiscuss={() => undefined}>
        {(bubble) => <div>{bubble}<span data-testid="value">{read.data ?? DASH}</span></div>}
      </Panel>
    )
  }

  it('shows the timeout in an alert with a Retry that reads again, when no data ever arrived', async () => {
    const load = vi.fn<(s: AbortSignal) => Promise<string>>()
    load.mockImplementationOnce(() => hang<string>())
    load.mockImplementationOnce(async () => 'fresh')
    render(<Harness load={load} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS) })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toMatch(/timed out/)
    expect(screen.getByTestId('value').textContent).toBe(DASH)
    await act(async () => { fireEvent.click(within(alert).getByRole('button', { name: 'Retry' })); await vi.advanceTimersByTimeAsync(0) })
    expect(load).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('value').textContent).toBe('fresh')
  })

  it('shows Retry beside the as-of line when a later read failed and the panel still holds data', async () => {
    const load = vi.fn<(s: AbortSignal) => Promise<string>>()
    load.mockImplementationOnce(async () => 'v1')
    load.mockImplementationOnce(() => hang<string>())
    load.mockImplementationOnce(async () => 'v3')
    render(<Harness load={load} pollMs={60_000} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000 + READ_TIMEOUT_MS) })
    expect(screen.getByTestId('value').textContent).toBe('v1')
    expect(screen.getByRole('status').textContent).toMatch(/^as of \d\d:\d\d · retrying/)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByTestId('value').textContent).toBe('v3')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})

describe('PanelErrorBoundary (#5462)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('isolates a throwing child to its own panel and offers Retry inside that panel only', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let broken = true
    const Bomb = () => { if (broken) throw new Error('render exploded'); return <span>recovered</span> }
    render(
      <>
        <Panel id="a" label="Alpha" title="Alpha" style="" onDiscuss={() => undefined}>{() => <span>alpha body</span>}</Panel>
        <Panel id="b" label="Beta" title="Beta" style="" onDiscuss={() => undefined}>{() => <Bomb />}</Panel>
      </>,
    )
    expect(screen.getByText('alpha body')).toBeTruthy()
    const beta = within(screen.getByTestId('v2-b'))
    expect(beta.getByRole('alert').textContent).toMatch(/render exploded/)
    expect(within(screen.getByTestId('v2-a')).queryByRole('alert')).toBeNull()
    broken = false
    fireEvent.click(beta.getByRole('button', { name: 'Retry' }))
    expect(beta.getByText('recovered')).toBeTruthy()
    expect(beta.queryByRole('alert')).toBeNull()
  })

  it('is exported for a page that wraps its own block', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const Bomb = (): never => { throw new Error('boom') }
    render(<PanelErrorBoundary title="Solo"><Bomb /></PanelErrorBoundary>)
    expect(screen.getByRole('alert').textContent).toMatch(/boom/)
  })
})

describe('useBusy timeout (#5462)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('fails a task that hangs, aborts it, and lets the button run again', async () => {
    let signal: AbortSignal | undefined
    let release: (() => void) | undefined
    const { result } = renderHook(() => useBusy())
    let outcome: Promise<boolean> | undefined
    act(() => { outcome = result.current.run((s) => { signal = s; return new Promise<void>((resolve) => { release = resolve }) }) })
    expect(result.current.phase).toBe('busy')
    await act(async () => { await vi.advanceTimersByTimeAsync(BUSY_TIMEOUT_MS) })
    expect(signal?.aborted).toBe(true)
    expect(result.current.phase).toBe('failed')
    expect(result.current.error).toMatch(/timed out/)
    await expect(outcome).resolves.toBe(false)
    // The hung task answers late: the failure stays on screen.
    await act(async () => { release?.(); await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.phase).toBe('failed')
    // The press works again.
    let ok = false
    await act(async () => { ok = await result.current.run(async () => 'fine') })
    expect(ok).toBe(true)
    expect(result.current.phase).toBe('done')
  })

  it('does not time out a task that answers in time', async () => {
    const { result } = renderHook(() => useBusy())
    await act(async () => { await result.current.run(async () => 'fine') })
    await act(async () => { await vi.advanceTimersByTimeAsync(BUSY_TIMEOUT_MS) })
    expect(result.current.phase).toBe('idle')
  })
})

const banner = (): ReturnType<typeof within> => within(screen.getAllByRole('banner')[0] as HTMLElement)
const MORE_PAGES: ReadonlyArray<readonly [string, string]> = [['Merge lane', '/merge-lane'], ['Stats', '/stats'], ['Scorecard', '/scorecard'], ['Lessons', '/lessons'], ['Nightly review', '/nightly'], ['Settings', '/settings']]

describe('V2Frame navigation (#5467)', () => {
  it('links the docketship logo to Home', () => {
    frame({}, 'rows')
    expect(banner().getByRole('link', { name: /docketship/ }).getAttribute('href')).toBe('/')
  })

  it('wraps the page body in one main landmark that is not the header', () => {
    frame({})
    const main = screen.getByRole('main')
    expect(main.textContent).toBe('body')
    expect(main.contains(screen.getAllByRole('banner')[0] as HTMLElement)).toBe(false)
  })

  it.each([['merge-lane', 'MORE · MERGE LANE'], ['stats', 'MORE · STATS'], ['scorecard', 'MORE · SCORECARD'], ['lessons', 'MORE · LESSONS'], ['settings', 'MORE · SETTINGS']] as const)('names %s beside MORE in the desktop header', (page, name) => {
    frame({}, page)
    expect(banner().getByRole('button', { name })).toBeTruthy()
  })

  it.each(MORE_PAGES)('lists %s in the phone menu, and marks the page on screen as current', (label, href) => {
    frame({}, href === '/stats' ? 'stats' : 'rows')
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    const panel = within(screen.getByRole('navigation', { name: 'Pages menu', hidden: true }))
    const link = panel.getByRole('link', { name: label, hidden: true })
    expect(link.getAttribute('href')).toBe(href)
    expect(link.getAttribute('aria-current')).toBe(href === '/stats' ? 'page' : null)
  })

  it('shows "N hidden need you" in the phone menu\'s Repos section when the count is above 0', () => {
    frame({ hiddenNeeds: { total: 3, byRepo: { 'o/a': 3 } } })
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    const panel = within(screen.getByRole('navigation', { name: 'Pages menu', hidden: true }))
    expect(panel.getByTestId('v2-hidden-needs-phone').textContent).toBe('3 hidden need you')
  })

  it('shows no hidden-needs line in the phone menu for a zero count', () => {
    frame({ hiddenNeeds: 0 })
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    expect(screen.queryByTestId('v2-hidden-needs-phone')).toBeNull()
  })
})

describe('RepoFilter dismiss (#5467)', () => {
  const open = (): void => {
    frame({ knownRepos: ['o/a', 'o/b'] })
    fireEvent.click(banner().getByRole('button', { name: /^Repos:/ }))
    expect(banner().getByRole('group', { name: 'Repos docketship works in' })).toBeTruthy()
  }

  it('closes on Escape', () => {
    open()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(banner().queryByRole('group', { name: 'Repos docketship works in' })).toBeNull()
  })

  it('closes on a click outside the filter', () => {
    open()
    fireEvent.mouseDown(document.body)
    expect(banner().queryByRole('group', { name: 'Repos docketship works in' })).toBeNull()
  })

  it('stays open on a click inside the checklist', () => {
    open()
    fireEvent.mouseDown(banner().getByRole('checkbox', { name: 'o/a' }))
    expect(banner().getByRole('group', { name: 'Repos docketship works in' })).toBeTruthy()
  })
})

describe('a page that ignores the repo filter (#5467)', () => {
  it('shows a scope note in the header and phone menu in place of the filter', () => {
    frame({ repoScope: 'Every repo. The repo filter does not narrow this page.' })
    expect(banner().queryByRole('button', { name: /^Repos:/ })).toBeNull()
    expect(banner().getByTestId('v2-repo-scope').getAttribute('title')).toBe('Every repo. The repo filter does not narrow this page.')
    expect(banner().getByTestId('v2-repo-scope').textContent).toBe('ALL REPOS')
    fireEvent.click(screen.getByRole('button', { name: 'Menu', hidden: true }))
    const panel = within(screen.getByRole('navigation', { name: 'Pages menu', hidden: true }))
    expect(panel.queryByRole('button', { name: /^Repos:/, hidden: true })).toBeNull()
    expect(panel.getByTestId('v2-repo-scope-phone').textContent).toContain('Every repo')
  })
})

describe('EmergencyBand (#5468)', () => {
  const item = (kind: EmergencyKind, text: string): EmergencyItem => ({ key: `${kind}:${text}`, kind, text })

  it('draws one full-width inverted band whose rows are alerts, one per emergency', () => {
    render(<EmergencyBand items={[item('build-error', 'tsc failed'), item('machine-down', 'GAMMA DOWN: agent not connected')]} />)
    const band = screen.getByTestId('v2-emergency')
    expect(band.getAttribute('style')).toContain('background: var(--v2-text)')
    expect(band.getAttribute('style')).toContain('color: var(--v2-ground)')
    const alerts = within(band).getAllByRole('alert')
    expect(alerts.map((a) => a.textContent)).toEqual(['tsc failed', 'GAMMA DOWN: agent not connected'])
    expect(alerts.map((a) => a.getAttribute('data-emergency'))).toEqual(['build-error', 'machine-down'])
  })

  it('draws nothing for an empty list, and drops an item whose kind is not a listed emergency', () => {
    const { container } = render(<EmergencyBand items={[{ key: 'x', kind: 'rate-limited' as unknown as EmergencyKind, text: 'slow' }]} />)
    expect(container.textContent).toBe('')
    expect(screen.queryByTestId('v2-emergency')).toBeNull()
  })

  it('lists exactly the reserved events', () => {
    expect([...EMERGENCY_KINDS]).toEqual(['refused', 'no-agent', 'machine-down', 'build-error', 'hub-unreachable'])
  })

  it('puts the band under the header and above the page body when a page hands V2Frame emergencies', () => {
    frame({ emergencies: [item('refused', 'The hub refused the token')] })
    const root = screen.getByTestId('v2-root')
    const kids = [...root.children].map((c) => c.getAttribute('data-testid') ?? c.getAttribute('role') ?? c.tagName)
    expect(kids.indexOf('v2-emergency')).toBe(kids.indexOf('banner') + 1)
    expect(kids.indexOf('MAIN')).toBe(kids.indexOf('v2-emergency') + 1)
  })

  it('shows an item\'s actions inside its row', () => {
    render(<EmergencyBand items={[{ ...item('build-error', 'tsc failed'), actions: <button type="button">Fix</button> }]} />)
    expect(within(screen.getByRole('alert')).getByRole('button', { name: 'Fix' })).toBeTruthy()
  })
})

describe('useUndoable live countdown (docketship#5466)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const held = (commit = vi.fn(), cancel = vi.fn()) => ({ id: 'story:o/r#12', label: 'Closing o/r#12', restored: 'Restored o/r#12', commit, cancel })
  const tick = (): void => { act(() => { vi.advanceTimersByTime(1000) }) }

  it('ticks seconds down 5, 4, 3, 2, 1 and commits at the end of the window', () => {
    const commit = vi.fn()
    const { result } = renderHook(() => useUndoable(5000))
    act(() => result.current.start(held(commit)))
    const seen = [result.current.seconds]
    for (let i = 0; i < 4; i++) { tick(); seen.push(result.current.seconds) }
    expect(seen).toEqual([5, 4, 3, 2, 1])
    expect(commit).not.toHaveBeenCalled()
    tick()
    expect(commit).toHaveBeenCalledTimes(1)
    expect(result.current.pending).toBeNull()
  })

  it('clears its interval on commit, on Undo and on unmount', () => {
    const a = renderHook(() => useUndoable(5000))
    act(() => a.result.current.start(held()))
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2)
    tick(); tick(); tick(); tick(); tick()
    expect(vi.getTimerCount()).toBe(0)

    const b = renderHook(() => useUndoable(5000))
    act(() => b.result.current.start(held()))
    act(() => b.result.current.undo())
    // Only the "cancelled" note's own timeout is left; no interval keeps ticking.
    expect(vi.getTimerCount()).toBe(1)
    act(() => { vi.advanceTimersByTime(4000) })
    expect(vi.getTimerCount()).toBe(0)

    const c = renderHook(() => useUndoable(5000))
    const commit = vi.fn()
    act(() => c.result.current.start(held(commit)))
    c.unmount()
    expect(commit).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('restarts the countdown at the full window when a second press replaces the first', () => {
    const first = vi.fn()
    const { result } = renderHook(() => useUndoable(5000))
    act(() => result.current.start(held(first)))
    tick(); tick()
    expect(result.current.seconds).toBe(3)
    act(() => result.current.start({ ...held(), id: 'story:o/r#13', label: 'Closing o/r#13' }))
    expect(first).toHaveBeenCalledTimes(1)
    expect(result.current.seconds).toBe(5)
    expect(result.current.pending?.label).toBe('Closing o/r#13')
  })

  it('names the restored row after an Undo, until the note expires', () => {
    const cancel = vi.fn()
    const { result } = renderHook(() => useUndoable(5000))
    act(() => result.current.start(held(vi.fn(), cancel)))
    act(() => result.current.undo())
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(result.current.cancelled).toBe(true)
    expect(result.current.cancelledNote).toBe('Restored o/r#12')
    act(() => { vi.advanceTimersByTime(4000) })
    expect(result.current.cancelled).toBe(false)
    expect(result.current.cancelledNote).toBeNull()
  })

  it('keeps a window shorter than a second at one second and commits on time', () => {
    const commit = vi.fn()
    const { result } = renderHook(() => useUndoable(50))
    act(() => result.current.start(held(commit)))
    expect(result.current.seconds).toBe(1)
    act(() => { vi.advanceTimersByTime(50) })
    expect(commit).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('44x44 px hit areas (docketship#5466, interface rule 1)', () => {
  // jsdom has no layout, so the geometry is read from the stylesheet: one rule gives every listed control an invisible ::after at least 44x44 px, centred on the control.
  const css = readFileSync('src/page/v2/home-v2.css', 'utf8')
  const ruleOf = (needle: string): string => css.split('}').find((r) => r.includes(needle)) ?? ''
  const hitClasses = ['.v2-hit', '.v2-send', '.v2-nd-flag', '.v2-nd-link', '.v2-nd-fold']

  it('stretches each hit-target class to a centred 44x44 px square with no layout size of its own', () => {
    const after = ruleOf('.v2-hit::after')
    for (const cls of hitClasses) expect(after).toContain(`.v2-root ${cls}::after`)
    expect(after).toMatch(/content: ''/)
    expect(after).toMatch(/position: absolute/)
    expect(after).toMatch(/top: 50%; left: 50%/)
    expect(after).toMatch(/width: max\(100%, 44px\)/)
    expect(after).toMatch(/height: max\(100%, 44px\)/)
    expect(after).toMatch(/translate\(-50%, -50%\)/)
    const host = ruleOf('.v2-root .v2-hit, ')
    for (const cls of hitClasses) expect(host).toContain(`.v2-root ${cls}`)
    expect(host).toMatch(/position: relative/)
  })

  it('puts the class on the Discuss bubble, the repo filter trigger and a settings Toggle', () => {
    frame({ knownRepos: ['o/a'] })
    expect(within(screen.getAllByRole('banner')[0] as HTMLElement).getByRole('button', { name: /^Repos:/ }).classList.contains('v2-hit')).toBe(true)
    cleanup()
    render(<Panel id="p" label="Secrets" title="Secrets" style="" onDiscuss={() => undefined}>{(bubble) => <div>{bubble}</div>}</Panel>)
    expect(screen.getByRole('button', { name: /^Discuss the secrets panel/ }).classList.contains('v2-hit')).toBe(true)
    cleanup()
    render(<Toggle checked={false} label="Autostart" onToggle={async () => undefined} />)
    expect(screen.getByRole('switch', { name: 'Autostart' }).classList.contains('v2-hit')).toBe(true)
  })
})

describe('the REPOS menu is the repo switch', () => {
  const list = [{ repo: 'o/a', enabled: true }, { repo: 'o/b', enabled: true }, { repo: 'o/off', enabled: false }]
  const open = (): ReturnType<typeof within> => {
    act(() => holdRepoSwitches(list))
    frame({ knownRepos: ['o/a', 'o/b'] })
    fireEvent.click(banner().getByRole('button', { name: /^Repos:/ }))
    return within(banner().getByRole('group', { name: 'Repos docketship works in' }))
  }
  afterEach(() => vi.restoreAllMocks())

  it('lists every repo the hub serves, a repo that is off unticked, with no button that flips them all', () => {
    const menu = open()
    expect((menu.getAllByRole('checkbox') as HTMLInputElement[]).map((box) => box.checked)).toEqual([true, true, false])
    expect(menu.getByText('o/off · off')).toBeTruthy()
    expect(banner().getByRole('button', { name: 'Repos: 2 of 3 repos' })).toBeTruthy()
    expect(menu.queryAllByRole('button')).toEqual([])
  })

  it('turns a repo off on the hub when it is unticked, and shows it off once the hub has answered', async () => {
    let answer: (list: Array<{ repo: string; enabled: boolean }>) => void = () => undefined
    const press = vi.spyOn(settingsApi, 'setRepoEnabled').mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const menu = open()
    fireEvent.click(menu.getByRole('checkbox', { name: 'o/b' }))
    await waitFor(() => expect(press).toHaveBeenCalledWith('o/b', false))
    const saving = menu.getByRole('checkbox', { name: 'o/b · saving…' }) as HTMLInputElement
    expect([saving.checked, saving.disabled]).toEqual([true, true])
    await act(async () => answer(list.map((r) => (r.repo === 'o/b' ? { ...r, enabled: false } : r))))
    expect((menu.getByRole('checkbox', { name: 'o/b · off' }) as HTMLInputElement).checked).toBe(false)
  })

  it('keeps the repo on and says so when the hub refuses', async () => {
    vi.spyOn(settingsApi, 'setRepoEnabled').mockRejectedValue(new Error('HTTP 503'))
    const menu = open()
    fireEvent.click(menu.getByRole('checkbox', { name: 'o/b' }))
    expect((await menu.findByRole('alert')).textContent).toBe('o/b was not turned off: HTTP 503')
    expect((menu.getByRole('checkbox', { name: 'o/b' }) as HTMLInputElement).checked).toBe(true)
  })
})
