// reqts/frame-one-grid.md: turns a `frame.json` payload into the frame's DOM: a header (mark, status word, what is held up, autostart and its one button), the owner's queue, the machines and their
// threads, then two numbers (account limits and today). Every row shares one set of columns: subject, label, bar, value. The numbers are the `board` block the frame server computed with the /v2
// home's own functions, so this file only paints.
// Runs in the frame's Chrome 44 WebView: plain DOM calls and ES5 library methods only (no Array.from, includes, Object.assign, Object.entries, padStart, URLSearchParams
// or find). Text goes in through textContent, so a label or ref in the payload cannot inject markup.
import type { Frame } from '../build-frame.js'
import { MARK_PATH } from '../../page/v2/logo-mark-path.js'
import { bandOf, hhmm, ownCount, utc } from './status.js'

export { hhmm }

type Environment = Frame['environments'][number]
type Autostart = NonNullable<Frame['autostart']>
type Board = NonNullable<Frame['board']>
type MatrixRow = NonNullable<Board['needs']['matrix']>['rows'][number]
/** One of `home.needs.top`: a needs-you row's title, repo, question and T3 thread URL. */
export type NeedItem = NonNullable<Frame['home']>['needs']['top'][number]

/** Page state the renderers draw but the payload does not carry. */
export interface Ui {
  /** A failed pause or resume ("pause failed"), shown in the header until the next tap. */
  notice: string | null
}

export function el(tag: string, className: string, text?: string): HTMLElement {
  var node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

var DASH = '–'
/** A machine's state as the page words it. */
var STATE_WORDS = { ok: 'OK', hot: 'Hot', silent: 'No reading', offline: 'Offline' }
/** The bar column's width in px (app.css: 1192 inside a panel, less the subject, label and value columns). */
var BAR_PX = 702
/** The machines one page holds, and how long it shows. */
var MACHINES_PER_PAGE = 2
var PAGE_MS = 15000
/** More threads than this draw as plain bars: a square would be too small to count. */
var MAX_UNITS = 40

function plural(n: number, one: string, many: string): string {
  return n + ' ' + (n === 1 ? one : many)
}

/** The docketship mark and wordmark, as the /v2 header draws them (`LogoMark`): the mark's path in a 52 x 76 viewBox, filled with the text colour. */
function brand(): HTMLElement {
  var node = el('span', 'brand')
  var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'brand-mark')
  svg.setAttribute('viewBox', '24 10 52 76')
  svg.setAttribute('aria-hidden', 'true')
  var path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', MARK_PATH)
  svg.appendChild(path)
  node.appendChild(svg)
  node.appendChild(el('span', 'brand-word', 'docketship'))
  return node
}

/** `3 releases held · 8 bugs`; a count of zero is left out. */
function heldUp(board: Board): string {
  var parts: string[] = []
  if (board.health.releasesHeld > 0) parts.push(plural(board.health.releasesHeld, 'release', 'releases') + ' held')
  if (board.needs.bugs > 0) parts.push(plural(board.needs.bugs, 'bug', 'bugs'))
  return parts.join(' · ')
}

/** The header: the mark, the dot (the heartbeat), the status word, what is held up, "stale since" after a failed poll, then autostart. An opened view passes `controls` false: it has its own buttons. */
export function renderBand(frame: Frame, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui?: Ui, controls?: boolean): HTMLElement {
  var band = bandOf(frame, nowMs, lastPollMs)
  var bucket = band.kind === 'healthy' ? 'ok' : band.kind === 'needs' ? 'warn' : 'bad'
  var node = el('div', 'band topbar b-' + bucket)
  node.setAttribute('data-zone', 'band')
  node.appendChild(brand())
  node.appendChild(el('span', 'dot heartbeat'))
  node.appendChild(el('span', 'band-label', band.label))
  node.appendChild(el('span', 'band-sub', band.kind === 'stopped' || frame.board === null || frame.board === undefined ? band.sub : heldUp(frame.board)))
  if (staleSince !== null) node.appendChild(el('span', 'stale', 'stale since ' + staleSince))
  if (ui !== undefined && ui.notice !== null) node.appendChild(el('span', 'notice', ui.notice))
  if (controls !== false) addAutostart(node, frame)
  return node
}

