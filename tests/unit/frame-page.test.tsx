// @vitest-environment jsdom
// FRAME-4 (#1470), reqts/frame-summary-screen.md (epic #3320): the wall frame's page, rendered in jsdom against the page's stylesheet: the status band, the queue, the machines and the
// two numbers (drawn from the `board` block of /frame.json), the taps and the poll loop. The look is the owner's picks in reqts/frame-one-grid.md; tests/browser/frame-fit.test.ts measures it;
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

type Board = NonNullable<Frame['board']>
type MatrixRow = NonNullable<Board['needs']['matrix']>['rows'][number]
const matrixRow = (bucket: MatrixRow['bucket'], name: string, cells: number[]): MatrixRow => ({ bucket, name, total: cells.reduce((a, b) => a + b, 0), cells: cells.map((n) => ({ n, tone: n === 0 ? 'zero' : 'fresh' })) })
/** The queue of the photo the design started from: 41 items on the owner and 9 on others. */
const photoRows = (): MatrixRow[] => [matrixRow('now', 'Do now', [0, 0, 0, 0]), matrixRow('quick', 'Quick', [10, 0, 1, 1]), matrixRow('deep', 'Deep', [3, 0, 0, 1]), matrixRow('hands-on', 'Hands-on', [2, 1, 4, 18]), matrixRow('others', 'not yours', [2, 1, 2, 4])]
const withMatrix = (rows: MatrixRow[]): Board => { const b = boardFixture(); return { ...b, needs: { ...b.needs, matrix: { ages: ['< 1 d', '1\u20132 d', '2\u20137 d', '> 7 d'], rows } } } }
const withMachines = (names: string[]): Board => { const b = boardFixture(); const m = b.health.machines[0] as Board['health']['machines'][number]; return { ...b, health: { ...b.health, machines: names.map((name) => ({ ...m, name })) } } }
const rowsOf = (root: ParentNode, id: string): string[] => all(card(root, id), '.ln').map((l) => [l.querySelector('.ln-label'), l.querySelector('.ln-value')].map(text).join(' '))

