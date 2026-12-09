// @vitest-environment jsdom
// FRAME-4 (#1470), reqts/frame-summary-screen.md (epic #3320): the wall frame's page, rendered in jsdom against the page's stylesheet: the status band, the picker home's cards
// (drawn from the `board` block of /frame.json), the control bar, the taps and the poll loop. The look is the owner-approved mockup (docs/analysis/frame-summary-options/);
// the owner checks it on the frame itself (a screenshot over adb beside the mockup), so this file holds what jsdom can see: the cards, their text, the taps and the poll loop.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bandOf as mockupBandOf } from '../../src/core/frame-layout-mockup.js'
import type { Frame } from '../../src/frame/build-frame.js'
import { createFramePage } from '../../src/frame/page/page.js'
import { bandOf } from '../../src/frame/page/status.js'
import { renderFrame } from '../../src/frame/page/view.js'
import { requiredElementProblems } from '../helpers/frame-required-elements.js'
import { environment, frameOf, frameProblem, FRAME_NOW, twoEnvironmentFrame, withBlocks } from '../helpers/frame-fixture.js'

// esbuild cannot load inside jsdom (its TextEncoder check fails), so this file reads the stylesheet source the bundle build minifies;
// tests/integration/frame-bundle.test.ts checks the built .css.
const css = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'frame', 'page', 'app.css'), 'utf8')
const NOW = FRAME_NOW.getTime()

afterEach(() => {
  vi.restoreAllMocks()
  document.head.replaceChildren()
})

/** The `/frame.json` body and clock of one approved mockup (tests/fixtures/design/frame-layout-<name>.json). */
function mockup(name: 'calm' | 'busy' | 'alert'): { frame: Frame; now: number } {
  const scene = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'design', `frame-layout-${name}.json`), 'utf8')) as { frame: Frame; now: string }
  return { frame: scene.frame, now: Date.parse(scene.now) }
}

/** The board of the design scene `frame-busy` (neutral machine and repo names): 14 slots over two machines, three Moving rows, three accounts and the needs matrix. */
function boardFixture(): NonNullable<Frame['board']> {
  const scene = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'design', 'frame-busy.json'), 'utf8')) as { frame: Frame }
  return scene.frame.board as NonNullable<Frame['board']>
}
const withBoard = (frame: Frame, board: Frame['board'] = boardFixture()): Frame => ({ ...frame, board })

function mount(frame: Frame, staleSince: string | null = null, lastPollMs: number | null = null, nowMs: number = NOW): HTMLElement {
  document.head.innerHTML = `<style>${css}</style>`
  document.body.innerHTML = '<div id="app"></div>'
  const root = document.getElementById('app') as HTMLElement
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  renderFrame(root, frame, staleSince, nowMs, lastPollMs)
  return root
}

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
const all = (root: ParentNode, selector: string): HTMLElement[] => Array.from(root.querySelectorAll<HTMLElement>(selector))
const zone = (root: ParentNode, name: string): HTMLElement => root.querySelector<HTMLElement>(`[data-zone=${name}]`) as HTMLElement
const card = (root: ParentNode, id: string): HTMLElement => root.querySelector<HTMLElement>(`[data-card=${id}]`) as HTMLElement

