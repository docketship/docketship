// reqts/frame-summary-screen.md: the views a tap opens over the board: the pause confirm, Review (one needs-you item with a QR of its T3 thread) and Check health.
// Each replaces the root's children under the status band and carries a Back control; src/frame/page/page.ts owns when each closes. Chrome 44: plain DOM and ES5 library calls only.
import type { Frame } from '../build-frame.js'
import { qrMatrix } from './qr.js'
import { backControl, el, renderBand, type NeedItem, type Ui } from './view.js'

/** Pixels the QR canvas aims for, quiet zone included. */
var QR_TARGET = 420
var QUIET_MODULES = 4

function frameOf(root: HTMLElement, frame: Frame, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui: Ui, panel: HTMLElement): void {
  root.innerHTML = ''
  root.appendChild(renderBand(frame, staleSince, nowMs, lastPollMs, ui, false))
  root.appendChild(panel)
}

function viewPanel(name: string, title: string): { panel: HTMLElement; head: HTMLElement } {
  var panel = el('div', 'threads view view-' + name)
  panel.setAttribute('data-view', name)
  var head = el('div', 'threads-head')
  head.appendChild(backControl())
  head.appendChild(el('span', 'threads-title', title))
  panel.appendChild(head)
  return { panel: panel, head: head }
}

function drawQr(canvas: HTMLCanvasElement, matrix: boolean[][]): void {
  var modules = matrix.length + 2 * QUIET_MODULES
  var scale = Math.max(1, Math.floor(QR_TARGET / modules))
  canvas.width = modules * scale
  canvas.height = modules * scale
  var ctx = canvas.getContext('2d')
  if (ctx === null) return
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#000000'
  for (var y = 0; y < matrix.length; y++) {
    var line = matrix[y] as boolean[]
    for (var x = 0; x < line.length; x++) if (line[x]) ctx.fillRect((x + QUIET_MODULES) * scale, (y + QUIET_MODULES) * scale, scale, scale)
  }
}

/** The pause confirm: the question the design words, a Pause now target and a Cancel, and "pause failed" after a failed attempt. `scope` is 'all' or an environment id. */
export function renderConfirm(root: HTMLElement, frame: Frame, scope: string, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui: Ui): boolean {
  var running = 0
  var name = 'all machines'
  var found = scope === 'all'
  for (var i = 0; i < frame.environments.length; i++) {
    var env = frame.environments[i] as Frame['environments'][number]
    if (scope === 'all' || env.id === scope) running += env.counts.working
    if (env.id === scope) {
      name = env.label
      found = true
    }
  }
  if (!found) return false
  // The board's Active count, so the question and the page behind it agree.
  if (scope === 'all' && frame.board !== null && frame.board !== undefined && frame.board.health.slots !== null) running = frame.board.health.slots.busy
  var view = viewPanel('confirm', 'Pause autostart')
  view.panel.appendChild(el('div', 'confirm-text', 'Pause autostart on ' + name + '? The ' + running + ' running threads keep going. No new thread starts until Resume.'))
  var buttons = el('div', 'confirm-buttons')
  var pause = el('div', 'btn btn-danger', 'Pause now')
  pause.setAttribute('data-action', 'confirm-pause')
  buttons.appendChild(pause)
  var cancel = el('div', 'btn btn-on', 'Cancel')
  cancel.setAttribute('data-action', 'back')
  buttons.appendChild(cancel)
  view.panel.appendChild(buttons)
  if (ui.notice !== null) view.panel.appendChild(el('div', 'confirm-notice tone-red', ui.notice))
  // The notice is drawn once, under the buttons, not again in the top bar.
  frameOf(root, frame, staleSince, nowMs, lastPollMs, { notice: null }, view.panel)
  return true
}

/** docketship#3325: one needs-you item full screen: its repo, its question and a QR of its T3 thread URL, so the answer happens on the phone. False when the home no longer lists the item. */
export function renderReview(root: HTMLElement, frame: Frame, index: number, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui: Ui): boolean {
  var item: NeedItem | null = frame.home !== null && frame.home !== undefined && index < frame.home.needs.top.length ? (frame.home.needs.top[index] as NeedItem) : null
  if (item === null) return false
  var view = viewPanel('review', 'Needs you ' + (index + 1) + ' of ' + (frame.home as NonNullable<Frame['home']>).needs.top.length)
  var body = el('div', 'qr-body')
  if (item.threadUrl !== null) {
    var canvas = document.createElement('canvas')
    canvas.className = 'qr-code'
    canvas.setAttribute('data-url', item.threadUrl)
    drawQr(canvas, qrMatrix(item.threadUrl))
    body.appendChild(canvas)
  }
  var facts = el('div', 'qr-facts')
  facts.appendChild(el('div', 'review-repo', item.repo))
  facts.appendChild(el('div', 'review-question', item.question))
  if (item.threadUrl === null) facts.appendChild(el('div', 'review-none', 'No T3 thread for this item yet'))
  else facts.appendChild(el('div', 'qr-url', 'Scan to answer in T3 on your phone'))
  body.appendChild(facts)
  view.panel.appendChild(body)
  frameOf(root, frame, staleSince, nowMs, lastPollMs, ui, view.panel)
  return true
}

/** What one machine's probe came back with: still waiting, no usable answer, or the hub's reading (`MachineProbe` in packages/hub/src/machine-service.ts). */
export type ProbeState = { kind: 'pending' } | { kind: 'failed' } | { kind: 'done'; reachable: boolean; lastSeenAgeS: number | null; t3: string | null }

/** "7 s ago", "3 m ago", "2 h ago". */
function seenAge(seconds: number): string {
  if (seconds < 60) return seconds + ' s ago'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' m ago'
  return Math.floor(seconds / 3600) + ' h ago'
}

/** The words after the machine's name on its Check health line. */
function healthWords(state: ProbeState | undefined): string {
  if (state === undefined || state.kind === 'pending') return 'checking'
  if (state.kind === 'failed') return 'no answer'
  var seen = state.lastSeenAgeS === null ? 'never seen' : 'last seen ' + seenAge(state.lastSeenAgeS)
  if (!state.reachable) return 'unreachable · ' + seen
  return 'reachable · ' + seen + (state.t3 === null ? '' : ' · T3 ' + state.t3)
}

/** docketship#3325: Check health, one line per machine the payload lists: its name, whether its agent answered the probe, when the hub last heard from it, and whether T3 answers. */
export function renderHealth(root: HTMLElement, frame: Frame, states: { [envId: string]: ProbeState }, staleSince: string | null, nowMs: number, lastPollMs: number | null, ui: Ui): boolean {
  var view = viewPanel('health', 'Health check')
  for (var i = 0; i < frame.environments.length; i++) {
    var env = frame.environments[i] as Frame['environments'][number]
    var state = states[env.id]
    var bad = state !== undefined && (state.kind === 'failed' || (state.kind === 'done' && (!state.reachable || state.t3 === 'error')))
    var line = el('div', 'health-line' + (bad ? ' health-bad' : ''))
    line.setAttribute('data-env-health', env.id)
    line.appendChild(el('span', 'health-name', env.label))
    line.appendChild(document.createTextNode(' ' + healthWords(state)))
    view.panel.appendChild(line)
  }
  frameOf(root, frame, staleSince, nowMs, lastPollMs, ui, view.panel)
  return true
}