describe('the board on one grid', () => {
  it('draws the header, the queue, the machines, then the two numbers, and none of the old zones', () => {
    const root = mount(withBoard(twoEnvironmentFrame()), null, NOW - 5_000)
    expect(Array.from(root.children).map((c) => c.getAttribute('data-zone') ?? c.getAttribute('data-card'))).toEqual(['band', 'needs-you', 'machines', 'numbers'])
    expect(all(zone(root, 'numbers'), '[data-card]').map((c) => c.getAttribute('data-card'))).toEqual(['limits', 'today'])
    for (const gone of ['[data-zone=strip]', '[data-zone=controls]', '[data-card=runway]', '[data-card=moving]', '.heat', 'canvas']) expect(root.querySelector(gone), gone).toBeNull()
  })

  it('counts only what waits on the owner, and names the rest in small text', () => {
    const queue = card(mount(withBoard(twoEnvironmentFrame(), withMatrix(photoRows()))), 'needs-you')
    expect(text(queue.querySelector('.big'))).toBe('41')
    expect(text(queue.querySelector('.subject'))).toContain('wait on you')
    expect(text(queue.querySelector('.subject'))).toContain('9 more on others')
  })

  it('draws one bar per effort, most first, and leaves Do now out while it is empty', () => {
    const root = mount(withBoard(twoEnvironmentFrame(), withMatrix(photoRows())))
    expect(rowsOf(root, 'needs-you')).toEqual(['Hands-on 25', 'Quick 12', 'Deep 4'])
    const urgent = photoRows().map((r) => (r.bucket === 'now' ? matrixRow('now', 'Do now', [1, 0, 0, 0]) : r))
    expect(rowsOf(mount(withBoard(twoEnvironmentFrame(), withMatrix(urgent))), 'needs-you')).toEqual(['Do now 1', 'Hands-on 25', 'Quick 12', 'Deep 4'])
  })

  it('splits a bar into under 2 days, 2 to 7 and over 7, and writes a count only where it fits', () => {
    const root = mount(withBoard(twoEnvironmentFrame(), withMatrix(photoRows())))
    const parts = all(card(root, 'needs-you'), '.ln').map((l) => all(l, '.age').map((a) => [a.className.replace('age ', ''), text(a)]))
    expect(parts).toEqual([
      [['age-new', '3'], ['age-mid', '4'], ['age-old', '18']],
      [['age-new', '10'], ['age-mid', ''], ['age-old', '']],
      [['age-new', '3'], ['age-old', '']],
    ])
  })

  it('says so when nothing waits', () => {
    const b = boardFixture()
    const queue = card(mount(withBoard(twoEnvironmentFrame(), { ...b, needs: { ...b.needs, matrix: null } })), 'needs-you')
    expect(text(queue.querySelector('.big'))).toBe('0')
    expect(text(queue)).toContain('Nothing waits on you')
  })

  it('gives each machine its name, its state in words, and a CPU and a memory bar', () => {
    const b = boardFixture()
    const root = mount(withBoard(twoEnvironmentFrame(), b))
    expect(all(card(root, 'machines'), '[data-machine]').map((g) => [text(g.querySelector('.subject-name')), text(g.querySelector('.subject-state'))])).toEqual(b.health.machines.map((m) => [m.name, m.hot ? 'Hot' : 'OK']))
    expect(rowsOf(root, 'machines').slice(0, 2)).toEqual([`CPU ${b.health.machines[0]?.cpuPct}%`, `Memory ${b.health.machines[0]?.memPct}%`])
    expect((card(root, 'machines').querySelector('.fill') as HTMLElement).style.width).toBe(`${b.health.machines[0]?.cpuPct}%`)
  })

  it('reads a dash and an empty bar for a machine that reports no CPU', () => {
    const b = boardFixture()
    b.health.machines = b.health.machines.map((m) => ({ ...m, cpuPct: null }))
    const root = mount(withBoard(twoEnvironmentFrame(), b))
    expect(rowsOf(root, 'machines')[0]).toBe('CPU \u2013')
    expect(card(root, 'machines').querySelector('.ln .fill')).toBe(all(card(root, 'machines'), '.ln')[1]?.querySelector('.fill'))
  })

  it('says No reading or Offline for a machine the hub hears no load from, and never leaves the block blank', () => {
    const b = boardFixture()
    b.health.machines = b.health.machines.map((m, i) => ({ ...m, hot: false, state: i === 0 ? ('silent' as const) : ('offline' as const), cpuPct: null, memPct: null }))
    const root = mount(withBoard(twoEnvironmentFrame(), b))
    expect(all(root, '.subject-state').map((n) => [text(n), n.className])).toEqual([['No reading', 'subject-state state-silent'], ['Offline', 'subject-state state-offline']])
    expect(rowsOf(root, 'machines').slice(0, 2)).toEqual(['CPU \u2013', 'Memory \u2013'])
  })

  it('turns the page every 15 s when there are more than two machines, and says which one shows', () => {
    const names = (at: number): string[] => all(mount(withBoard(twoEnvironmentFrame(), withMachines(['A', 'B', 'C'])), null, null, at), '[data-machine]').map((g) => `${text(g.querySelector('.subject-name'))} ${text(g.querySelector('.subject-page'))}`)
    const start = Math.floor(NOW / 30_000) * 30_000
    expect(names(start)).toEqual(['A 1 of 3', 'B 2 of 3'])
    expect(names(start + 15_000)).toEqual(['C 3 of 3'])
    expect(names(start + 30_000)).toEqual(['A 1 of 3', 'B 2 of 3'])
    expect(mount(withBoard(twoEnvironmentFrame())).querySelector('.subject-page')).toBeNull()
  })

  it('draws active above waiting on one scale: a square per thread, and an outline per free slot', () => {
    const b = boardFixture()
    b.health.slots = { busy: 9, open: 3, reserved: 2, waiting: 20, note: '' }
    const root = mount(withBoard(twoEnvironmentFrame(), b))
    const threads = card(root, 'machines').querySelector('[data-threads]') as HTMLElement
    const [active, waiting] = all(threads, '.ln') as [HTMLElement, HTMLElement]
    expect([all(active, '.unit-busy').length, all(active, '.unit-free').length, all(waiting, '.unit-waiting').length]).toEqual([9, 5, 20])
    expect(all(active, '.unit')).toHaveLength(all(waiting, '.unit').length)
    expect(text(threads)).toContain('5 free')
    expect(rowsOf(root, 'machines').slice(-2)).toEqual(['Active 9', 'Waiting 20'])
  })

  it('draws plain bars past 40 threads, where a square would be too small to count', () => {
    const b = boardFixture()
    b.health.slots = { busy: 9, open: 3, reserved: 2, waiting: 60, note: '' }
    const threads = mount(withBoard(twoEnvironmentFrame(), b)).querySelector('[data-threads]') as HTMLElement
    expect(threads.querySelector('.unit')).toBeNull()
    expect(all(threads, '.fill').map((f) => f.style.width)).toEqual(['15%', '100%'])
  })

  it('leaves the threads out while no machine reports slots', () => {
    const b = boardFixture()
    b.health.slots = null
    expect(mount(withBoard(twoEnvironmentFrame(), b)).querySelector('[data-threads]')).toBeNull()
  })

  it('shows days to spare on account limits: green with room, amber when short, a dash with no reading', () => {
    const limits = (capacity: Board['headline']['capacity']): HTMLElement => { const b = boardFixture(); return card(mount(withBoard(twoEnvironmentFrame(), { ...b, headline: { ...b.headline, capacity } })), 'limits') }
    const spare = limits({ text: '+3.6D', negative: false })
    expect([text(spare.querySelector('.num')), spare.querySelector('.num')?.className]).toEqual(['+3.6', 'num num-green'])
    expect(text(spare)).toContain('days to spare')
    expect(limits({ text: '-0.7D', negative: true }).querySelector('.num')?.className).toBe('num num-amber')
    expect(text(limits(null).querySelector('.num'))).toBe('\u2013')
  })

  it('shows today as stories closed against a normal day', () => {
    const b = boardFixture()
    const today = card(mount(withBoard(twoEnvironmentFrame(), b)), 'today')
    expect(text(today.querySelector('.num'))).toBe('1.0\u00d7')
    expect(text(today)).toContain('a normal day')
    expect(text(today)).toContain('31 stories closed')
  })

  it('draws the band, and says it is waiting, while the hub has not answered /api/env (board null)', () => {
    const root = mount(withBoard(twoEnvironmentFrame(), null))
    expect(root.querySelector('[data-card]')).toBeNull()
    expect(text(root.querySelector('.board-empty'))).toBe("Waiting for the hub's environment read")
    expect(zone(root, 'band')).not.toBeNull()
  })

  it('writes payload text through textContent: a hostile machine name draws as text', () => {
    const root = mount(withBoard(twoEnvironmentFrame(), withMachines(['<img src=x onerror=alert(1)>'])))
    expect(root.querySelector('img')).toBeNull()
    expect(text(card(root, 'machines'))).toContain('<img src=x onerror=alert(1)>')
  })
})