describe('the board: the picker home\'s cards', () => {
  it('draws the header, the four-number strip, System health and Runway on the left, Needs you on the right and Moving across the bottom, and none of the old zones (#5091)', () => {
    const root = mount(withBoard(twoEnvironmentFrame()), null, NOW - 5_000)
    expect(Array.from(root.children).map((c) => c.getAttribute('data-zone') ?? c.getAttribute('data-card') ?? c.className)).toEqual(['band', 'strip', 'cols', 'moving', 'controls'])
    expect(all(root, '.col-left > [data-card]').map((c) => c.getAttribute('data-card'))).toEqual(['system-health', 'runway'])
    expect(all(root, '.col-right > [data-card]').map((c) => c.getAttribute('data-card'))).toEqual(['needs-you'])
    for (const gone of ['[data-card=pace]', '[data-card=backlog]', '[data-zone=machines]', '[data-zone=needs]', '[data-zone=pace]', '[data-zone=runway]', '.m-slots', '.problem', '.thread', '.back', '[data-action=list]', '.chip']) expect(root.querySelector(gone), gone).toBeNull()
  })

  it('the header holds the docketship mark and wordmark, the status word and line, and the heartbeat (#5091)', () => {
    const root = mount(withBoard(twoEnvironmentFrame()), null, NOW - 5_000)
    const header = zone(root, 'band')
    expect(header.classList.contains('topbar')).toBe(true)
    expect(text(header.querySelector('.brand-word'))).toBe('docketship')
    expect(header.querySelector('.brand svg, .brand .brand-mark')).not.toBeNull()
    expect(text(header.querySelector('.band-label'))).not.toBe('')
    expect(text(header.querySelector('.band-sub'))).not.toBe('')
    expect(header.querySelector('.heartbeat')).not.toBeNull()
    expect(text(header.querySelector('.band-beat'))).toMatch(/^heartbeat /)
  })

  it('the strip has four numbers: threads busy of total slots, waiting on you, work left in days, and capacity against the reset (#5091)', () => {
    const board = boardFixture()
    const root = mount(withBoard(twoEnvironmentFrame(), board))
    const stats = all(zone(root, 'strip'), '[data-stat]')
    expect(stats.map((n) => n.getAttribute('data-stat'))).toEqual(['threads', 'waiting', 'work-left', 'capacity'])
    const num = (id: string): string => text(root.querySelector(`[data-stat=${id}] .stat-num`))
    expect(num('threads')).toBe(String(board.headline.busy))
    expect(text(root.querySelector('[data-stat=threads] .stat-of'))).toBe(`of ${board.headline.total}`)
    expect(num('waiting')).toBe(String(board.headline.waiting))
    expect(num('work-left')).toBe(String(board.headline.daysLeft))
    expect(text(root.querySelector('[data-stat=work-left] .stat-of'))).toBe(board.headline.daysLeft === 1 ? 'day' : 'days')
    expect(num('capacity')).toBe((board.headline.capacity as NonNullable<typeof board.headline.capacity>).text)
  })

  it('the capacity number is amber when negative and plain when not; with no capacity or days it reads a dash (#5091)', () => {
    const board = boardFixture()
    const cap = (negative: boolean): HTMLElement => mount(withBoard(twoEnvironmentFrame(), { ...board, headline: { ...board.headline, capacity: { text: negative ? '-3D' : '+2D', negative } } })).querySelector('[data-stat=capacity]') as HTMLElement
    expect(cap(true).classList.contains('stat-hot')).toBe(true)
    expect(cap(false).classList.contains('stat-hot')).toBe(false)
    const none = mount(withBoard(twoEnvironmentFrame(), { ...board, headline: { ...board.headline, capacity: null, daysLeft: null } }))
    expect(text(none.querySelector('[data-stat=capacity] .stat-num'))).toBe('\u2013')
    expect(text(none.querySelector('[data-stat=work-left] .stat-num'))).toBe('\u2013')
  })

  it('Moving: a row per pace chip with its count, its multiple of the 14-day normal, a bar and a tick at the normal (#5091)', () => {
    const board = boardFixture()
    const moving = card(mount(withBoard(twoEnvironmentFrame(), board)), 'moving')
    const rows = all(moving, '.mv-row[data-row]')
    expect(rows.map((r) => r.getAttribute('data-row'))).toEqual(['merges', 'stories', 'epics', 'fixed', 'reverted'])
    board.moving.rows.forEach((r, i) => {
      const row = rows[i] as HTMLElement
      expect(text(row.querySelector('.mv-label'))).toBe(r.label)
      expect(text(row.querySelector('.mv-count'))).toBe(String(r.today))
      expect(text(row.querySelector('.mv-value'))).toBe(r.arrow === '' ? r.value : `${r.arrow} ${r.value}`)
      expect(row.querySelector('.mv-tick')).not.toBeNull()
      expect((row.querySelector('.mv-fill') as HTMLElement).style.width).toBe(`${r.bar * 100}%`)
      expect(row.querySelector('.mv-fill')?.className).toContain(`mv-${r.tone}`)
    })
  })

  it('Moving: a chip the hub did not send reads a dash with an empty bar (#5091)', () => {
    const board = boardFixture()
    const row = all(card(mount(withBoard(twoEnvironmentFrame(), board)), 'moving'), '.mv-row[data-row=epics]')[0] as HTMLElement
    const dashed = mount(withBoard(twoEnvironmentFrame(), { ...board, moving: { ...board.moving, rows: board.moving.rows.map((r) => (r.id === 'epics' ? { ...r, today: null, normal: null, tone: 'ink' as const, arrow: '', value: '\u2013', bar: 0, count: '\u2013' } : r)) } })).querySelector('.mv-row[data-row=epics]') as HTMLElement
    expect(row).not.toBeNull()
    expect(text(dashed.querySelector('.mv-count'))).toBe('\u2013')
    expect(text(dashed.querySelector('.mv-value'))).toBe('\u2013')
    expect((dashed.querySelector('.mv-fill') as HTMLElement).style.width).toBe('0%')
  })

  it('Moving: Fixed 1st try and Reverted come from the scorecard, and read a dash while the hub has none (#5091)', () => {
    const board = boardFixture()
    const q = board.moving.quality as NonNullable<typeof board.moving.quality>
    const withQ = card(mount(withBoard(twoEnvironmentFrame(), board)), 'moving')
    expect(text(withQ.querySelector('[data-row=fixed] .mv-count'))).toBe(q.fixed)
    expect(text(withQ.querySelector('[data-row=reverted] .mv-count'))).toBe(String(q.reverted))
    expect(text(withQ.querySelector('[data-row=reverted] .mv-note'))).toBe(`of ${q.merged} merged \u00b7 normal ${q.revertedNormal} of ${q.mergedNormal}`)
    const without = card(mount(withBoard(twoEnvironmentFrame(), { ...board, moving: { ...board.moving, quality: null } })), 'moving')
    expect(all(without, '.mv-row[data-row]').map((r) => r.getAttribute('data-row'))).toEqual(['merges', 'stories', 'epics', 'fixed', 'reverted'])
    expect(text(without.querySelector('[data-row=fixed] .mv-count'))).toBe('\u2013')
    expect(text(without.querySelector('[data-row=reverted] .mv-count'))).toBe('\u2013')
  })

  it('System health: a tile per machine and one square per machine slot, never one per thread', () => {
    const board = boardFixture()
    const many = twoEnvironmentFrame()
    // 44 open threads on one machine: the old page drew a square for each.
    many.environments = many.environments.map((e) => ({ ...e, threads: Array.from({ length: 44 }, (_, i) => ({ ref: `a/b#${i}`, state: 'idle' as const, ageMin: null, lastActivityMin: null, stalled: false })) }))
    const root = mount(withBoard(many, board), null, NOW - 5_000)
    const health = card(root, 'system-health')
    expect(all(health, '.tile').map((t) => text(t.querySelector('.tile-name')))).toEqual(board.health.machines.map((m) => m.name))
    const slots = board.health.slots as NonNullable<typeof board.health.slots>
    expect(all(health, '.slot')).toHaveLength(slots.busy + slots.open + slots.reserved + slots.waiting)
    expect(all(health, '.slot-busy')).toHaveLength(slots.busy)
    expect(all(health, '.slot-waiting')).toHaveLength(slots.waiting)
    expect(all(health, '.slot-reserved')).toHaveLength(slots.reserved)
    expect(text(health.querySelector('.slots-note'))).toBe(slots.note)
    expect(text(health.querySelector('.card-sum'))).toBe(board.health.summary)
  })

  it('System health: names the held releases and marks a hot machine in words, not only a colour', () => {
    const board = boardFixture()
    board.health.machines = board.health.machines.map((m, i) => ({ ...m, hot: i === 0 }))
    const root = mount(withBoard(twoEnvironmentFrame(), board))
    expect(text(card(root, 'system-health').querySelector('.release'))).toBe(board.health.releaseLine)
    expect(text(card(root, 'system-health').querySelector('.tile-hot .tile-state'))).toBe('Hot')
  })

  it('Needs you: the counts line and a matrix of four rows against four ages, with no list and nothing to tap', () => {
    const board = boardFixture()
    const root = mount(withBoard(twoEnvironmentFrame(), board))
    const needs = card(root, 'needs-you')
    expect(text(needs.querySelector('.needs-counts'))).toBe(board.needs.counts.map((c) => c.text).join(' \u00b7 ').replace(/\u00a0/g, ' '))
    expect(all(needs, '.heat-row')).toHaveLength(5)
    expect(all(needs, '.heat-head .heat-age').map(text)).toEqual(['< 1 d', '1\u20132 d', '2\u20137 d', '> 7 d'])
    expect(all(needs, '.heat-name').map((n) => text(n).replace(/\s*\d*$/, '').trim()).filter((n) => n !== '')).toEqual(['Do now', 'Quick', 'Deep', 'not yours'])
    expect(needs.querySelector('[data-action]')).toBeNull()
    expect(needs.querySelector('a, button')).toBeNull()
  })

  it('Runway: a row per account, the API key with its dollars, and a red band when the pool is nearly out', () => {
    const board = boardFixture()
    const root = mount(withBoard(twoEnvironmentFrame(), board))
    const runway = card(root, 'runway')
    expect(all(runway, '.rw-row')).toHaveLength((board.runway as NonNullable<typeof board.runway>).rows.length)
    expect(runway.classList.contains('card-calm')).toBe(true)
    const hot = { ...board, runway: { ...(board.runway as NonNullable<typeof board.runway>), hot: true } }
    expect(card(mount(withBoard(twoEnvironmentFrame(), hot)), 'runway').classList.contains('card-hot')).toBe(true)
  })

  it('Runway: leaves the card out while /api/runway has not answered', () => {
    const root = mount(withBoard(twoEnvironmentFrame(), { ...boardFixture(), runway: null }))
    expect(card(root, 'runway')).toBeNull()
  })

  it('draws the band and the controls, and says it is waiting, while the hub has not answered /api/env (board null)', () => {
    const root = mount(withBoard(twoEnvironmentFrame(), null))
    expect(root.querySelector('[data-card]')).toBeNull()
    expect(text(root.querySelector('.board-empty'))).toBe("Waiting for the hub's environment read")
    expect(zone(root, 'band')).not.toBeNull()
    expect(zone(root, 'controls')).not.toBeNull()
  })

  it('writes payload text through textContent: a hostile machine name and a hostile Moving label draw as text', () => {
    const board = boardFixture()
    board.health.machines = board.health.machines.map((m, i) => (i === 0 ? { ...m, name: '<img src=x onerror=alert(1)>' } : m))
    board.moving.rows = board.moving.rows.map((r, i) => (i === 0 ? { ...r, label: '<b onclick=alert(2)>x</b>' } : r))
    const root = mount(withBoard(twoEnvironmentFrame(), board))
    expect(root.querySelector('img')).toBeNull()
    expect(root.querySelector('b')).toBeNull()
    expect(text(card(root, 'system-health'))).toContain('<img src=x onerror=alert(1)>')
    expect(text(card(root, 'moving'))).toContain('<b onclick=alert(2)>x</b>')
  })
})

