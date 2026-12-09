// reqts/frame-summary-screen.md (epic #3320), docketship#5091 (the v2 look): turns a `frame.json` payload into the frame's DOM: a header (the docketship mark, the status word and line, the heartbeat),
// a strip of four numbers, System health and Runway on the left beside Needs you on the right, Moving across the bottom, then the control bar. The cards are the `board` block the frame server
// computed with the /v2 home's own functions, so this file only paints.
// Runs in the frame's Chrome 44 WebView: plain DOM calls and ES5 library methods only (no Array.from, includes, Object.assign, Object.entries, padStart, URLSearchParams
// or find). Text goes in through textContent, so a label or ref in the payload cannot inject markup.
import type { Frame } from '../build-frame.js'
import { environmentIdOf } from '../environment-id.js'
import { MARK_PATH } from '../../page/v2/logo-mark-path.js'
import { drawHeadroom, drawSpark } from './spark.js'
import { bandOf, hhmm, utc } from './status.js'

export { hhmm }

type Environment = Frame['environments'][number]
type Autostart = NonNullable<Frame['autostart']>
type Board = NonNullable<Frame['board']>
/** One of `home.needs.top`: a needs-you row's title, repo, question and T3 thread URL. */
export type NeedItem = NonNullable<Frame['home']>['needs']['top'][number]

/** Page state the renderers draw but the payload does not carry. */
export interface Ui {
  /** A failed pause or resume ("pause failed"), shown in the control bar until the next tap. */
  notice: string | null
}

