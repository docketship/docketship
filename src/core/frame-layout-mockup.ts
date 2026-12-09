/**
 * docketship#3323 (epic #3320): the frame layout mockup the owner approves before #3324 builds it. `frameLayoutHtml` turns one `frame-layout` scene
 * (a `/frame.json` body and 24 token numbers) into a static page at 1280x800: no script, no request, no clock. The wall frame's WebView is Chrome 44,
 * so the stylesheet holds no CSS Grid, `var()`, flex `gap` or `color-mix`; every colour is a hex constant computed here from the Ocean dark palette
 * (`src/page/theme-palettes.ts`) when the module loads. Accent standard A (the owner, 2026-11-12) gives each box a soft border in its bucket colour
 * and a light band behind its head row; no box takes a side bar. Every box (`data-box`) has at least 12 px of padding, so the 5 px floor holds.
 * No I/O: the render adapter loads the string into Chromium.
 */
import type { Frame } from '@docketship/contracts'
import { THEMES } from './theme-palettes.js'

type Environment = Frame['environments'][number]
type Home = NonNullable<Frame['home']>

/** The inputs of one mockup: the frame the hub would send, and 24 hourly token numbers (percent of the pooled 5 h headroom spent) the sparkline draws. */
interface LayoutInput {
  now: string
  frame: Frame
  tokenSeries: readonly number[]
}

// ---- colour -------------------------------------------------------------------------------------------------------------------------------

const toHex = (c: number): string => {
  const linear = Math.min(1, Math.max(0, c))
  const encoded = linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055
  return Math.round(Math.min(1, Math.max(0, encoded)) * 255).toString(16).padStart(2, '0')
}

/** `oklch(L C h)` (as `theme-palettes.ts` writes it) or `#rrggbb` to a lower-case `#rrggbb`; Chrome 44 reads no `oklch()`. */
export function oklchToHex(colour: string): string {
  if (/^#[0-9a-f]{6}$/i.test(colour)) return colour.toLowerCase()
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(colour)
  if (m === null) throw new Error(`cannot read colour "${colour}": expected oklch(L C h) or #rrggbb`)
  const [L, C, h] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180]
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3)
  const mm = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3)
  const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3)
  const r = 4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s
  const g = -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s
  const bl = -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s
  return `#${toHex(r)}${toHex(g)}${toHex(bl)}`
}

/** `t` of `over` on top of `under`, as hex: the constant that stands where the picker's CSS writes `color-mix(in srgb, over t%, under)`. */
function mix(over: string, under: string, t: number): string {
  const channel = (hex: string, at: number): number => parseInt(hex.slice(1 + at * 2, 3 + at * 2), 16)
  return `#${[0, 1, 2].map((i) => Math.round(channel(over, i) * t + channel(under, i) * (1 - t)).toString(16).padStart(2, '0')).join('')}`
}

const ocean = THEMES.find((t) => t.id === 'ocean')
if (ocean === undefined) throw new Error('theme-palettes.ts has no Ocean theme')
const dark = ocean.dark

/** The Ocean dark palette as hex, plus `raised` (the text colour at 5% over the canvas) for a box's fill. */
export const OCEAN = {
  canvas: oklchToHex(dark.canvas),
  surface: oklchToHex(dark.surface),
  text: oklchToHex(dark.text),
  textMuted: oklchToHex(dark.textMuted),
  border: oklchToHex(dark.border),
  accent: oklchToHex(dark.accent),
  accentForeground: oklchToHex(dark.accentForeground),
  error: oklchToHex(dark.error),
  raised: mix(oklchToHex(dark.text), oklchToHex(dark.canvas), 0.05),
}

/** The picker's fixed status colours (`src/page/styles.css`, dark). */
const STATUS = { ready: '#3fb97a', running: '#5b9bff', blocked: '#e0a33a', needsInput: '#b78cf2' }

/** One bucket colour per box: the soft border (27% over the canvas) and the head-row band (32%), as accent standard A sets. */
const BUCKETS = { ok: STATUS.ready, run: OCEAN.accent, warn: STATUS.blocked, bad: OCEAN.error, ask: STATUS.needsInput } as const
type Bucket = keyof typeof BUCKETS