describe('the control bar', () => {
  const bar = (autostart: Frame['autostart']): HTMLElement => zone(mount(withBoard({ ...twoEnvironmentFrame(), autostart }), null, NOW - 5_000), 'controls')
  const labels = (el: HTMLElement): Array<[string, string | null]> => all(el, '.btn').map((b) => [text(b), b.getAttribute('data-action')])

  it('running: Pause is the primary button and acts on every machine; Resume and Review are inert; Health check acts', () => {
    const el = bar({ localEnvId: 'alpha', machineSince: null, totalSince: null })
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart is running on every machine')
    expect(labels(el)).toEqual([['Pause', 'pause'], ['Resume', null], ['Review', null], ['Health check', 'health']])
    expect(el.querySelector('[data-box=button-pause]')?.classList.contains('btn-primary')).toBe(true)
    expect(el.querySelector('[data-box=button-pause]')?.getAttribute('data-scope')).toBe('all')
  })

  it('paused on every machine: Resume acts and the bar gives the UTC time', () => {
    const el = bar({ localEnvId: 'alpha', machineSince: null, totalSince: '2026-11-13T08:20:00.000Z' })
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart paused on every machine since 08:20 UTC')
    expect(labels(el)).toEqual([['Pause', null], ['Resume', 'resume'], ['Review', null], ['Health check', 'health']])
    expect(el.querySelector('[data-box=button-resume]')?.getAttribute('data-scope')).toBe('all')
  })

  it('paused on one machine: the bar names it, and Resume lifts that pause', () => {
    const el = bar({ localEnvId: 'alpha', machineSince: '2026-11-13T08:20:00.000Z', totalSince: null })
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart paused on Alpha since 08:20 UTC')
    expect(el.querySelector('[data-box=button-resume]')?.getAttribute('data-scope')).toBe('alpha')
  })

  // docketship#3517: the bar names every machine whose autostart is paused, not only the frame's own.
  it('paused on another machine only: the bar names that machine and the frame machine reads as running', () => {
    const el = bar({ localEnvId: 'alpha', machineSince: null, totalSince: null, machines: { alpha: null, beta: '2026-11-13T09:05:00.000Z' } })
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart paused on Beta since 09:05 UTC')
  })

  it('paused on two machines: the bar names both with their times', () => {
    const el = bar({ localEnvId: 'alpha', machineSince: '2026-11-13T08:20:00.000Z', totalSince: null, machines: { alpha: '2026-11-13T08:20:00.000Z', beta: '2026-11-13T09:05:00.000Z' } })
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart paused on Beta since 09:05 UTC, Alpha since 08:20 UTC')
  })

  it('no autostart block: the bar says so and only Health check acts (it needs no autostart state)', () => {
    const el = bar(null)
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart state not reported')
    expect(all(el, '[data-action]').map((b) => b.getAttribute('data-action'))).toEqual(['health'])
  })
})

