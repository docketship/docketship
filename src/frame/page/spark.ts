// docketship#3876 (epic #3320): the canvas sparklines of the wall frame, drawn once per paint (no animation loop). A machine's activity is its 24 h series shrunk to at most
// 48 points, each the peak of its run; an account's headroom is its 24 h series on a fixed 0 to 100 scale. Both are a 2 px line over a 1 px baseline, and a null sample
// starts a new segment, so a machine that stopped reporting shows a gap. Restored from the file #3740 deleted (`3408a7e34^:src/frame/page/spark.ts`).
// Runs in the frame's Chrome 44 WebView: ES5 syntax and `var` only.
import type { Frame } from '../build-frame.js'

type Series = Frame['environments'][number]['series']

var DAY_MS = 24 * 3600000

/** The sparkline's points: `values` shrunk to at most `max` buckets (each the peak of its run), null where a whole run has no sample. */
function shrink(values: Array<number | null>, max: number): Array<number | null> {
  if (values.length <= max) return values.slice()
  var size = Math.ceil(values.length / max)
  var out: Array<number | null> = []
  for (var i = 0; i < values.length; i += size) {
    var peak: number | null = null
    for (var j = i; j < i + size && j < values.length; j++) {
      var v = values[j] as number | null
      if (v !== null && (peak === null || v > peak)) peak = v
    }
    out.push(peak)
  }
  return out
}

/** Clears `canvas` and draws its 1 px baseline; returns the 2D context, or null when the canvas has none (a test DOM, an old WebView). */
function baseline(canvas: HTMLCanvasElement, border: string): CanvasRenderingContext2D | null {
  var ctx = canvas.getContext('2d')
  if (ctx === null) return null
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.strokeStyle = border
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(0, canvas.height - 0.5)
  ctx.lineTo(canvas.width, canvas.height - 0.5)
  ctx.stroke()
  return ctx
}

/** Draws `values` as a line on `canvas`, scaled to the series' own peak (at least 1). */
function drawLine(canvas: HTMLCanvasElement, values: Array<number | null>, color: string, border: string): void {
  var ctx = baseline(canvas, border)
  if (ctx === null) return
  var width = canvas.width
  var height = canvas.height
  var top = 1
  for (var p = 0; p < values.length; p++) if ((values[p] as number | null) !== null && (values[p] as number) > top) top = values[p] as number
  var step = values.length > 1 ? width / (values.length - 1) : 0
  ctx.strokeStyle = color
  ctx.lineWidth = 2
  ctx.lineJoin = 'round'
  var open = false
  ctx.beginPath()
  for (var i = 0; i < values.length; i++) {
    var v = values[i] as number | null
    if (v === null) {
      open = false
      continue
    }
    var x = i * step
    var y = height - 3 - (v / top) * (height - 6)
    if (open) ctx.lineTo(x, y)
    else ctx.moveTo(x, y)
    open = true
  }
  ctx.stroke()
}

/** One machine's activity: its 24 h series, a peak per half hour. */
export function drawSpark(canvas: HTMLCanvasElement, series: Series, color: string, border: string): void {
  var values: Array<number | null> = []
  for (var i = 0; i < series.length; i++) values.push((series[i] as Series[number])[1])
  drawLine(canvas, shrink(values, 48), color, border)
}

/** An account's headroom as canvas coordinates over the last 24 hours ending at `asOfMs`: x from 0 to `width`, y from 0 (top) to `height`, a fixed 0 to 100 scale. The hub stores a point when a reading changes and again when it last held, so consecutive points join in a line; the last reading holds until `asOfMs`. */
function headroomPoints(series: ReadonlyArray<readonly [number, number]>, asOfMs: number, width: number, height: number): Array<[number, number]> {
  var from = asOfMs - DAY_MS
  var kept: Array<[number, number]> = []
  for (var p = 0; p < series.length; p++) {
    var point = series[p] as readonly [number, number]
    if (point[0] >= from && point[0] <= asOfMs) kept.push([point[0], point[1]])
  }
  if (kept.length === 0) return []
  var last = kept[kept.length - 1] as [number, number]
  if (last[0] < asOfMs) kept.push([asOfMs, last[1]])
  var out: Array<[number, number]> = []
  for (var k = 0; k < kept.length; k++) {
    var pt = kept[k] as [number, number]
    var pctLeft = Math.min(100, Math.max(0, pt[1]))
    out.push([((pt[0] - from) / DAY_MS) * width, height - 3 - (pctLeft / 100) * (height - 6)])
  }
  return out
}

/** One account's 7-day headroom over the last 24 hours, on a fixed 0 to 100 scale. */
export function drawHeadroom(canvas: HTMLCanvasElement, series: ReadonlyArray<readonly [number, number]>, asOfMs: number, color: string, border: string): void {
  var ctx = baseline(canvas, border)
  if (ctx === null) return
  var points = headroomPoints(series, asOfMs, canvas.width, canvas.height)
  if (points.length === 0) return
  ctx.strokeStyle = color
  ctx.lineWidth = 2
  ctx.lineJoin = 'round'
  ctx.beginPath()
  for (var i = 0; i < points.length; i++) {
    var pt = points[i] as [number, number]
    if (i === 0) ctx.moveTo(pt[0], pt[1])
    else ctx.lineTo(pt[0], pt[1])
  }
  ctx.stroke()
}
