// FRAME-4 (#1470), docketship#3324: the poll loop's one step. A good poll renders the payload; a failed poll keeps the last payload on screen
// and adds "stale since HH:MM" (the time the last good payload was built) until the next good poll clears it. A good poll whose
// `asOf` repeats the previous poll's `asOf` STALE_AFTER_REPEATS times in a row marks the page stale the same way (#1568): the
// server keeps answering 200 with its last frame while the bridge is down. The rule compares `asOf` with itself, never with a clock.
import type { Frame } from '../build-frame.js'
import { environmentIdOf } from '../environment-id.js'
import { renderConfirm, renderHealth, renderReview, type ProbeState } from './overlays.js'
import { hhmm, renderFrame, renderNoData, renderTokenMissing, type Ui } from './view.js'

/** With no tap for this long, an opened view gives way to the overview. */
var RETURN_MS = 60000
/** A Review QR closes sooner, since a phone scans it within seconds. */
var QR_MS = 30000

/** What a tap opened over the overview; null is the overview itself. */
type View = { kind: 'confirm'; scope: string } | { kind: 'review'; index: number } | { kind: 'health' }

interface FramePageOptions {
  root: HTMLElement
  fetchJson: () => Promise<unknown>
  /** The browser's clock; src/frame/page/ is browser code and reads it through `window`, not the Clock port. */
  now: () => Date
  /** FRAME-16 (#1730): sends a JSON body to the frame listener and resolves with the HTTP status (and, for a probe, the parsed answer); rejects when the listener cannot be reached. */
  postJson?: (path: string, body: unknown) => Promise<{ status: number; body?: unknown }>
  /** Reloads the page; called once when a good poll's `bundle` differs from the first poll's, so a rebuilt frame server reaches an open page. */
  reload?: () => void
}

interface FramePage {
  /** Fetches once and renders; resolves, never rejects. */
  poll(): Promise<void>
  /** FRAME-15 (#1729): redraws the last payload against the browser clock, so "updated N s ago" and the heartbeat age between polls. */
  repaint(): void
}

/** Consecutive polls that repeat the previous poll's `asOf` before the page reads as stale. */
var STALE_AFTER_REPEATS = 3

function isFrame(body: unknown): body is Frame {
  return typeof body === 'object' && body !== null && 'environments' in body && Array.isArray(body.environments) && 'incidents' in body && Array.isArray(body.incidents) && 'asOf' in body && typeof body.asOf === 'string' && 'health' in body && typeof body.health === 'object' && body.health !== null && 'bridgeAsOf' in body.health && typeof body.health.bridgeAsOf === 'string'
}