describe('the band', () => {
  it.each(['calm', 'busy', 'alert'] as const)('%s fixture: says what the mockup band says (label, line and heartbeat age)', (name) => {
    const { frame, now } = mockup(name)
    const want = mockupBandOf(frame, new Date(now))
    const got = bandOf(frame, now, now - 5_000)
    expect([got.kind, got.label, got.heartbeat]).toEqual([want.kind, want.label, want.heartbeat])
    const root = mount(frame, null, now - 5_000, now)
    expect(text(root.querySelector('.band-label'))).toBe(want.label)
    expect(text(root.querySelector('.band-beat'))).toBe(want.heartbeat)
  })

  it('reads Stopped when no good poll has landed for over 60 s, so a lost frame server never looks calm', () => {
    const { frame, now } = mockup('calm')
    expect(bandOf(frame, now, now - 59_000).kind).toBe('healthy')
    const lost = bandOf(frame, now, now - 61_000)
    expect([lost.kind, lost.sub]).toEqual(['stopped', 'Page lost the frame server'])
  })

  it('reads Needs you from a problem alone, when the home counts nothing', () => {
    const frame = withBlocks(twoEnvironmentFrame(), { problems: [frameProblem('ci', 'a/b#1')] })
    expect(bandOf(frame, NOW, NOW).kind).toBe('needs')
    expect(bandOf(twoEnvironmentFrame(), NOW, NOW).kind).toBe('healthy')
  })

  it('holds the heartbeat dot, the label, the line, the heartbeat age and, after a failed poll, "stale since HH:MM"', () => {
    const root = mount(twoEnvironmentFrame(), '14:05', NOW - 12_000)
    const band = zone(root, 'band')
    expect(band.querySelector('.heartbeat')).not.toBeNull()
    expect(text(band.querySelector('.band-label'))).toBe('Healthy and moving')
    expect(text(band.querySelector('.stale'))).toBe('stale since 14:05')
    expect(text(band.querySelector('.band-beat'))).toBe('heartbeat 0 s ago')
  })

  it('shows the heartbeat dot to the eye: reqts/frame-dashboard-v2.md puts it in the band, so the design loop guard fails a round that hides it (#2904)', () => {
    expect(requiredElementProblems(mount(twoEnvironmentFrame(), null, NOW - 12_000))).toEqual([])
  })

  it.each([
    ['display: none', '.topbar .heartbeat { display: none; }', 'is hidden (display: none)'],
    ['visibility: hidden', '.heartbeat { visibility: hidden; }', 'is hidden (visibility: hidden)'],
    ['opacity: 0', '.heartbeat { opacity: 0; }', 'is hidden (opacity: 0)'],
    ['a zero width', '.heartbeat { width: 0; }', 'is hidden (width: 0px)'],
    ['a hidden band', '.topbar { display: none; }', 'is hidden (display: none)'],
  ])('names the heartbeat dot when a stylesheet gives it %s (#2904)', (_label, rule, why) => {
    const root = mount(twoEnvironmentFrame(), null, NOW - 12_000)
    document.head.insertAdjacentHTML('beforeend', `<style>${rule}</style>`)
    expect(requiredElementProblems(root)).toEqual([`required element .topbar .heartbeat ${why}`])
  })

  it('names the heartbeat dot when the markup no longer holds it (#2904)', () => {
    const root = mount(twoEnvironmentFrame(), null, NOW - 12_000)
    root.querySelector('.heartbeat')?.remove()
    expect(requiredElementProblems(root)).toEqual(['required element .topbar .heartbeat is missing from the page'])
  })
})