/** Autostart in a few words and one button: Pause while it runs, Resume while every machine or the frame's own is paused. Pause opens its confirm first; Resume acts on the tap. */
function addAutostart(into: HTMLElement, frame: Frame): void {
  var auto = frame.autostart
  if (auto === null) {
    into.appendChild(el('span', 'ctl-line', 'Autostart unknown'))
    return
  }
  var line = 'Autostart on'
  var paused = pausedMachines(frame, auto)
  if (auto.totalSince !== null) line = 'Paused since ' + utc(auto.totalSince)
  else if (paused.length === 1) line = (paused[0] as Paused).label + ' paused since ' + utc((paused[0] as Paused).since)
  else if (paused.length > 1) line = paused.map((p) => p.label).join(', ') + ' paused'
  into.appendChild(el('span', 'ctl-line', line))
  if (auto.totalSince !== null) into.appendChild(tapButton('Resume', 'resume', 'all'))
  else if (auto.machineSince !== null) into.appendChild(tapButton('Resume', 'resume', auto.localEnvId))
  else into.appendChild(tapButton('Pause', 'pause', 'all'))
}

/** A header button inside a taller tap target. */
function tapButton(label: string, action: string, scope: string): HTMLElement {
  var tap = el('div', 'tap')
  tap.setAttribute('data-box', 'button-' + action)
  tap.setAttribute('data-action', action)
  tap.setAttribute('data-scope', scope)
  tap.appendChild(el('div', 'btn', label))
  return tap
}

interface Paused {
  label: string
  since: string
}

/** Each machine whose own pause is set, in the order the frame lists its machines. The frame machine's time is `machineSince`, which the page overrides on an accepted pause. */
function pausedMachines(frame: Frame, auto: Autostart): Paused[] {
  var since: Record<string, string | null | undefined> = {}
  var reported = auto.machines === undefined ? {} : auto.machines
  for (var id in reported) since[id] = reported[id]
  since[auto.localEnvId] = auto.machineSince
  var out: Paused[] = []
  for (var i = 0; i < frame.environments.length; i++) {
    var env = frame.environments[i] as Environment
    var at = since[env.id]
    if (typeof at === 'string') out.push({ label: env.label, since: at })
  }
  if (auto.machineSince !== null && frame.environments.every((e) => e.id !== auto.localEnvId)) out.unshift({ label: auto.localEnvId, since: auto.machineSince })
  return out
}

function panel(id: string, className: string): HTMLElement {
  var node = el('section', 'panel ' + className)
  node.setAttribute('data-card', id)
  return node
}

/** One subject and its rows: the subject column on the left, the rows on the right. */
function group(subject: HTMLElement, rows: HTMLElement[]): HTMLElement {
  var node = el('div', 'group')
  node.appendChild(subject)
  var body = el('div', 'group-rows')
  for (var i = 0; i < rows.length; i++) body.appendChild(rows[i] as HTMLElement)
  node.appendChild(body)
  return node
}

function subjectOf(name: string, className: string, under: HTMLElement): HTMLElement {
  var node = el('div', 'subject')
  node.appendChild(el('span', 'subject-name ' + className, name))
  node.appendChild(under)
  return node
}

/** One row of the grid: a label, a bar in the shared column, and a value at the right edge. */
function line(label: string, bar: HTMLElement, value: string, className?: string): HTMLElement {
  var node = el('div', 'ln' + (className === undefined ? '' : ' ' + className))
  node.appendChild(el('span', 'ln-label', label))
  node.appendChild(bar)
  node.appendChild(el('span', 'ln-value', value))
  return node
}

function fillBar(percent: number, className: string): HTMLElement {
  var bar = el('div', 'bar track')
  var fill = el('span', 'fill ' + className)
  fill.style.width = Math.max(0, Math.min(100, percent)) + '%'
  bar.appendChild(fill)
  return bar
}