export function createFramePage(opts: FramePageOptions): FramePage {
  var now = opts.now
  var lastGood: Frame | null = null
  var firstFailureAt: number | null = null
  /** FRAME-8 (#1722): when the last good poll landed; the band reads Stopped once it is over 60 s old. */
  var lastGoodAt: number | null = null
  var shownStale: string | null = null
  var repeats = 0
  var view: View | null = null
  var timer: number | null = null
  var ui: Ui = { notice: null }
  /** FRAME-16 (#1730): a pause or resume the listener accepted, held until a payload newer than `asOf` carries the bridge's own state. */
  var accepted: { asOf: string; machine?: string | null; total?: string | null } | null = null
  /** docketship#3325: each machine's Check health answer, by environment id; reset by each new check, and a late answer from an older check is dropped. */
  var probes: { [envId: string]: ProbeState } = {}
  var probeRun = 0
  /** The `bundle` of the first good poll that carried one; a later different id means the server now serves other code. */
  var firstBundle: string | null = null
  var reloading = false

  /** The payload as the page shows it: an accepted pause is applied until a newer payload carries the bridge's own state. */
  function shown(frame: Frame): Frame {
    var copy: Record<string, unknown> = {}
    for (var key in frame) copy[key] = (frame as unknown as Record<string, unknown>)[key]
    if (frame.autostart !== null && accepted !== null && accepted.asOf === frame.asOf) {
      copy.autostart = {
        localEnvId: frame.autostart.localEnvId,
        machineSince: accepted.machine !== undefined ? accepted.machine : frame.autostart.machineSince,
        totalSince: accepted.total !== undefined ? accepted.total : frame.autostart.totalSince,
      }
    }
    return copy as unknown as Frame
  }

  function drawView(frame: Frame, at: number): boolean {
    if (view === null) return false
    switch (view.kind) {
      case 'review': return renderReview(opts.root, frame, view.index, shownStale, at, lastGoodAt, ui)
      case 'health': return renderHealth(opts.root, frame, probes, shownStale, at, lastGoodAt, ui)
      default: return renderConfirm(opts.root, frame, view.scope, shownStale, at, lastGoodAt, ui)
    }
  }

  function paint(): void {
    if (lastGood === null) return
    var frame = shown(lastGood)
    var at = now().getTime()
    if (view !== null && !drawView(frame, at)) view = null
    if (view === null) {
      disarm()
      renderFrame(opts.root, frame, shownStale, at, lastGoodAt, ui)
    }
  }
  function disarm(): void {
    if (timer !== null) window.clearTimeout(timer)
    timer = null
  }
  function arm(ms: number): void {
    disarm()
    timer = window.setTimeout(() => {
      timer = null
      view = null
      ui.notice = null
      paint()
    }, ms)
  }

  /** Posts a pause or resume; the browser sends the kiosk cookie (#3322). A 2xx updates the page at once; anything else, or no answer, shows "pause failed" / "resume failed" and changes nothing. */
  function send(scope: string, paused: boolean): void {
    var post = opts.postJson
    var fail = (): void => {
      ui.notice = (paused ? 'pause' : 'resume') + ' failed'
      paint()
    }
    if (post === undefined || lastGood === null) return fail()
    var sentOn: Frame = lastGood
    post('/autostart', { scope: scope, paused: paused }).then((res) => {
      if (res.status < 200 || res.status > 299) return fail()
      var since = paused ? now().toISOString() : null
      var next: { asOf: string; machine?: string | null; total?: string | null } = accepted !== null && accepted.asOf === sentOn.asOf ? accepted : { asOf: sentOn.asOf }
      ui.notice = null
      if (scope === 'all') next.total = since
      else if (sentOn.autostart === null || scope === sentOn.autostart.localEnvId) next.machine = since
      else ui.notice = labelOf(sentOn, scope) + (paused ? ' paused' : ' resumed') // #3325: the payload carries no pause state for another machine, so the bar says what was sent.
      accepted = next
      view = null
      disarm()
      paint()
    }, fail)
  }

  function labelOf(frame: Frame, envId: string): string {
    for (var i = 0; i < frame.environments.length; i++) if ((frame.environments[i] as Frame['environments'][number]).id === envId) return (frame.environments[i] as Frame['environments'][number]).label
    return envId
  }

  /** The full name the hub knows a machine by, from the board; the environment id while the hub has sent no board. */
  function machineOf(frame: Frame, envId: string): string {
    var machines = frame.board === null || frame.board === undefined ? [] : frame.board.health.machines.filter((m) => environmentIdOf(m.machine) === envId)
    var first = machines[0]
    return first === undefined ? envId : first.machine
  }

  /** docketship#3325: asks the frame server to probe every machine the payload lists; the Check health view redraws as each answer lands. */
  function checkHealth(): void {
    var post = opts.postJson
    var frame = lastGood
    if (post === undefined || frame === null) return
    var postProbe = post
    var asked: Frame = frame
    var run = ++probeRun
    probes = {}
    frame.environments.forEach((env) => {
      probes[env.id] = { kind: 'pending' }
      var settle = (state: ProbeState): void => {
        if (run !== probeRun) return
        probes[env.id] = state
        if (view !== null && view.kind === 'health') paint()
      }
      postProbe('/api/machines/' + machineOf(asked, env.id) + ':probe', {}).then((res) => {
        var body = res.body
        if (res.status < 200 || res.status > 299 || typeof body !== 'object' || body === null || !('reachable' in body) || typeof body.reachable !== 'boolean') return settle({ kind: 'failed' })
        var age = 'lastSeenAgeS' in body && typeof body.lastSeenAgeS === 'number' ? body.lastSeenAgeS : null
        var t3 = 't3' in body && typeof body.t3 === 'string' ? body.t3 : null
        settle({ kind: 'done', reachable: body.reachable, lastSeenAgeS: age, t3: t3 })
      }, () => settle({ kind: 'failed' }))
    })
  }

  function open(next: View): void {
    view = next
    arm(next.kind === 'review' ? QR_MS : RETURN_MS)
    paint()
  }

  // One click listener on the root, which outlives every repaint. Every control acts on one tap (a long press on Android is text selection, so the page has no hold): the nearest
  // data-action above the target decides. Pause opens its confirm; `confirm-pause` in the confirm sends the pause. Any tap while a view is open restarts its timer.
  opts.root.addEventListener('click', (event) => {
    var node = event.target as HTMLElement | null
    var action: string | null = null
    var scope: string | null = null
    while (node !== null && node !== opts.root && action === null) {
      action = node.getAttribute('data-action')
      if (action !== null) scope = node.getAttribute('data-scope')
      node = node.parentElement
    }
    if (action === null) return
    ui.notice = null
    if (action === 'pause' && scope !== null) open({ kind: 'confirm', scope: scope })
    else if (action === 'confirm-pause' && view !== null && view.kind === 'confirm') send(view.scope, true)
    else if (action === 'resume' && scope !== null) send(scope, false)
    else if (action === 'review') open({ kind: 'review', index: 0 })
    else if (action === 'health') {
      checkHealth()
      open({ kind: 'health' })
    } else if (action === 'back') {
      view = null
      disarm()
      paint()
    }
  })

  /** `HH:MM` of `frame.asOf`; the browser clock when `asOf` does not parse. */
  function builtAtOf(frame: Frame): string {
    var builtAt = Date.parse(frame.asOf)
    return hhmm(isNaN(builtAt) ? now().getTime() : builtAt)
  }

  return {
    repaint: paint,
    poll: () =>
      opts
        .fetchJson()
        .then((body) => {
          if (!isFrame(body)) throw new Error('frame.json has no environments array')
          var bundle = typeof body.bundle === 'string' ? body.bundle : null
          if (bundle !== null && firstBundle === null) firstBundle = bundle
          if (bundle !== null && bundle !== firstBundle && opts.reload !== undefined && !reloading) {
            reloading = true
            opts.reload()
            return
          }
          repeats = lastGood !== null && lastGood.asOf === body.asOf ? repeats + 1 : 0
          lastGood = body
          lastGoodAt = now().getTime()
          firstFailureAt = null
          shownStale = repeats >= STALE_AFTER_REPEATS ? builtAtOf(body) : null
          paint()
        })
        .catch((error: unknown) => {
          // #3399: a 401 never clears by retrying; the screen names the fix in place of a stale frame.
          if (typeof error === 'object' && error !== null && 'status' in error && error.status === 401) {
            renderTokenMissing(opts.root)
            return
          }
          if (lastGood !== null) {
            shownStale = builtAtOf(lastGood)
            paint()
            return
          }
          if (firstFailureAt === null) firstFailureAt = now().getTime()
          renderNoData(opts.root, hhmm(firstFailureAt))
        }),
  }
}