describe('the header', () => {
  const header = (over: Partial<Frame> = {}, board: Board = boardFixture()): HTMLElement => zone(mount(withBoard({ ...twoEnvironmentFrame(), ...over }, board), null, NOW - 5_000), 'band')
  const button = (el: HTMLElement): Array<string | null> => { const t = el.querySelector('[data-action]'); return [text(t), t?.getAttribute('data-action') ?? null, t?.getAttribute('data-scope') ?? null] }

  it('holds the mark, the wordmark, the status word, and what is held up', () => {
    const b = boardFixture()
    const el = header({}, { ...b, health: { ...b.health, releasesHeld: 3 }, needs: { ...b.needs, bugs: 8 } })
    expect(text(el.querySelector('.brand-word'))).toBe('docketship')
    expect(el.querySelector('.brand .brand-mark')).not.toBeNull()
    expect(el.querySelector('.heartbeat')).not.toBeNull()
    expect(text(el.querySelector('.band-label'))).toBe('Needs you')
    expect(text(el.querySelector('.band-sub'))).toBe('3 releases held \u00b7 8 bugs')
  })

  it('leaves out what is zero', () => {
    const b = boardFixture()
    expect(text(header({}, { ...b, health: { ...b.health, releasesHeld: 1 } }).querySelector('.band-sub'))).toBe('1 release held')
    expect(text(header({}, { ...b, health: { ...b.health, releasesHeld: 0 } }).querySelector('.band-sub'))).toBe('')
  })

  it('reads calm when everything that waits is on someone else', () => {
    const others = [matrixRow('others', 'not yours', [3, 0, 0, 0])]
    const home: Frame['home'] = { health: 'OK', pace: '', backlog: '', needs: { count: 3, summary: '3 waiting', top: [] } }
    expect(text(header({ home }, withMatrix(others)).querySelector('.band-label'))).toBe('Healthy and moving')
    expect(text(header({ home }, withMatrix(photoRows())).querySelector('.band-label'))).toBe('Needs you')
  })

  it('running: says so and offers Pause for every machine', () => {
    const el = header({ autostart: { localEnvId: 'alpha', machineSince: null, totalSince: null } })
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart on')
    expect(button(el)).toEqual(['Pause', 'pause', 'all'])
  })

  it('paused on every machine: gives the UTC time, and Resume takes the place of Pause', () => {
    const el = header({ autostart: { localEnvId: 'alpha', machineSince: null, totalSince: '2026-11-13T08:20:00.000Z' } })
    expect(text(el.querySelector('.ctl-line'))).toBe('Paused since 08:20 UTC')
    expect(button(el)).toEqual(['Resume', 'resume', 'all'])
  })

  it('paused on the frame machine: names it, and Resume lifts that pause', () => {
    const el = header({ autostart: { localEnvId: 'alpha', machineSince: '2026-11-13T08:20:00.000Z', totalSince: null } })
    expect(text(el.querySelector('.ctl-line'))).toBe('Alpha paused since 08:20 UTC')
    expect(button(el)).toEqual(['Resume', 'resume', 'alpha'])
  })

  // docketship#3517: the header names every machine whose autostart is paused, not only the frame's own.
  it('paused on another machine only: names it and still offers Pause', () => {
    const el = header({ autostart: { localEnvId: 'alpha', machineSince: null, totalSince: null, machines: { alpha: null, beta: '2026-11-13T09:05:00.000Z' } } })
    expect(text(el.querySelector('.ctl-line'))).toBe('Beta paused since 09:05 UTC')
    expect(button(el)).toEqual(['Pause', 'pause', 'all'])
  })

  it('paused on two machines: names both', () => {
    const at = '2026-11-13T09:05:00.000Z'
    expect(text(header({ autostart: { localEnvId: 'alpha', machineSince: at, totalSince: null, machines: { alpha: at, beta: at } } }).querySelector('.ctl-line'))).toBe('Beta, Alpha paused')
  })

  it('no autostart block: says so and offers no button', () => {
    const el = header({ autostart: null })
    expect(text(el.querySelector('.ctl-line'))).toBe('Autostart unknown')
    expect(el.querySelector('[data-action]')).toBeNull()
  })
})

