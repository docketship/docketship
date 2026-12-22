// docketship#3324 (epic #3320): the band at the top of the frame page. It reads the same three kinds as the approved mockup (`bandOf` in
// src/core/frame-layout-mockup.ts; tests/unit/frame-band.test.ts holds the two to the same answers over the three mockup fixtures):
//  stopped: no bridge heartbeat for 5 min, no reachable machine, or (page only) no good poll for 60 s
//  needs:   the home counts a needs-you card, or the frame lists a problem
//  healthy: otherwise
// Chrome 44 WebView: ES5 library methods only.
import type { Frame } from '../build-frame.js'

export interface Band {
  kind: 'healthy' | 'needs' | 'stopped'
  /** The word the band shows. */
  label: string
  /** The line beside the word; the header shows it for `stopped`, and what is held up otherwise. */
  sub: string
}

/** A bridge heartbeat older than this reads as Stopped. */
var STOPPED_AFTER_S = 5 * 60
/** FRAME-8 (#1722): a last good poll older than this reads as a page that lost its server. */
var POLL_STALE_MS = 60000

var pad2 = (n: number): string => (n < 10 ? '0' + n : String(n))

/** Local `HH:MM` of an epoch-millisecond time. */
export function hhmm(ms: number): string {
  var at = new Date(ms)
  return pad2(at.getHours()) + ':' + pad2(at.getMinutes())
}

/** `HH:MM UTC` of an ISO instant, as the mockup writes it. */
export function utc(iso: string): string {
  return iso.slice(11, 16) + ' UTC'
}

/** What waits on the owner: the queue's bars without the not-yours row, or the home's count while the hub has sent no board. */
export function ownCount(frame: Frame): number {
  var board = frame.board
  if (board === null || board === undefined) return frame.home === null || frame.home === undefined ? 0 : frame.home.needs.count
  var n = 0
  if (board.needs.matrix !== null) board.needs.matrix.rows.forEach((row) => { if (row.bucket !== 'others') n += row.total })
  return n
}

/** `nowMs` is the browser clock; `lastPollMs` is when the last good poll landed, or null before the first one. */
export function bandOf(frame: Frame, nowMs: number, lastPollMs: number | null): Band {
  var at = Date.parse(frame.health.bridgeAsOf)
  var ageS = isNaN(at) ? null : Math.max(0, Math.floor((nowMs - at) / 1000))
  var reachable = false
  for (var i = 0; i < frame.environments.length; i++) if ((frame.environments[i] as Frame['environments'][number]).reachable) reachable = true
  if (lastPollMs !== null && nowMs - lastPollMs > POLL_STALE_MS) return { kind: 'stopped', label: 'Stopped', sub: 'Page lost the frame server' }
  if (ageS === null || ageS > STOPPED_AFTER_S || !reachable) return { kind: 'stopped', label: 'Stopped', sub: 'Last heartbeat ' + utc(frame.health.bridgeAsOf) }
  var home = frame.home
  if (ownCount(frame) > 0 || frame.problems.length > 0) {
    return { kind: 'needs', label: 'Needs you', sub: (home !== null && home !== undefined && home.needs.summary) || 'Something waits on you' }
  }
  return { kind: 'healthy', label: 'Healthy and moving', sub: (home !== null && home !== undefined && home.health) || 'Every machine reports' }
}