// ---- the band -----------------------------------------------------------------------------------------------------------------------------

interface Band {
  kind: 'healthy' | 'needs' | 'stopped'
  label: string
  heartbeat: string
}

/** A heartbeat older than this reads as Stopped. */
const STOPPED_AFTER_S = 5 * 60

const ageText = (seconds: number): string => (seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h`)

/** Stopped: no heartbeat for 5 min, or no machine reachable. Needs you: the home counts a card, or the frame lists a problem. Otherwise healthy. */
export function bandOf(frame: Frame, now: Date): Band {
  const at = Date.parse(frame.health.bridgeAsOf)
  const ageS = Number.isNaN(at) ? null : Math.max(0, Math.floor((now.getTime() - at) / 1000))
  const heartbeat = ageS === null ? 'heartbeat unknown' : `heartbeat ${ageText(ageS)} ago`
  const noMachine = !frame.environments.some((e) => e.reachable)
  if (ageS === null || ageS > STOPPED_AFTER_S || noMachine) return { kind: 'stopped', label: 'Stopped', heartbeat }
  if ((frame.home?.needs.count ?? 0) > 0 || frame.problems.length > 0) return { kind: 'needs', label: 'Needs you', heartbeat }
  return { kind: 'healthy', label: 'Healthy and moving', heartbeat }
}

// ---- stylesheet ---------------------------------------------------------------------------------------------------------------------------

const BAND_BUCKET: Record<Band['kind'], Bucket> = { healthy: 'ok', needs: 'warn', stopped: 'bad' }

/** The stylesheet. Flex rows and floats only; borders on all four sides or none. */
export function frameLayoutCss(): string {
  const c = OCEAN
  const bucketRules = (Object.keys(BUCKETS) as Bucket[])
    .map((b) => `.b-${b}{border-color:${mix(BUCKETS[b], c.canvas, 0.27)}}.b-${b} .box-head{background:${mix(BUCKETS[b], c.canvas, 0.32)}}.b-${b} .dot{background:${BUCKETS[b]}}.b-${b}.band{background:${mix(BUCKETS[b], c.canvas, 0.2)}}`)
    .join('\n')
  return `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1280px;height:800px;overflow:hidden;background:${c.canvas};color:${c.text};font-family:-apple-system,"Helvetica Neue",Arial,sans-serif;font-size:16px;line-height:1.25}