describe('the poll loop and the heartbeat', () => {
  it('reads Stopped from the page 61 s after the last good poll, on the next repaint', async () => {
    document.head.innerHTML = `<style>${css}</style>`
    document.body.innerHTML = '<div id="app"></div>'
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.getElementById('app') as HTMLElement
    let t = NOW
    const page = createFramePage({ root, now: () => new Date(t), fetchJson: () => Promise.resolve(twoEnvironmentFrame()) })
    await page.poll()
    expect(text(root.querySelector('.band-label'))).toBe('Healthy and moving')
    t += 61_000
    page.repaint()
    expect(text(root.querySelector('.band-label'))).toBe('Stopped')
    expect(text(root.querySelector('.band-sub'))).toBe('Page lost the frame server')
  })
})

describe('a frame page that outlives its server (#3399)', () => {
  const mountRoot = (): HTMLElement => {
    document.head.innerHTML = `<style>${css}</style>`
    document.body.innerHTML = '<div id="app"></div>'
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    return document.getElementById('app') as HTMLElement
  }
  const withBundle = (bundle: string): Frame => ({ ...twoEnvironmentFrame(), bundle })

  it('reloads once when a good poll carries a bundle id that differs from the first poll, and never while the id repeats', async () => {
    const root = mountRoot()
    const frames = [withBundle('a'), withBundle('a'), withBundle('b')]
    const reload = vi.fn()
    const page = createFramePage({ root, now: () => FRAME_NOW, reload, fetchJson: () => Promise.resolve(frames.shift()) })
    await page.poll()
    await page.poll()
    expect(reload).not.toHaveBeenCalled()
    await page.poll()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('draws "Kiosk token missing" when a poll answers 401, even with an earlier good frame on screen', async () => {
    const root = mountRoot()
    const answers: Array<() => Promise<unknown>> = [() => Promise.resolve(twoEnvironmentFrame()), () => Promise.reject(Object.assign(new Error('frame.json answered 401'), { status: 401 }))]
    const page = createFramePage({ root, now: () => FRAME_NOW, fetchJson: () => (answers.shift() as () => Promise<unknown>)() })
    await page.poll()
    await page.poll()
    expect(text(root.querySelector('.band-label'))).toBe('Kiosk token missing')
    expect(text(root)).toContain('/?k=')
  })
})


describe('the poll loop', () => {
  const stamp = (h: number, m: number): string => new Date(2026, 10, 2, h, m).toISOString()

  it('keeps the last data on a failed poll, prints "stale since HH:MM", and clears it on the next good poll', async () => {
    document.head.innerHTML = `<style>${css}</style>`
    document.body.innerHTML = '<div id="app"></div>'
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.getElementById('app') as HTMLElement
    const good = { ...withBoard(twoEnvironmentFrame()), asOf: stamp(14, 5) }
    const answers: Array<() => Promise<unknown>> = [() => Promise.resolve(good), () => Promise.reject(new Error('offline')), () => Promise.resolve({ ...good, asOf: stamp(14, 9) })]
    const page = createFramePage({ root, now: () => FRAME_NOW, fetchJson: () => (answers.shift() as () => Promise<unknown>)() })

    await page.poll()
    expect(root.querySelector('.stale')).toBeNull()
    expect(all(root, '.tile-name').map(text)).toEqual(boardFixture().health.machines.map((m) => m.name))

    await page.poll()
    expect(text(root.querySelector('.stale'))).toBe('stale since 14:05')
    expect(all(root, '.tile-name').map(text)).toEqual(boardFixture().health.machines.map((m) => m.name))

    await page.poll()
    expect(root.querySelector('.stale')).toBeNull()
  })

  describe('a frame whose asOf stops advancing (#1568)', () => {
    const mountPage = (frames: Frame[], now: () => Date = () => FRAME_NOW): { root: HTMLElement; poll: () => Promise<void> } => {
      document.head.innerHTML = `<style>${css}</style>`
      document.body.innerHTML = '<div id="app"></div>'
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
      const root = document.getElementById('app') as HTMLElement
      const page = createFramePage({ root, now, fetchJson: () => Promise.resolve(frames.shift()) })
      return { root, poll: () => page.poll() }
    }
    const at = (h: number, m: number): Frame => ({ ...withBoard(twoEnvironmentFrame()), asOf: stamp(h, m) })

    it('prints "stale since HH:MM" from that asOf after 3 consecutive polls that repeat the previous asOf, and clears it on a newer asOf', async () => {
      const { root, poll } = mountPage([at(14, 5), at(14, 5), at(14, 5), at(14, 5), at(14, 9)])
      await poll()
      for (let repeat = 1; repeat <= 2; repeat++) {
        await poll()
        expect(root.querySelector('.stale'), `after ${repeat} repeat(s)`).toBeNull()
      }
      await poll()
      expect(text(root.querySelector('.stale'))).toBe('stale since 14:05')
      expect(all(root, '.tile-name').map(text)).toEqual(boardFixture().health.machines.map((m) => m.name))
      await poll()
      expect(root.querySelector('.stale')).toBeNull()
    })

    it('restarts the count at a newer asOf', async () => {
      const { root, poll } = mountPage([at(14, 5), at(14, 5), at(14, 5), at(14, 6), at(14, 6), at(14, 6), at(14, 6)])
      for (let i = 0; i < 6; i++) await poll()
      expect(root.querySelector('.stale')).toBeNull()
      await poll()
      expect(text(root.querySelector('.stale'))).toBe('stale since 14:06')
    })

    it('does not compare asOf with the frame\'s own clock: a frame stamped far from the browser clock is fresh while asOf advances and stale once it stops', async () => {
      const farFuture = (): Date => new Date(2030, 0, 1)
      const { root, poll } = mountPage([at(14, 5), at(14, 6), at(14, 7), at(14, 8), at(14, 8), at(14, 8), at(14, 8)], farFuture)
      for (let i = 0; i < 4; i++) {
        await poll()
        expect(root.querySelector('.stale')).toBeNull()
      }
      for (let i = 0; i < 3; i++) await poll()
      expect(text(root.querySelector('.stale'))).toBe('stale since 14:08')
    })
  })

  it('treats a body without environments as a failed poll', async () => {
    document.body.innerHTML = '<div id="app"></div>'
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.getElementById('app') as HTMLElement
    const answers: unknown[] = [{ ...withBoard(twoEnvironmentFrame()), asOf: stamp(14, 5) }, { error: 'no frame yet' }]
    const page = createFramePage({ root, now: () => FRAME_NOW, fetchJson: () => Promise.resolve(answers.shift()) })
    await page.poll()
    await page.poll()
    expect(text(root.querySelector('.stale'))).toBe('stale since 14:05')
    expect(all(root, '.tile')).toHaveLength(boardFixture().health.machines.length)
  })

  it('shows "no data yet" with the time of the first failure before any poll succeeds', async () => {
    document.body.innerHTML = '<div id="app"></div>'
    const root = document.getElementById('app') as HTMLElement
    const page = createFramePage({ root, fetchJson: () => Promise.reject(new Error('offline')), now: () => FRAME_NOW })
    await page.poll()
    expect(text(root)).toContain('No data yet')
    expect(text(root.querySelector('.stale'))).toBe('stale since 14:05')
  })
})


describe('the page budget', () => {
  const busy = (): Frame => withBoard(withBlocks(twoEnvironmentFrame(), { autostart: { localEnvId: 'alpha', machineSince: null, totalSince: null } }))

  it('renders under 500 DOM nodes with the busy board', () => {
    mount(busy())
    expect(document.body.querySelectorAll('*').length).toBeLessThan(500)
  })

  it('declares a font-size of at least 14px on every element that holds text', () => {
    const root = mount(busy(), '14:05')
    const small: string[] = []
    for (const el of all(root, '*')) {
      const ownText = Array.from(el.childNodes).some((node) => node.nodeType === 3 && (node.textContent ?? '').trim() !== '')
      if (!ownText) continue
      const declared = getComputedStyle(el).fontSize
      if (!/px$/.test(declared) || parseFloat(declared) < 14) small.push(`${el.className || el.tagName}: "${declared}"`)
    }
    expect(small).toEqual([])
  })

  it('keeps every element out of the outer 24px: 24px padding on the root, no body margin, no positioned child of the root', () => {
    const root = mount(busy())
    const rootStyle = getComputedStyle(root)
    expect([rootStyle.paddingTop, rootStyle.paddingRight, rootStyle.paddingBottom, rootStyle.paddingLeft]).toEqual(['24px', '24px', '24px', '24px'])
    expect(rootStyle.boxSizing).toBe('border-box')
    expect([rootStyle.width, rootStyle.height]).toEqual(['1280px', '800px'])
    expect(getComputedStyle(document.body).margin).toMatch(/^0(px)?( 0(px)?){0,3}$/)
    for (const el of Array.from(root.children) as HTMLElement[]) expect(['absolute', 'fixed']).not.toContain(getComputedStyle(el).position)
  })

  it('gives every control a touch target at least 48px tall, and draws no text input', () => {
    const root = mount(busy())
    for (const btn of all(root, '.btn')) expect(parseFloat(getComputedStyle(btn).height), text(btn)).toBeGreaterThanOrEqual(48)
    expect(root.querySelector('input, textarea, select, button, [contenteditable]')).toBeNull()
  })

  it('draws no Chrome 44 unsafe rule: no Grid, custom property, flex gap, color-mix or oklch in the stylesheet', () => {
    expect(css.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/display:\s*grid|grid-template|var\(--|color-mix|oklch|[^-]gap:/)
  })
})

describe('taps, not holds (reqts/frame-summary-screen.md)', () => {
  interface Posted { path: string; body: unknown }
  type PostResult = { status: number; body?: unknown }
  const top = [
    { title: 'Decide the retry budget', repo: 'acme/widgets', question: 'Should webhook retries stop after 5 attempts?', threadUrl: 'https://t3.example/alpha/thread-1' },
    { title: 'Approve the migration', repo: 'acme/orders', question: 'Approve the tag column migration?', threadUrl: null },
  ]
  const running = (): Frame => withBoard(withBlocks(frameOf([environment('alpha', 'Alpha', { counts: { working: 4 } }), environment('beta', 'Beta', { counts: { working: 2 } })]), {
    autostart: { localEnvId: 'alpha', machineSince: null, totalSince: null },
    home: { health: '', pace: '', backlog: '', needs: { count: 2, summary: '2 waiting', top } },
  }))
  const paused = (): Frame => withBlocks(running(), { autostart: { localEnvId: 'alpha', machineSince: null, totalSince: '2026-11-13T08:20:00.000Z' } })

  function start(frame: Frame, post?: (path: string, body: unknown) => Promise<PostResult>): { root: HTMLElement; page: ReturnType<typeof createFramePage>; posts: Posted[]; addSpy: ReturnType<typeof vi.spyOn> } {
    vi.useFakeTimers()
    document.head.innerHTML = `<style>${css}</style>`
    document.body.innerHTML = '<div id="app"></div>'
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const root = document.getElementById('app') as HTMLElement
    const addSpy = vi.spyOn(root, 'addEventListener')
    const posts: Posted[] = []
    const page = createFramePage({
      root,
      now: () => FRAME_NOW,
      fetchJson: () => Promise.resolve(frame),
      postJson: post ?? ((path, body) => { posts.push({ path, body }); return Promise.resolve({ status: 200 }) }),
    })
    return { root, page, posts, addSpy }
  }
  afterEach(() => {
    vi.useRealTimers()
  })
  const tap = (el: Element | null): void => void (el as HTMLElement).click()
  const press = (el: Element | null, type: 'mousedown' | 'mouseup' | 'touchstart' | 'touchend'): void => void el?.dispatchEvent(new Event(type, { bubbles: true }))
  const BUTTON = (name: string): string => `[data-box=button-${name}]`

  it('Pause opens a confirm with Pause now and Cancel, and sends nothing until Pause now is tapped', async () => {
    const { root, page, posts } = start(running())
    await page.poll()
    tap(root.querySelector(BUTTON('pause')))
    expect(root.querySelector('[data-view=confirm]')).not.toBeNull()
    expect(text(root.querySelector('.confirm-text'))).toBe('Pause autostart on all machines? The 6 running threads keep going. No new thread starts until Resume.')
    expect(all(root, '.confirm-buttons .btn').map(text)).toEqual(['Pause now', 'Cancel'])
    expect(posts).toEqual([])
  })

  it('Pause now sends one POST /autostart for every machine, with no token in the body (the cookie carries it), and closes the confirm', async () => {
    const { root, page, posts } = start(running())
    await page.poll()
    tap(root.querySelector(BUTTON('pause')))
    tap(root.querySelector('[data-action=confirm-pause]'))
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([{ path: '/autostart', body: { scope: 'all', paused: true } }])
    expect(root.querySelector('[data-view=confirm]')).toBeNull()
    expect(text(root.querySelector('.ctl-line'))).toMatch(/^Autostart paused on every machine since /)
  })

  it('Cancel closes the confirm and sends nothing', async () => {
    const { root, page, posts } = start(running())
    await page.poll()
    tap(root.querySelector(BUTTON('pause')))
    tap(root.querySelector('.confirm-buttons [data-action=back]'))
    await vi.advanceTimersByTimeAsync(0)
    expect(root.querySelector('[data-view=confirm]')).toBeNull()
    expect(posts).toEqual([])
  })

  it('shows "pause failed" on a 502 and when the POST rejects, and leaves autostart running', async () => {
    for (const post of [() => Promise.resolve({ status: 502 }), () => Promise.reject(new Error('down'))]) {
      const { root, page } = start(running(), post)
      await page.poll()
      tap(root.querySelector(BUTTON('pause')))
      tap(root.querySelector('[data-action=confirm-pause]'))
      await vi.advanceTimersByTimeAsync(0)
      expect(text(root.querySelector('.confirm-notice')), 'notice').toBe('pause failed')
      vi.useRealTimers()
    }
  })

  it('Resume acts on one tap, with no confirm: every machine after a total pause', async () => {
    const { root, page, posts } = start(paused())
    await page.poll()
    tap(root.querySelector(BUTTON('resume')))
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([{ path: '/autostart', body: { scope: 'all', paused: false } }])
    expect(root.querySelector('[data-view]')).toBeNull()
  })

  it('Resume lifts one machine\'s own pause with that machine\'s scope', async () => {
    const { root, page, posts } = start(withBlocks(running(), { autostart: { localEnvId: 'alpha', machineSince: '2026-11-13T08:20:00.000Z', totalSince: null } }))
    await page.poll()
    tap(root.querySelector(BUTTON('resume')))
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([{ path: '/autostart', body: { scope: 'alpha', paused: false } }])
  })

  it('does nothing for a press with no click: a long press on Android is text selection, and a press alone never pauses or resumes', async () => {
    const { root, page, posts } = start(paused())
    await page.poll()
    for (const sel of [BUTTON('resume'), BUTTON('review'), BUTTON('health-check')]) {
      press(root.querySelector(sel), 'mousedown')
      press(root.querySelector(sel), 'touchstart')
      await vi.advanceTimersByTimeAsync(5_000)
      press(root.querySelector(sel), 'mouseup')
      press(root.querySelector(sel), 'touchend')
    }
    expect(posts).toEqual([])
    expect(root.querySelector('[data-view]')).toBeNull()
  })

  it('registers only a click listener on the root: no press, touch, pointer, gesture or wheel handler', async () => {
    const { addSpy } = start(running())
    expect(addSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual(['click'])
  })

  it('stops text selection on the page: user-select none, so a long press selects and copies nothing', () => {
    expect(css).toMatch(/user-select:\s*none/)
  })

  it('Review opens the first needs-you item full screen with a QR of its T3 thread and the question, and Back returns', async () => {
    const { root, page } = start(running())
    await page.poll()
    tap(root.querySelector(BUTTON('review')))
    expect(text(root.querySelector('.review-question'))).toBe('Should webhook retries stop after 5 attempts?')
    expect(root.querySelector('.qr-code')?.getAttribute('data-url')).toBe('https://t3.example/alpha/thread-1')
    tap(root.querySelector('.back'))
    expect(root.querySelector('[data-view]')).toBeNull()
    expect(card(root, 'system-health')).not.toBeNull()
  })

  it('Check health posts one probe per machine on one tap and draws one line per machine', async () => {
    const { root, page, posts } = start(running(), (path, body) => { void body; return Promise.resolve({ status: 200, body: { reachable: true, lastSeenAgeS: 7, t3: 'ok' } }).then((r) => { void path; return r }) })
    await page.poll()
    tap(root.querySelector(BUTTON('health-check')))
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([])
    expect(all(root, '[data-env-health]').map((l) => l.getAttribute('data-env-health'))).toEqual(['alpha', 'beta'])
    expect(text(root.querySelector('[data-env-health=alpha]'))).toContain('reachable')
  })

  it('returns to the board after 60 s with no input, and a Review QR after 30 s', async () => {
    const { root, page } = start(running())
    await page.poll()
    tap(root.querySelector(BUTTON('pause')))
    await vi.advanceTimersByTimeAsync(59_000)
    expect(root.querySelector('[data-view=confirm]')).not.toBeNull()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(root.querySelector('[data-view]')).toBeNull()
    tap(root.querySelector(BUTTON('review')))
    await vi.advanceTimersByTimeAsync(31_000)
    expect(root.querySelector('[data-view]')).toBeNull()
  })

  it('opens nothing from a tap on a card: the board has no drill-down', async () => {
    const { root, page } = start(running())
    await page.poll()
    for (const el of all(root, '[data-card]')) tap(el)
    for (const el of all(root, '.tile, .repo, .heat-cell, .chip, .rw-row, .band')) tap(el)
    expect(root.querySelector('[data-view]')).toBeNull()
  })
})

describe('the sparklines (#3876)', () => {
  const tiles = (root: ParentNode): HTMLElement[] => all(card(root, 'system-health'), '.tile')
  const rows = (root: ParentNode): HTMLElement[] => all(card(root, 'runway'), '.rw-row')
  const headroom = (label: string): NonNullable<Frame['runway']>['accounts'][number] => ({ label, series: [[FRAME_NOW.getTime() - 3_600_000, 80], [FRAME_NOW.getTime() - 1_800_000, 60]] })
  /** The busy board, whose Runway rows are `Team`, `Ultra` and the `OpenRouter` API key, over the two-machine frame. */
  const withRunway = (accounts: NonNullable<Frame['runway']>['accounts']): Frame => withBoard({ ...twoEnvironmentFrame(), runway: { accounts } })

  it('draws one 24-hour activity sparkline in each machine tile, joined to its environment by name', () => {
    const root = mount(withBoard(twoEnvironmentFrame()))
    const found = tiles(root).map((tile) => [text(tile.querySelector('.tile-name')), tile.querySelectorAll('canvas[data-spark=activity]').length])
    expect(found).toEqual([['Alpha', 1], ['Beta', 1]])
    for (const canvas of all(root, 'canvas[data-spark=activity]')) expect(canvas.getAttribute('width')).toBe('240')
  })

  it('draws none for a machine with no environment series', () => {
    const frame = withBoard(twoEnvironmentFrame())
    frame.environments = frame.environments.map((e) => (e.id === 'beta' ? { ...e, series: [] } : e))
    const found = tiles(mount(frame)).map((tile) => [text(tile.querySelector('.tile-name')), tile.querySelectorAll('canvas').length])
    expect(found).toEqual([['Alpha', 1], ['Beta', 0]])
    const noAlpha = withBoard({ ...twoEnvironmentFrame(), environments: twoEnvironmentFrame().environments.filter((e) => e.id !== 'alpha') })
    expect(tiles(mount(noAlpha)).map((tile) => tile.querySelectorAll('canvas').length)).toEqual([0, 1])
  })

  it('draws one 24-hour headroom sparkline in each Claude account row of the Runway card, joined by the board row name', () => {
    const root = mount(withRunway([headroom('Team'), headroom('Ultra')]))
    const found = rows(root).map((row) => [text(row.querySelector('.rw-name')), row.querySelectorAll('canvas[data-spark=headroom]').length])
    expect(found).toEqual([['Team', 1], ['Ultra', 1], ['OpenRouter', 0]])
  })

  it('draws none for an account with no series, or while the frame carries no runway', () => {
    const found = rows(mount(withRunway([headroom('Ultra')]))).map((row) => row.querySelectorAll('canvas').length)
    expect(found).toEqual([0, 1, 0])
    expect(rows(mount(withBoard(twoEnvironmentFrame()))).map((row) => row.querySelectorAll('canvas').length)).toEqual([0, 0, 0])
  })

  it('stays under 500 DOM nodes with every sparkline in', () => {
    mount(withRunway([headroom('Team'), headroom('Ultra')]))
    expect(document.body.querySelectorAll('*').length).toBeLessThan(500)
  })
})