/** A queue row's bar on the scale of the longest row: under 2 days, 2 to 7, over 7. A part writes its count when its digits fit. */
function ageBar(row: MatrixRow, most: number): HTMLElement {
  var bar = el('div', 'bar')
  var n = row.cells.map((c) => c.n)
  var parts: Array<[string, number]> = [['new', (n[0] || 0) + (n[1] || 0)], ['mid', n[2] || 0], ['old', n[3] || 0]]
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i] as [string, number]
    if (part[1] === 0) continue
    var digits = String(part[1])
    var share = part[1] / most
    var node = el('span', 'age age-' + part[0], share * BAR_PX >= 20 + 14 * digits.length ? digits : '')
    node.style.width = share * 100 + '%'
    bar.appendChild(node)
  }
  return bar
}

function legend(): HTMLElement {
  var node = el('div', 'legend')
  var keys: Array<[string, string]> = [['new', 'under 2 days'], ['mid', '2 to 7 days'], ['old', 'over 7 days']]
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i] as [string, string]
    node.appendChild(el('i', 'key age-' + key[0]))
    node.appendChild(el('span', 'key-text', key[1]))
  }
  return node
}

/** The owner's queue: how many items wait on the owner, then a bar per effort, longest first (Do now leads when it holds any). A tap opens the first item's QR. */
function renderQueue(frame: Frame, needs: Board['needs']): HTMLElement {
  var rows = needs.matrix === null ? [] : needs.matrix.rows
  var others = 0
  var mine: MatrixRow[] = []
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i] as MatrixRow
    if (row.bucket === 'others') others = row.total
    else if (row.bucket !== 'now' || row.total > 0) mine.push(row)
  }
  mine.sort((a, b) => (a.bucket === 'now' ? -1 : b.bucket === 'now' ? 1 : b.total - a.total))
  var most = mine.reduce((n, r) => Math.max(n, r.total), 1)
  var count = ownCount(frame)
  var node = panel('needs-you', 'queue' + (mine.length > 3 ? ' queue-tight' : ''))
  var subject = el('div', 'subject')
  subject.appendChild(el('span', 'big ' + (count > 0 ? 'big-amber' : 'big-green'), String(count)))
  subject.appendChild(el('span', 'big-words', count === 1 ? 'waits on you' : 'wait on you'))
  if (others > 0) subject.appendChild(el('span', 'big-more', others + ' more on others'))
  var lines = count === 0 ? [el('div', 'queue-empty', 'Nothing waits on you')] : mine.map((r) => line(r.name, ageBar(r, most), String(r.total)))
  if (count > 0) lines.push(legend())
  node.appendChild(group(subject, lines))
  if (frame.home !== null && frame.home !== undefined && frame.home.needs.top.length > 0) node.setAttribute('data-action', 'review')
  return node
}

function usage(label: string, percent: number | null, hot: boolean): HTMLElement {
  return line(label, percent === null ? el('div', 'bar track') : fillBar(percent, hot ? 'fill-amber' : 'fill-green'), percent === null ? DASH : percent + '%')
}

/** `n` squares out of `units`; the rest of the row stays empty so both thread rows share one scale. */
function unitBar(units: number, busy: number, free: number, waiting: number): HTMLElement {
  var bar = el('div', 'bar')
  for (var i = 0; i < units; i++) bar.appendChild(el('span', 'unit' + (i < busy ? ' unit-busy' : i < busy + free ? ' unit-free' : i < waiting ? ' unit-waiting' : '')))
  return bar
}

/** Threads: the active ones above the ones that wait on the owner. A free slot is an outline. */
function threadsOf(slots: NonNullable<Board['health']['slots']>): HTMLElement {
  var free = slots.open + slots.reserved
  var units = Math.max(slots.busy + free, slots.waiting, 1)
  var few = units <= MAX_UNITS
  var node = group(subjectOf('Threads', '', el('span', 'subject-under', free + ' free')), [
    line('Active', few ? unitBar(units, slots.busy, free, 0) : fillBar((slots.busy / units) * 100, 'fill-ink'), String(slots.busy)),
    line('Waiting', few ? unitBar(units, 0, 0, slots.waiting) : fillBar((slots.waiting / units) * 100, 'fill-amber'), String(slots.waiting), 'ln-amber'),
  ])
  node.setAttribute('data-threads', '')
  return node
}