body{padding:24px}
.row{display:flex;flex-direction:row;width:100%}
.col{display:flex;flex-direction:column}
.box{border:1px solid ${c.border};border-radius:8px;background:${c.raised};padding:12px 14px;overflow:hidden}
.box-head{display:flex;flex-direction:row;justify-content:space-between;align-items:center;margin:-12px -14px 10px -14px;padding:8px 14px;font-size:16px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
.box-head span{font-weight:400;text-transform:none;letter-spacing:0;color:${c.textMuted}}
${bucketRules}
.zone{flex:none}
.grow{flex:1 1 0}
.muted{color:${c.textMuted}}
.big{font-size:40px;font-weight:700;line-height:1}
.mid{font-size:20px;font-weight:700}
.dot{display:block;width:20px;height:20px;border-radius:4px;flex:none}
.band-main{display:flex;flex-direction:row;align-items:center;flex:none}
.band-label{font-size:40px;font-weight:700;line-height:1;margin-left:16px}
.band-sub{flex:1 1 0;font-size:20px;color:${c.textMuted};margin-left:32px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.band-beat{flex:none;font-size:20px;font-weight:700}
.machine{display:flex;flex-direction:row;align-items:center;margin-bottom:8px;background:${c.canvas}}
.machine:last-child{margin-bottom:0}
.m-id{width:250px;flex:none;padding-right:12px}
.m-name{display:block;font-size:20px;font-weight:700}
.m-note{display:block;font-size:14px;color:${c.textMuted};margin-top:2px}
.m-slots{flex:1 1 0;display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;padding-right:12px}
.slot{display:block;width:16px;height:16px;border-radius:3px;border:1px solid ${c.border};margin:2px 4px 2px 0}
.s-working{background:${STATUS.running};border-color:${STATUS.running}}
.s-waiting{background:${STATUS.needsInput};border-color:${STATUS.needsInput}}
.s-blocked{background:${STATUS.blocked};border-color:${STATUS.blocked}}
.s-failed{background:${c.error};border-color:${c.error}}
.s-stalled{background:${c.canvas};border-color:${c.error}}
.s-idle{background:${c.canvas}}
.m-spark{width:170px;flex:none;text-align:right}
.spark{display:block}
.pair{display:flex;flex-direction:row;flex:1 1 0}
.tile{flex:1 1 0;background:${c.canvas}}
.tile + .tile{margin-left:12px}
.track{height:10px;border-radius:5px;background:${c.border};margin:8px 0;overflow:hidden}
.fill{height:10px;border-radius:5px;background:${STATUS.ready}}
.needs-count{display:flex;flex-direction:row;align-items:baseline;margin-bottom:10px}
.needs-count .mid{margin-left:12px;font-weight:400;color:${c.textMuted}}
.item{background:${c.canvas};margin-bottom:8px}
.item:last-child{margin-bottom:0}
.item-title{display:block;font-size:16px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.item-repo{display:block;font-size:14px;color:${c.textMuted};margin-top:2px}
.acct{display:flex;flex-direction:row;align-items:center;margin-bottom:6px}
.acct-name{width:96px;flex:none;font-size:14px;color:${c.textMuted}}
.acct .track{flex:1 1 0;margin:0 10px 0 0}
.acct-pct{width:44px;flex:none;text-align:right;font-size:14px;font-weight:700}
.run-side{width:330px;flex:none;margin-left:20px}
.run-main{flex:1 1 0}
.controls{display:flex;flex-direction:row;align-items:center;justify-content:space-between;background:${c.raised}}
.ctl-state{font-size:18px}
.ctl-buttons{display:flex;flex-direction:row}
.btn{display:block;min-width:150px;padding:12px 20px;margin-left:12px;border:1px solid ${c.border};border-radius:8px;background:${c.canvas};color:${c.text};font-size:18px;font-weight:700;text-align:center}
.btn-on{background:${c.accent};border-color:${c.accent};color:${c.accentForeground}}
.btn-off{color:${c.textMuted}}
`.trim()
}

// ---- markup -------------------------------------------------------------------------------------------------------------------------------

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const utc = (iso: string): string => `${iso.slice(11, 16)} UTC`
/** The thread-slot order the frame uses: most urgent first. */
const STATE_ORDER = ['failed', 'stalled', 'waiting', 'blocked', 'working', 'idle'] as const

/** The sparkline's points: `values` shrunk to at most `max` buckets (each the peak of its run), null where a whole run has no sample. */
function shrink(values: readonly (number | null)[], max: number): (number | null)[] {
  if (values.length <= max) return [...values]
  const size = Math.ceil(values.length / max)
  const out: (number | null)[] = []
  for (let i = 0; i < values.length; i += size) {
    const run = values.slice(i, i + size).filter((v): v is number => v !== null)
    out.push(run.length === 0 ? null : Math.max(...run))
  }
  return out
}

/** An inline SVG line of `values`; a null starts a new segment, so a machine that stopped reporting shows a gap. */
function spark(kind: 'activity' | 'tokens', values: readonly (number | null)[], width: number, height: number, colour: string, ceiling?: number): string {
  const top = Math.max(ceiling ?? 0, ...values.map((v) => v ?? 0), 1)
  const step = values.length > 1 ? width / (values.length - 1) : 0
  const segments: string[][] = []
  let open: string[] | null = null
  values.forEach((v, i) => {
    if (v === null) {
      open = null
      return
    }
    if (open === null) {
      open = []
      segments.push(open)
    }
    open.push(`${(i * step).toFixed(1)},${(height - 3 - (v / top) * (height - 6)).toFixed(1)}`)
  })
  const lines = segments.map((p) => `<polyline points="${p.join(' ')}" fill="none" stroke="${colour}" stroke-width="2" stroke-linejoin="round"/>`).join('')
  return `<svg class="spark" data-spark="${kind}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><line x1="0" y1="${height - 1}" x2="${width}" y2="${height - 1}" stroke="${OCEAN.border}" stroke-width="1"/>${lines}</svg>`
}

function countsText(env: Environment): string {
  const parts = STATE_ORDER.filter((s) => s !== 'idle' && (env.counts[s] ?? 0) > 0).map((s) => `${env.counts[s]} ${s}`)
  return parts.length === 0 ? 'all idle' : parts.join(' · ')
}

function machinesZone(frame: Frame): string {
  const working = frame.environments.reduce((n, e) => n + (e.counts.working ?? 0), 0)
  const rows = frame.environments
    .map((env) => {
      const slots = STATE_ORDER.flatMap((state) => env.threads.filter((t) => t.state === state)).map((t) => `<span class="slot s-${t.state}"></span>`).join('')
      const note = env.reachable ? countsText(env) : 'not reporting'
      return `<div class="machine box" data-box="machine-${esc(env.id)}"><div class="m-id"><span class="m-name">${esc(env.label)}</span><span class="m-note">${esc(note)}</span></div><div class="m-slots">${slots}</div><div class="m-spark">${spark('activity', shrink(env.series.map(([, v]) => v), 48), 160, 40, env.reachable ? STATUS.running : OCEAN.error)}</div></div>`
    })
    .join('')
  const bucket: Bucket = frame.environments.some((e) => !e.reachable) ? 'warn' : 'run'
  return `<div class="zone box b-${bucket} col" style="width:724px;height:330px" data-zone="machines" data-box="machines"><div class="box-head">Machines<span>${working} working · 24 h activity</span></div>${rows}</div>`
}

function paceZone(frame: Frame): string {
  const { pace, supply, home } = frame
  const closed = pace?.closedToday ?? 0
  const target = pace?.target ?? 0
  const share = target > 0 ? Math.min(100, Math.round((closed / target) * 100)) : 0
  const paceTile = `<div class="tile box" data-box="pace"><div class="muted">Pace</div><div class="big">${closed}<span class="mid muted"> of ${target}</span></div><div class="track"><div class="fill" style="width:${share}%"></div></div><div>${esc(home?.pace || 'No pace line')}</div><div class="muted">median ${pace?.median7d ?? 0} a day</div></div>`
  const runway = supply?.runwayH === null || supply === null || supply === undefined ? 'no close rate yet' : `${supply.runwayH} h of runway`
  const backlogTile = `<div class="tile box" data-box="backlog"><div class="muted">Backlog</div><div class="big">${supply?.queue ?? 0}<span class="mid muted"> queued</span></div><div style="margin-top:12px">${esc(home?.backlog || 'No backlog line')}</div><div class="muted">${esc(runway)}${supply === null || supply === undefined ? '' : ` · ${supply.closesPerHour} an hour`}</div></div>`
  return `<div class="zone box b-ok col" style="width:560px;height:214px" data-zone="pace" data-box="pace-backlog"><div class="box-head">Pace and backlog<span>stories closed today</span></div><div class="pair">${paceTile}${backlogTile}</div></div>`
}

function needsZone(frame: Frame): string {
  const needs: Home['needs'] = frame.home?.needs ?? { count: 0, summary: '', top: [] }
  const items = needs.top.map((t) => `<div class="item box" data-box="need"><span class="item-title">${esc(t.title)}</span><span class="item-repo">${esc(t.repo)}</span></div>`).join('')
  const body = needs.count === 0 ? '<div class="mid muted">Nothing waits on you</div>' : `<div class="needs-count"><span class="big">${needs.count}</span><span class="mid">waiting on you</span></div>${items}`
  return `<div class="zone box b-${needs.count > 0 ? 'warn' : 'ok'} col" style="width:492px;height:330px;margin-left:16px" data-zone="needs" data-box="needs"><div class="box-head">Needs you<span>${esc(needs.summary)}</span></div>${body}</div>`
}

function runwayZone(frame: Frame, tokenSeries: readonly number[]): string {
  const tokens = frame.supply
  const accounts = (tokens?.accounts ?? [])
    .map((a) => `<div class="acct"><span class="acct-name">${esc(a.label)}</span><div class="track"><div class="fill" style="width:${a.leftPct ?? 0}%;background:${(a.leftPct ?? 0) < 20 ? OCEAN.error : (a.leftPct ?? 0) < 40 ? STATUS.blocked : STATUS.ready}"></div></div><span class="acct-pct">${a.leftPct === null ? '?' : `${a.leftPct}%`}</span></div>`)
    .join('')
  const lasts = tokens?.tokensLastTo === undefined || tokens.tokensLastTo === null ? 'burn unknown' : tokens.tokensLastTo === 'after reset' ? 'Tokens last past the next reset' : `Tokens run out at ${utc(tokens.tokensLastTo)}`
  const warn = tokens?.sevenDayWarning === true ? '<div style="color:' + OCEAN.error + ';font-weight:700;margin-top:4px">7 day window past 85%</div>' : ''
  const bucket: Bucket = tokens?.sevenDayWarning === true || (tokens?.tokensLastTo !== 'after reset' && tokens?.tokensLastTo !== null && tokens?.tokensLastTo !== undefined) ? 'warn' : 'run'
  return `<div class="zone box b-${bucket} col" style="width:656px;height:214px;margin-left:16px" data-zone="runway" data-box="runway"><div class="box-head">Runway<span>5 h headroom left</span></div><div class="row"><div class="run-main col">${accounts}<div style="margin-top:6px;font-weight:700">${esc(lasts)}</div><div class="muted">burn ${tokens?.burnPctPerH ?? '?'}% an hour</div>${warn}</div><div class="run-side"><div class="muted" style="margin-bottom:6px">Tokens spent, last 24 h</div>${spark('tokens', tokenSeries, 300, 80, STATUS.needsInput, 50)}</div></div></div>`
}

function controlsZone(frame: Frame): string {
  const paused = frame.autostart?.totalSince ?? null
  const state = paused === null ? 'Autostart is running on every machine' : `Autostart paused on every machine since ${utc(paused)}`
  const button = (label: string, on: boolean): string => `<span class="btn ${on ? 'btn-on' : 'btn-off'}" data-box="button-${label.toLowerCase().replace(/\s+/g, '-')}">${label}</span>`
  return `<div class="zone box controls" style="height:72px;margin-top:16px" data-zone="controls" data-box="controls"><span class="ctl-state">${esc(state)}</span><div class="ctl-buttons">${button('Pause', paused === null)}${button('Resume', paused !== null)}${button('Review', false)}${button('Health check', false)}</div></div>`
}

/** The whole page for one scene. */
export function frameLayoutHtml(scene: LayoutInput): string {
  const { frame } = scene
  const band = bandOf(frame, new Date(scene.now))
  const sub = band.kind === 'stopped' ? `Last heartbeat ${utc(frame.health.bridgeAsOf)}` : band.kind === 'needs' ? frame.home?.needs.summary || 'Something waits on you' : frame.home?.health || 'Every machine reports'
  const bandZone = `<div class="zone box band b-${BAND_BUCKET[band.kind]}" style="height:84px;display:flex;flex-direction:row;align-items:center" data-zone="band" data-box="band"><div class="band-main"><span class="dot"></span><span class="band-label">${esc(band.label)}</span></div><span class="band-sub">${esc(sub)}</span><span class="band-beat">${esc(band.heartbeat)}</span></div>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=1280"><title>Frame layout ${esc(band.label)}</title><style>${frameLayoutCss()}</style></head><body>${bandZone}<div class="row" style="margin-top:16px">${machinesZone(frame)}${needsZone(frame)}</div><div class="row" style="margin-top:16px">${paceZone(frame)}${runwayZone(frame, scene.tokenSeries)}</div>${controlsZone(frame)}</body></html>`
}