export function el(tag: string, className: string, text?: string): HTMLElement {
  var node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

var DASH = '\u2013'

function pct(n: number): string {
  return Math.max(0, Math.min(100, n)) + '%'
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

/** The header: the mark and wordmark, dot (the heartbeat), word, reason, "stale since" after a failed poll, and the bridge heartbeat's age. */
export function renderBand(frame: Frame, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui?: Ui): HTMLElement {
  var band = bandOf(frame, nowMs, lastPollMs)
  var bucket = band.kind === 'healthy' ? 'ok' : band.kind === 'needs' ? 'warn' : 'bad'
  var node = el('div', 'band topbar b-' + bucket)
  node.setAttribute('data-zone', 'band')
  node.appendChild(brand())
  var main = el('div', 'band-main')
  main.appendChild(el('span', 'dot heartbeat'))
  main.appendChild(el('span', 'band-label', band.label))
  node.appendChild(main)
  node.appendChild(el('span', 'band-sub', band.sub))
  if (staleSince !== null) node.appendChild(el('span', 'stale', 'stale since ' + staleSince))
  if (ui !== undefined && ui.notice !== null) node.appendChild(el('span', 'notice', ui.notice))
  node.appendChild(el('span', 'band-beat', band.heartbeat))
  return node
}

/** The sparklines' canvas sizes and line colours, from /v2's Forest dark palette: the text colour for a machine's activity, the muted colour for an account's headroom, the outline for the baseline. */
var SPARK_WIDTH = 240
var SPARK_HEIGHT = 28
var HEADROOM_WIDTH = 100
var HEADROOM_HEIGHT = 20
var SPARK_BORDER = '#38443B'
var SPARK_ACTIVITY = '#E3EADF'
var SPARK_HEADROOM = '#A9B2A3'

function sparkCanvas(kind: string, width: number, height: number): HTMLCanvasElement {
  var canvas = document.createElement('canvas')
  canvas.className = 'spark spark-' + kind
  canvas.setAttribute('data-spark', kind)
  canvas.width = width
  canvas.height = height
  return canvas
}

/** A picker home card: a title and a one-line summary in the head, then a body. `bucket` is `hot` or `calm` for the Runway card, which takes a coloured head band. */
function card(id: string, title: string, summary: string, summaryClass?: string, bucket?: string): { node: HTMLElement; body: HTMLElement } {
  var node = el('section', 'card card-' + id + (bucket === undefined ? '' : ' card-' + bucket))
  node.setAttribute('data-card', id)
  var head = el('div', 'card-head')
  head.appendChild(el('h2', 'card-title', title))
  head.appendChild(el('span', 'card-sum' + (summaryClass === undefined ? '' : ' ' + summaryClass), summary))
  node.appendChild(head)
  var body = el('div', 'card-body')
  node.appendChild(body)
  return { node: node, body: body }
}

function repeat(cls: string, n: number, into: HTMLElement): void {
  for (var i = 0; i < n; i++) into.appendChild(el('span', cls))
}

function environmentFor(environments: Environment[], machineName: string): Environment | null {
  var id = environmentIdOf(machineName)
  for (var i = 0; i < environments.length; i++) if ((environments[i] as Environment).id === id) return environments[i] as Environment
  return null
}

/** System health: a tile per machine, the slot squares (busy, open, the kept reserve dashed, then one amber square per thread waiting on the owner), and the held releases. */
function renderHealth(health: Board['health'], environments: Environment[]): HTMLElement {
  var c = card('system-health', 'System health', health.summary, health.hot ? 'sum-hot' : undefined)
  var tiles = el('div', 'tiles')
  for (var i = 0; i < health.machines.length; i++) {
    var m = health.machines[i] as Board['health']['machines'][number]
    var tile = el('div', 'tile' + (m.hot ? ' tile-hot' : ''))
    tile.appendChild(el('span', 'tile-name', m.name))
    tile.appendChild(el('span', 'tile-state', m.hot ? 'Hot' : 'OK'))
    var meter = el('div', 'meter')
    var fill = el('span', 'meter-fill')
    fill.style.width = pct(m.fillPct)
    meter.appendChild(fill)
    if (m.tickPct !== null) {
      var tick = el('span', 'meter-tick')
      tick.style.left = pct(m.tickPct)
      meter.appendChild(tick)
    }
    tile.appendChild(meter)
    tile.appendChild(el('div', 'tile-read', m.read))
    // #3876: the tile's name reads the same environment id as the series' environment (`Alpha-2` and `Alpha` are both `alpha`); no environment or an empty series draws nothing.
    var env = environmentFor(environments, m.name)
    if (env !== null && env.series.length > 0) {
      var activity = sparkCanvas('activity', SPARK_WIDTH, SPARK_HEIGHT)
      tile.appendChild(activity)
      drawSpark(activity, env.series, SPARK_ACTIVITY, SPARK_BORDER)
    }
    tiles.appendChild(tile)
  }
  c.body.appendChild(tiles)
  if (health.slots !== null) {
    var slots = el('div', 'slots')
    repeat('slot slot-busy', health.slots.busy, slots)
    repeat('slot slot-open', health.slots.open, slots)
    if (health.slots.reserved > 0) {
      var reserve = el('span', 'slots-reserve')
      repeat('slot slot-reserved', health.slots.reserved, reserve)
      slots.appendChild(reserve)
    }
    if (health.slots.waiting > 0) {
      var waiting = el('span', 'slots-waiting')
      repeat('slot slot-waiting', health.slots.waiting, waiting)
      slots.appendChild(waiting)
    }
    c.body.appendChild(slots)
    c.body.appendChild(el('div', 'slots-note', health.slots.note))
  }
  if (health.releaseLine !== null) c.body.appendChild(el('p', 'release', health.releaseLine))
  return c.node
}

/** Needs you: the counts line and the age matrix (Do now, Quick, Deep, not yours against how long each has waited). Nothing here opens a list; the frame answers nothing. */
function renderNeeds(needs: Board['needs']): HTMLElement {
  var c = card('needs-you', 'Needs you', needs.summary)
  if (needs.counts.length > 0) {
    var texts: string[] = []
    for (var i = 0; i < needs.counts.length; i++) texts.push((needs.counts[i] as Board['needs']['counts'][number]).text)
    c.body.appendChild(el('p', 'needs-counts', texts.join(' · ')))
  }
  if (needs.matrix !== null) {
    var heat = el('div', 'heat')
    var header = el('div', 'heat-row heat-head')
    header.appendChild(el('span', 'heat-name'))
    for (var a = 0; a < needs.matrix.ages.length; a++) header.appendChild(el('span', 'heat-cell heat-age', needs.matrix.ages[a] as string))
    heat.appendChild(header)
    for (var r = 0; r < needs.matrix.rows.length; r++) {
      var row = needs.matrix.rows[r] as NonNullable<Board['needs']['matrix']>['rows'][number]
      var line = el('div', 'heat-row')
      var name = el('span', 'heat-name heat-name-' + row.bucket, row.name + ' ')
      name.appendChild(el('span', 'heat-total', String(row.total)))
      line.appendChild(name)
      for (var k = 0; k < row.cells.length; k++) {
        var cell = row.cells[k] as NonNullable<Board['needs']['matrix']>['rows'][number]['cells'][number]
        line.appendChild(el('span', 'heat-cell heat-' + cell.tone, cell.n === 0 ? '·' : String(cell.n)))
      }
      heat.appendChild(line)
    }
    c.body.appendChild(heat)
  }
  return c.node
}

function track(kind: string, usedPct: number | null, tick: number | null, state: string): HTMLElement {
  var node = el('span', 'rw-track rw-track-' + kind)
  if (usedPct !== null) {
    var fill = el('span', 'rw-fill rw-' + state)
    fill.style.width = pct(usedPct)
    node.appendChild(fill)
  }
  if (tick !== null) {
    var mark = el('span', 'rw-tick')
    mark.style.left = pct(tick)
    node.appendChild(mark)
  }
  return node
}

function headroomOf(series: NonNullable<Frame['runway']> | null, name: string): Array<[number, number]> | null {
  if (series === null) return null
  for (var i = 0; i < series.accounts.length; i++) {
    var account = series.accounts[i] as NonNullable<Frame['runway']>['accounts'][number]
    if (account.label === name && account.series.length > 0) return account.series
  }
  return null
}

/** Runway: a row per account with the week over the 5 h window, each with a tick at the time gone, the week's percent and a login dot per machine; API keys in blue with dollars left. */
function renderRunway(runway: NonNullable<Board['runway']>, series: NonNullable<Frame['runway']> | null, asOfMs: number): HTMLElement {
  var c = card('runway', 'Runway', runway.head, undefined, runway.hot ? 'hot' : 'calm')
  var key = el('p', 'rw-key')
  key.appendChild(el('span', '', 'top week · bottom 5 h'))
  var timeGone = el('span', '')
  timeGone.appendChild(el('i', 'rw-key-tick'))
  timeGone.appendChild(document.createTextNode('time gone'))
  key.appendChild(timeGone)
  var login = el('span', '')
  login.appendChild(el('i', 'rw-dot rw-key-dot'))
  login.appendChild(document.createTextNode('login per machine'))
  key.appendChild(login)
  c.body.appendChild(key)
  var hasHeadroom = series !== null && series.accounts.length > 0
  for (var i = 0; i < runway.rows.length; i++) {
    var r = runway.rows[i] as NonNullable<Board['runway']>['rows'][number]
    var row = el('div', 'rw-row' + (r.kind === 'api' ? ' rw-row-api' : ''))
    row.appendChild(el('span', 'rw-name', r.name))
    var split = el('span', 'rw-split')
    if (r.kind === 'api') split.appendChild(track('allowance', r.weekPct, r.weekTick, 'api'))
    else {
      split.appendChild(track('7d', r.weekPct, r.weekTick, r.weekAhead ? 'ahead' : 'ok'))
      split.appendChild(track('5h', r.fivePct, r.fiveTick, r.fiveAhead ? 'ahead' : 'ok'))
    }
    row.appendChild(split)
    // #3876: a subscription row's 24 h headroom, joined to `frame.runway` by the board row's name (`buildFrame` labels each series with it); a row with no series keeps an empty slot so the columns line up.
    if (hasHeadroom) {
      var slot = el('span', 'rw-spark')
      var points = r.kind === 'api' ? null : headroomOf(series, r.name)
      if (points !== null) {
        var line = sparkCanvas('headroom', HEADROOM_WIDTH, HEADROOM_HEIGHT)
        slot.appendChild(line)
        drawHeadroom(line, points, asOfMs, SPARK_HEADROOM, SPARK_BORDER)
      }
      row.appendChild(slot)
    }
    row.appendChild(el('span', 'rw-pct', r.pctText))
    var dots = el('span', 'rw-dots')
    for (var d = 0; d < r.dots.length; d++) dots.appendChild(el('span', 'rw-dot' + (r.dots[d] === true ? '' : ' rw-dot-off')))
    row.appendChild(dots)
    c.body.appendChild(row)
  }
  return c.node
}

/** One number of the strip: a label, the big number, and the words after it. `hot` paints the number amber. */
function stat(id: string, label: string, num: string, of: string, hot: boolean): HTMLElement {
  var node = el('div', 'stat' + (hot ? ' stat-hot' : ''))
  node.setAttribute('data-stat', id)
  node.appendChild(el('span', 'stat-label', label))
  var line = el('div', 'stat-line')
  line.appendChild(el('span', 'stat-num', num))
  if (of !== '') line.appendChild(el('span', 'stat-of', of))
  node.appendChild(line)
  return node
}

/** The strip: threads busy of the total slots, how many wait on the owner, the days of work left, and the capacity margin before the weekly reset (amber when negative). A number the hub has not sent reads a dash. */
function renderStrip(board: Board): HTMLElement {
  var h = board.headline
  var strip = el('div', 'strip')
  strip.setAttribute('data-zone', 'strip')
  strip.appendChild(stat('threads', 'Threads busy', String(h.busy), 'of ' + h.total, false))
  strip.appendChild(stat('waiting', 'Waiting on you', String(h.waiting), h.waiting === 1 ? 'needs you' : 'need you', false))
  strip.appendChild(stat('work-left', 'Work left', h.daysLeft === null ? DASH : String(h.daysLeft), h.daysLeft === null ? '' : h.daysLeft === 1 ? 'day' : 'days', board.backlog.hot))
  strip.appendChild(stat('capacity', 'Capacity vs reset', h.capacity === null ? DASH : h.capacity.text, '', h.capacity !== null && h.capacity.negative))
  return strip
}

/** The bar and the normal tick of a Moving row: the fill is today as a multiple of the normal (up to 4 times), and the tick marks 1 times, a quarter of the way along. */
function movingTrack(bar: number, tone: string): HTMLElement {
  var track = el('span', 'mv-track')
  var fill = el('span', 'mv-fill mv-' + tone)
  fill.style.width = bar * 100 + '%'
  track.appendChild(fill)
  var tick = el('span', 'mv-tick')
  tick.style.left = '25%'
  track.appendChild(tick)
  return track
}

function movingRow(id: string, label: string, count: string, value: string, tone: string, bar: number | null, note: string, vs: string): HTMLElement {
  var row = el('div', 'mv-row')
  row.setAttribute('data-row', id)
  row.appendChild(el('span', 'mv-label', label))
  var line = el('div', 'mv-line')
  line.appendChild(el('span', 'mv-count', count))
  if (value !== '') line.appendChild(el('span', 'mv-value mv-' + tone, value))
  row.appendChild(line)
  if (bar !== null) row.appendChild(movingTrack(bar, tone))
  if (vs !== '') row.appendChild(el('span', 'mv-vs', vs))
  if (note !== '') row.appendChild(el('span', 'mv-note', note))
  return row
}

/** Moving, full width: PRs landed, stories closed and epics closed against the 14-day normal, each with a bar and a tick at the normal, then the first-try fix share and the reverts when the hub has scorecard data. */
function renderMoving(moving: Board['moving']): HTMLElement {
  var c = card('moving', 'Moving', 'against the 14-day normal')
  var rows = el('div', 'mv-rows')
  for (var i = 0; i < moving.rows.length; i++) {
    var r = moving.rows[i] as Board['moving']['rows'][number]
    rows.appendChild(movingRow(r.id, r.label, r.today === null ? DASH : String(r.today), r.arrow === '' ? r.value : r.arrow + ' ' + r.value, r.tone, r.bar, '', r.normal === null ? '' : 'normal ' + Number(r.normal.toFixed(1))))
  }
  var q = moving.quality
  if (q === null) {
    rows.appendChild(movingRow('fixed', 'Fixed 1st try', DASH, '', 'ink', 0, '', ''))
    rows.appendChild(movingRow('reverted', 'Reverted', DASH, '', 'ink', null, '', ''))
  } else {
    var points = q.fixPoints === null ? '' : (q.fixPoints > 0 ? '+' : '') + q.fixPoints + ' pts'
    rows.appendChild(movingRow('fixed', 'Fixed 1st try', q.fixed, points, q.tone, q.bar, '', 'normal ' + q.normal))
    rows.appendChild(movingRow('reverted', 'Reverted', String(q.reverted), '', q.reverted > 0 ? 'red' : 'ink', null, 'of ' + q.merged + ' merged \u00b7 normal ' + q.revertedNormal + ' of ' + q.mergedNormal, ''))
  }
  c.body.appendChild(rows)
  return c.node
}

/** A touch target in the control bar; a button with no action is dim and inert. */
function button(label: string, primary: boolean, action: string | null, scope: string): HTMLElement {
  var node = el('div', 'btn ' + (action === null ? 'btn-off' : primary ? 'btn-primary' : 'btn-on'))
  node.setAttribute('data-box', 'button-' + label.toLowerCase().replace(/\s+/g, '-'))
  node.textContent = label
  if (action !== null) {
    node.setAttribute('data-action', action)
    node.setAttribute('data-scope', scope)
  }
  return node
}

/** The control bar: the autostart state, then Pause, Resume, Review and Health check. Every control acts on one tap; Pause opens its confirm first. */
function renderControls(frame: Frame, ui: Ui | undefined): HTMLElement {
  var auto: Autostart | null = frame.autostart
  var zone = el('div', 'controls')
  zone.setAttribute('data-zone', 'controls')
  var total = auto === null ? null : auto.totalSince
  var machine = auto === null ? null : auto.machineSince
  var state: string
  var paused = auto === null ? [] : pausedMachines(frame, auto)
  if (auto === null) state = 'Autostart state not reported'
  else if (total !== null) state = 'Autostart paused on every machine since ' + utc(total)
  else if (paused.length > 0) state = 'Autostart paused on ' + paused.join(', ')
  else state = 'Autostart is running on every machine'
  var text = el('div', 'ctl-state')
  text.appendChild(el('span', 'ctl-line', state))
  if (frame.supply !== null && frame.supply !== undefined) text.appendChild(el('span', 'ctl-sub', frame.supply.startsToday.auto + ' auto · ' + frame.supply.startsToday.manual + ' manual starts today'))
  if (ui !== undefined && ui.notice !== null) text.appendChild(el('span', 'notice', ui.notice))
  zone.appendChild(text)
  var buttons = el('div', 'ctl-buttons')
  var running = auto !== null && total === null && machine === null
  buttons.appendChild(button('Pause', true, running ? 'pause' : null, 'all'))
  var resumable = auto !== null && (total !== null || machine !== null)
  buttons.appendChild(button('Resume', false, resumable ? 'resume' : null, total !== null || auto === null ? 'all' : auto.localEnvId))
  var reviewable = frame.home !== null && frame.home !== undefined && frame.home.needs.top.length > 0
  buttons.appendChild(button('Review', false, reviewable ? 'review' : null, ''))
  buttons.appendChild(button('Health check', false, frame.environments.length > 0 ? 'health' : null, ''))
  zone.appendChild(buttons)
  return zone
}

/** `Alpha since 08:20 UTC` for each machine whose own pause is set, in the order the frame lists its machines. The frame machine's time is `machineSince`, which the page overrides on an accepted pause. */
function pausedMachines(frame: Frame, auto: Autostart): string[] {
  var since: Record<string, string | null | undefined> = {}
  var reported = auto.machines === undefined ? {} : auto.machines
  for (var id in reported) since[id] = reported[id]
  since[auto.localEnvId] = auto.machineSince
  var out: string[] = []
  for (var i = 0; i < frame.environments.length; i++) {
    var env = frame.environments[i] as Environment
    var at = since[env.id]
    if (typeof at === 'string') out.push(env.label + ' since ' + utc(at))
  }
  if (typeof since[auto.localEnvId] === 'string' && frame.environments.every((e) => e.id !== auto.localEnvId)) out.unshift(auto.localEnvId + ' since ' + utc(since[auto.localEnvId] as string))
  return out
}

/** The Back control every opened view starts with: a 56 px target. */
export function backControl(): HTMLElement {
  var back = el('div', 'back', 'Back')
  back.setAttribute('data-action', 'back')
  return back
}

/** Replaces the root's children with the whole page. `staleSince` is `HH:MM` after a failed poll, or null. */
export function renderFrame(root: HTMLElement, frame: Frame, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui?: Ui): void {
  var board = el('div', 'board')
  var b = frame.board
  if (b === null || b === undefined) {
    board.appendChild(el('div', 'board-empty', "Waiting for the hub's environment read"))
  }
  root.innerHTML = ''
  root.appendChild(renderBand(frame, staleSince, nowMs, lastPollMs))
  if (b === null || b === undefined) root.appendChild(board)
  else {
    root.appendChild(renderStrip(b))
    var cols = el('div', 'cols')
    cols.setAttribute('data-zone', 'cols')
    var left = el('div', 'col col-left')
    left.appendChild(renderHealth(b.health, frame.environments))
    if (b.runway !== null) left.appendChild(renderRunway(b.runway, frame.runway === undefined ? null : frame.runway, Date.parse(frame.asOf)))
    var right = el('div', 'col col-right')
    right.appendChild(renderNeeds(b.needs))
    cols.appendChild(left)
    cols.appendChild(right)
    root.appendChild(cols)
    root.appendChild(renderMoving(b.moving))
  }
  root.appendChild(renderControls(frame, ui))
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