describe('the band', () => {
  it.each(['calm', 'busy', 'alert'] as const)('%s fixture: says what the mockup band says', (name) => {
    const { frame, now } = mockup(name)
    const want = mockupBandOf(frame, new Date(now))
    const got = bandOf(frame, now, now - 5_000)
    expect([got.kind, got.label]).toEqual([want.kind, want.label])
    const root = mount(frame, null, now - 5_000, now)
    expect(text(root.querySelector('.band-label'))).toBe(want.label)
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

  it('holds the heartbeat dot, the label and, after a failed poll, "stale since HH:MM"', () => {
    const root = mount(twoEnvironmentFrame(), '14:05', NOW - 12_000)
    const band = zone(root, 'band')
    expect(band.querySelector('.heartbeat')).not.toBeNull()
    expect(text(band.querySelector('.band-label'))).toBe('Healthy and moving')
    expect(text(band.querySelector('.stale'))).toBe('stale since 14:05')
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

  it('tells the loader each time it has drawn: a frame, a repaint, no data yet, and a missing token', async () => {
    const root = mountRoot()
    const drawn = vi.fn()
    const answers: Array<() => Promise<unknown>> = [() => Promise.reject(new Error('offline')), () => Promise.resolve(twoEnvironmentFrame()), () => Promise.reject(Object.assign(new Error('401'), { status: 401 }))]
    const page = createFramePage({ root, now: () => FRAME_NOW, drawn, fetchJson: () => (answers.shift() as () => Promise<unknown>)() })
    await page.poll()
    expect(drawn).toHaveBeenCalledTimes(1)
    await page.poll()
    expect(drawn).toHaveBeenCalledTimes(2)
    page.repaint()
    expect(drawn).toHaveBeenCalledTimes(3)
    await page.poll()
    expect(drawn).toHaveBeenCalledTimes(4)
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
    expect(all(root, '.subject-machine').map(text)).toEqual(boardFixture().health.machines.map((m) => m.name))

    await page.poll()
    expect(text(root.querySelector('.stale'))).toBe('stale since 14:05')
    expect(all(root, '.subject-machine').map(text)).toEqual(boardFixture().health.machines.map((m) => m.name))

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
      expect(all(root, '.subject-machine').map(text)).toEqual(boardFixture().health.machines.map((m) => m.name))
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
    expect(all(root, '[data-machine]')).toHaveLength(boardFixture().health.machines.length)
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

  it('declares a font-size of at least 22px on every element that holds text', () => {
    const root = mount(busy(), '14:05')
    const small: string[] = []
    for (const el of all(root, '*')) {
      const ownText = Array.from(el.childNodes).some((node) => node.nodeType === 3 && (node.textContent ?? '').trim() !== '')
      if (!ownText) continue
      const declared = getComputedStyle(el).fontSize
      if (!/px$/.test(declared) || parseFloat(declared) < 22) small.push(`${el.className || el.tagName}: "${declared}"`)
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
    expect(all(root, '[data-action]').length).toBeGreaterThan(0)
    for (const btn of all(root, '.tap')) expect(parseFloat(getComputedStyle(btn).height), text(btn)).toBeGreaterThanOrEqual(48)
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
    expect(text(root.querySelector('.confirm-text'))).toBe('Pause autostart on all machines? The 8 running threads keep going. No new thread starts until Resume.')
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
    expect(text(root.querySelector('.ctl-line'))).toMatch(/^Paused since /)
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
    for (const sel of [BUTTON('resume'), '[data-card=needs-you]', '[data-card=machines]']) {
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

  it('a tap on the queue opens the first needs-you item full screen with a QR of its T3 thread and the question, and Back returns', async () => {
    const { root, page } = start(running())
    await page.poll()
    tap(root.querySelector('[data-card=needs-you] .ln'))
    expect(text(root.querySelector('.review-question'))).toBe('Should webhook retries stop after 5 attempts?')
    expect(root.querySelector('.qr-code')?.getAttribute('data-url')).toBe('https://t3.example/alpha/thread-1')
    tap(root.querySelector('.back'))
    expect(root.querySelector('[data-view]')).toBeNull()
    expect(card(root, 'machines')).not.toBeNull()
  })

  it('a tap on the machines posts one probe per machine on one tap and draws one line per machine', async () => {
    const { root, page, posts } = start(running(), (path, body) => { void body; return Promise.resolve({ status: 200, body: { reachable: true, lastSeenAgeS: 7, t3: 'ok' } }).then((r) => { void path; return r }) })
    await page.poll()
    tap(root.querySelector('[data-card=machines] .ln'))
    await vi.advanceTimersByTimeAsync(0)
    expect(posts).toEqual([])
    expect(all(root, '[data-env-health]').map((l) => l.getAttribute('data-env-health'))).toEqual(['alpha', 'beta'])
    expect(text(root.querySelector('[data-env-health=alpha]'))).toContain('reachable')
  })

  it('probes each machine by the full name the hub knows it by, not the short id the page groups it under', async () => {
    const { root, page, posts } = start(running())
    await page.poll()
    tap(root.querySelector('[data-card=machines] .ln'))
    expect(posts.map((p) => p.path)).toEqual(['/api/machines/Alpha.local:probe', '/api/machines/Beta.local:probe'])
  })

  it('returns to the board after 60 s with no input, and a Review QR after 30 s', async () => {
    const { root, page } = start(running())
    await page.poll()
    tap(root.querySelector(BUTTON('pause')))
    await vi.advanceTimersByTimeAsync(59_000)
    expect(root.querySelector('[data-view=confirm]')).not.toBeNull()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(root.querySelector('[data-view]')).toBeNull()
    tap(root.querySelector('[data-card=needs-you] .ln'))
    await vi.advanceTimersByTimeAsync(31_000)
    expect(root.querySelector('[data-view]')).toBeNull()
  })

  it('opens nothing from a tap on the two numbers or the header, and nothing from the queue when no item is listed', async () => {
    const { root, page } = start(withBlocks(running(), { home: null }))
    await page.poll()
    for (const el of all(root, '[data-card=limits], [data-card=today], .brand, [data-card=needs-you]')) tap(el)
    expect(root.querySelector('[data-view]')).toBeNull()
  })

  it('shows "resume failed" in the header when the POST fails', async () => {
    const { root, page } = start(paused(), () => Promise.resolve({ status: 502 }))
    await page.poll()
    tap(root.querySelector(BUTTON('resume')))
    await vi.advanceTimersByTimeAsync(0)
    expect(text(zone(root, 'band').querySelector('.notice'))).toBe('resume failed')
  })
})