/** The machines, two to a page, each with its state in words and its CPU and memory; then the threads. More than two machines turn the page every 15 s by the clock. A tap runs the health check. */
function renderMachines(frame: Frame, health: Board['health'], nowMs: number): HTMLElement {
  var node = panel('machines', 'machines')
  var all = health.machines
  var pages = Math.max(1, Math.ceil(all.length / MACHINES_PER_PAGE))
  var first = (Math.floor(nowMs / PAGE_MS) % pages) * MACHINES_PER_PAGE
  for (var i = first; i < Math.min(all.length, first + MACHINES_PER_PAGE); i++) {
    var m = all[i] as Board['health']['machines'][number]
    var under = el('span', 'subject-under')
    under.appendChild(el('span', 'subject-state state-' + m.state, STATE_WORDS[m.state]))
    if (pages > 1) under.appendChild(el('span', 'subject-page', i + 1 + ' of ' + all.length))
    var machine = group(subjectOf(m.name, 'subject-machine', under), [usage('CPU', m.cpuPct, m.hot), usage('Memory', m.memPct, m.hot)])
    machine.setAttribute('data-machine', m.name)
    node.appendChild(machine)
  }
  if (health.slots !== null) node.appendChild(threadsOf(health.slots))
  if (frame.environments.length > 0) node.setAttribute('data-action', 'health')
  return node
}

function numberPanel(id: string, value: string, tone: string, words: string, under: string): HTMLElement {
  var node = panel(id, 'number')
  node.appendChild(el('span', 'num num-' + tone, value))
  var text = el('span', 'num-text')
  text.appendChild(el('span', 'num-words', words))
  text.appendChild(el('span', 'num-under', under))
  node.appendChild(text)
  return node
}

/** The two numbers: the days to spare before the weekly reset, and today's closed stories as a multiple of a normal day. */
function renderNumbers(board: Board): HTMLElement {
  var node = el('div', 'numbers')
  node.setAttribute('data-zone', 'numbers')
  var spare = board.headline.capacity
  node.appendChild(numberPanel('limits', spare === null ? DASH : spare.text.replace(/D$/, ''), spare === null ? 'ink' : spare.negative ? 'amber' : 'green', 'days to spare', 'on account limits'))
  var stories = board.moving.rows.filter((r) => r.id === 'stories')[0]
  var today = stories === undefined ? null : stories.today
  node.appendChild(numberPanel('today', stories === undefined ? DASH : stories.value, stories === undefined ? 'ink' : stories.tone, 'a normal day', today === null ? 'no count yet' : plural(today, 'story', 'stories') + ' closed'))
  return node
}

/** The Back control every opened view starts with: a 56 px target. */
export function backControl(): HTMLElement {
  var back = el('div', 'back', 'Back')
  back.setAttribute('data-action', 'back')
  return back
}

/** Replaces the root's children with the whole page. `staleSince` is `HH:MM` after a failed poll, or null. */
export function renderFrame(root: HTMLElement, frame: Frame, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui?: Ui): void {
  root.innerHTML = ''
  root.appendChild(renderBand(frame, staleSince, nowMs, lastPollMs, ui))
  var b = frame.board
  if (b === null || b === undefined) {
    root.appendChild(el('div', 'board-empty', "Waiting for the hub's environment read"))
    return
  }
  root.appendChild(renderQueue(frame, b.needs))
  root.appendChild(renderMachines(frame, b.health, nowMs))
  root.appendChild(renderNumbers(b))
}

/** The page before any poll has succeeded. */
export function renderNoData(root: HTMLElement, staleSince: string): void {
  root.innerHTML = ''
  var bar = el('div', 'band topbar b-bad')
  bar.appendChild(el('span', 'band-label', 'No data yet'))
  bar.appendChild(el('span', 'stale', 'stale since ' + staleSince))
  root.appendChild(bar)
}

/** #3399: the band a 401 from /frame.json draws: the screen lost its kiosk cookie, so it names the URL that sets it. */
export function renderTokenMissing(root: HTMLElement): void {
  root.innerHTML = ''
  var bar = el('div', 'band topbar b-bad')
  bar.appendChild(el('span', 'band-label', 'Kiosk token missing'))
  bar.appendChild(el('span', 'band-sub', 'open /?k=<token> on this screen'))
  root.appendChild(bar)
}
