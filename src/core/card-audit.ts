// reqts/needs-card-visual-audit.md: grading of a card-audit snapshot. Pure: the CLI reads the run directory and passes the records in; this file turns them into per-card rubric results, totals and the report page.
import { z } from 'zod'
import { cardVisualProblems, type CardDom } from './card-visual.js'

const RUBRIC_IDS = ['V1', 'V2', 'V3', 'V4', 'V5', 'V6', 'V7', 'V8', 'V9', 'V10'] as const
type RubricId = (typeof RUBRIC_IDS)[number]
type RubricStatus = 'pass' | 'fail' | 'n/a'

interface RubricResult {
  id: RubricId
  status: RubricStatus
  details: string[]
}

/** A DOM record as `snapshot` writes it: the `CardDom`, plus the row key the card showed and the bucket tab it sat in. */
export const SnapshotDomSchema = z.object({
  viewport: z.object({ w: z.number() }),
  rowKey: z.string(),
  bucket: z.string(),
  elements: z.array(z.object({
    text: z.string(),
    role: z.enum(['headline', 'header', 'body', 'recommendation', 'button', 'run-block', 'other']),
    box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
    fontSize: z.number(),
    fontWeight: z.number(),
    color: z.string(),
    recommended: z.boolean().optional(),
    act: z.boolean().optional(),
  })),
  ink: z.array(z.object({ text: z.string(), box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }) })).optional(),
})
export type SnapshotDom = z.infer<typeof SnapshotDomSchema>

/** The slice of a hub row that V9 reads. */
export interface AuditRow {
  key?: string | undefined
  number?: number | null | undefined
  title?: string | undefined
}

const VisionItem = z.object({ pass: z.boolean(), reason: z.string() })
export const VisionReplySchema = z.object({ V4: VisionItem, V5: VisionItem, V7: VisionItem, worstLine: z.string().default(''), rewrite: z.string().default('') })
type VisionReply = z.infer<typeof VisionReplySchema>

/** The vision grader's outcome for one card: a validated reply, or the reason none was usable. */
export type VisionOutcome = { ok: true; reply: VisionReply } | { ok: false; reason: string }

export interface CardInput {
  /** Directory slug of the card inside the run. */
  slug: string
  /** Screenshot path relative to the run directory, for the report. */
  screenshot: string
  /** Base64 of the 390 px screenshot; null when the file is missing. */
  screenshotBase64: string | null
  doms: SnapshotDom[]
  row: AuditRow | null
  /** Absent when `--vision` was not given. */
  vision?: VisionOutcome
}

export interface CardReport {
  slug: string
  key: string
  bucket: string
  question: string
  screenshot: string
  screenshotBase64: string | null
  results: RubricResult[]
  fails: number
  worstLine?: string
  rewrite?: string
}

export interface AuditReport {
  runId: string
  /** Which page bundle drew the cards: `live` or `local:<dir>`. Absent for a run made before it was recorded. */
  bundle?: string
  cards: CardReport[]
  totals: Record<RubricId, { pass: number; fail: number; na: number }>
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim()
const quote = (text: string): string => {
  const t = flat(text)
  return `"${t.length > 60 ? `${t.slice(0, 57)}...` : t}"`
}

const SEND_BUTTON = /^send (output|result)$/i

/** V9: a card with a Run block or a Send output box names its issue (number and title), and the card sends to that row. Returns null when the card has neither. */
export function threadTargetProblems(dom: SnapshotDom, row: AuditRow | null): string[] | null {
  const sends = dom.elements.some((e) => e.role === 'run-block' || (e.role === 'button' && SEND_BUTTON.test(flat(e.text))))
  if (!sends) return null
  if (row === null) return ['the row JSON is missing, so the thread the output goes to cannot be named']
  const out: string[] = []
  const text = flat(dom.elements.map((e) => e.text).join(' ')).toLowerCase()
  if (row.number !== undefined && row.number !== null && !text.includes(`#${row.number}`)) out.push(`the card does not name issue #${row.number}`)
  const title = flat(row.title ?? '').toLowerCase()
  if (title !== '' && !text.includes(title)) out.push(`the card does not show the title ${quote(row.title ?? '')}`)
  if (row.key === undefined || row.key === '') out.push('the row has no key to send the output to')
  else if (dom.rowKey !== row.key) out.push(`the card was rendered for ${dom.rowKey}, not the row ${row.key}`)
  return out
}

/** V5, from the DOM: the card has a headline question and at least one answer button. */
function questionProblems(dom: SnapshotDom): string[] {
  const out: string[] = []
  if (!dom.elements.some((e) => e.role === 'headline')) out.push('the card has no question')
  if (!dom.elements.some((e) => e.role === 'button')) out.push('the card has no answer button')
  return out
}

const combine = (parts: Array<{ status: RubricStatus; details: string[] }>): { status: RubricStatus; details: string[] } => {
  const details = parts.flatMap((p) => p.details)
  const status: RubricStatus = parts.some((p) => p.status === 'fail') ? 'fail' : parts.some((p) => p.status === 'pass') ? 'pass' : 'n/a'
  return { status, details }
}

/** The graded rubric of one card. */
function gradeCard(card: CardInput): CardReport {
  const byId = new Map<RubricId, Array<{ status: RubricStatus; details: string[] }>>()
  const add = (id: RubricId, status: RubricStatus, details: string[]): void => {
    byId.set(id, [...(byId.get(id) ?? []), { status, details }])
  }
  for (const id of RUBRIC_IDS) byId.set(id, [])
  if (card.doms.length === 0) for (const id of ['V1', 'V2', 'V3', 'V4', 'V5', 'V6', 'V8', 'V9', 'V10'] as const) add(id, 'n/a', ['no DOM record'])
  const first = card.doms[0]
  for (const dom of card.doms) {
    const problems = cardVisualProblems(dom as CardDom)
    const tag = `${dom.viewport.w}px: `
    for (const id of ['V1', 'V2', 'V3', 'V4', 'V6', 'V8', 'V10'] as const) {
      const mine = problems.filter((p) => p.id === id)
      if (mine.length > 0) add(id, 'fail', mine.map((p) => `${tag}${p.detail}`))
      else if (id !== 'V8' || dom.elements.some((e) => e.role === 'run-block')) add(id, 'pass', [])
      else add(id, 'n/a', ['no Run block'])
    }
    const asked = questionProblems(dom)
    add('V5', asked.length > 0 ? 'fail' : 'pass', asked.map((d) => `${tag}${d}`))
    const thread = threadTargetProblems(dom, card.row)
    if (thread === null) add('V9', 'n/a', ['no Run block or Send output box'])
    else add('V9', thread.length > 0 ? 'fail' : 'pass', thread.map((d) => `${tag}${d}`))
  }
  const vision = card.vision
  let worstLine: string | undefined
  let rewrite: string | undefined
  for (const id of ['V4', 'V5', 'V7'] as const) {
    if (vision === undefined) {
      if (id === 'V7') add(id, 'n/a', ['needs --vision'])
    } else if (!vision.ok) add(id, 'n/a', [`vision: ${vision.reason}`])
    else add(id, vision.reply[id].pass ? 'pass' : 'fail', vision.reply[id].pass ? [] : [`vision: ${vision.reply[id].reason}`])
  }
  if (vision?.ok === true) {
    worstLine = vision.reply.worstLine
    rewrite = vision.reply.rewrite
  }
  const results = RUBRIC_IDS.map((id): RubricResult => {
    const merged = combine(byId.get(id) ?? [])
    return { id, status: merged.status, details: [...new Set(merged.details)] }
  })
  const headline = first?.elements.find((e) => e.role === 'headline')?.text ?? ''
  return {
    slug: card.slug,
    key: first?.rowKey ?? card.row?.key ?? card.slug,
    bucket: first?.bucket ?? '',
    question: flat(headline),
    screenshot: card.screenshot,
    screenshotBase64: card.screenshotBase64,
    results,
    fails: results.filter((r) => r.status === 'fail').length,
    ...(worstLine === undefined ? {} : { worstLine }),
    ...(rewrite === undefined ? {} : { rewrite }),
  }
}

/** The report of a run: every card graded, and the totals per rubric id. */
export function buildReport(runId: string, cards: CardInput[], bundle?: string): AuditReport {
  const graded = cards.map(gradeCard)
  const totals = Object.fromEntries(RUBRIC_IDS.map((id) => [id, { pass: 0, fail: 0, na: 0 }])) as AuditReport['totals']
  for (const card of graded) {
    for (const r of card.results) {
      const t = totals[r.id]
      if (r.status === 'pass') t.pass += 1
      else if (r.status === 'fail') t.fail += 1
      else t.na += 1
    }
  }
  return { runId, ...(bundle === undefined ? {} : { bundle }), cards: graded, totals }
}

/** Hands-on cards first, then by fail count, then by key. */
export function worstFirst(cards: CardReport[]): CardReport[] {
  const hands = (c: CardReport): number => (c.bucket.toLowerCase() === 'hands-on' ? 0 : 1)
  return [...cards].sort((a, b) => hands(a) - hands(b) || b.fails - a.fails || a.key.localeCompare(b.key))
}

/** The totals as the lines the CLI prints. */
export function totalsLines(report: AuditReport): string[] {
  return RUBRIC_IDS.map((id) => `${id}: ${report.totals[id].fail} fail, ${report.totals[id].pass} pass, ${report.totals[id].na} n/a`)
}

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const MARK: Record<RubricStatus, string> = { pass: 'PASS', fail: 'FAIL', 'n/a': 'N/A' }

const CSS = `:root{--bg:#fafaf8;--text:#1c1c1a;--muted:#5f5f5a;--line:#d9d9d2;--fail:#a4262c;--pass:#2d6a3e;--na:#7a7a72;--card:#fff}
@media (prefers-color-scheme: dark){:root{--bg:#161614;--text:#ecece6;--muted:#a3a39b;--line:#34342f;--fail:#ff8a8f;--pass:#7fcf96;--na:#8d8d85;--card:#1e1e1b}}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,sans-serif}
main{max-width:960px;margin:0 auto}h1{font-size:22px;margin:0 0 8px}p.lede{color:var(--muted);margin:0 0 16px}
table{border-collapse:collapse;width:100%;margin-bottom:24px}td,th{border-bottom:1px solid var(--line);padding:4px 8px;text-align:left}
article{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:16px}
article h2{font-size:16px;margin:0 0 4px;overflow-wrap:anywhere}img{max-width:100%;height:auto;border:1px solid var(--line);border-radius:4px}
ul{padding-left:0;list-style:none;margin:8px 0}li{margin:2px 0;overflow-wrap:anywhere}.fail{color:var(--fail);font-weight:600}.pass{color:var(--pass)}.na{color:var(--na)}
.meta{color:var(--muted);font-size:13px}blockquote{margin:8px 0;padding-left:10px;border-left:3px solid var(--line)}`

/** One self-contained page: totals, then each card worst first with its 390 px screenshot embedded. No external request. */
export function reportHtml(report: AuditReport): string {
  const rows = RUBRIC_IDS.map((id) => `<tr><th scope="row">${id}</th><td class="fail">${report.totals[id].fail}</td><td class="pass">${report.totals[id].pass}</td><td class="na">${report.totals[id].na}</td></tr>`).join('')
  const cards = worstFirst(report.cards).map((c) => {
    const items = c.results.map((r) => `<li><span class="${r.status === 'n/a' ? 'na' : r.status}">${MARK[r.status]}</span> ${r.id}${r.details.map((d) => `<div class="meta">${esc(d)}</div>`).join('')}</li>`).join('')
    const img = c.screenshotBase64 === null ? '<p class="meta">No 390 px screenshot.</p>' : `<img alt="Card ${esc(c.key)} at 390 px" src="data:image/png;base64,${c.screenshotBase64}">`
    const rewrite = c.rewrite === undefined || c.rewrite === '' ? '' : `<blockquote><div class="meta">Worst line: ${esc(c.worstLine ?? '')}</div><div>Rewrite: ${esc(c.rewrite)}</div></blockquote>`
    return `<article><h2>${esc(c.key)}</h2><div class="meta">${esc(c.bucket)} · ${c.fails} failing</div><p>${esc(c.question)}</p>${img}<ul>${items}</ul>${rewrite}</article>`
  }).join('')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Needs card audit ${esc(report.runId)}</title><style>${CSS}</style></head><body><main><h1>Needs card audit ${esc(report.runId)}</h1><p class="lede">Each Needs-you card was rendered at 390 px and 1280 px and graded against rubric V1 to V10. Hands-on cards come first, then the cards with the most failures. ${report.cards.length} cards.${report.bundle === undefined ? '' : ` Page bundle: ${esc(report.bundle)}.`}</p><table><thead><tr><th scope="col">Rubric</th><th scope="col">Fail</th><th scope="col">Pass</th><th scope="col">N/A</th></tr></thead><tbody>${rows}</tbody></table>${cards}</main></body></html>`
}

/** The vision request's instruction text. */
export const VISION_PROMPT = `You grade one Needs-you card, shown as a phone screenshot, with its plain-text rendering below. Answer with strict JSON only, no prose and no code fence:
{"V4":{"pass":boolean,"reason":string},"V5":{"pass":boolean,"reason":string},"V7":{"pass":boolean,"reason":string},"worstLine":string,"rewrite":string}
V4: the key line (the question) stands out from the body by size, weight or color.
V5: the card states the question, and the answers sit next to it as buttons.
V7: when the card asks the owner to do something, it names how: which button to press, or "open a terminal and paste this". No step is only implied. Pass when the card asks for no action.
reason quotes the text or names the screen region that decided it. worstLine is the single worst line on the card, quoted. rewrite is a one-line rewrite of that line.`

/** The first balanced `{...}` in `text` that parses as JSON: braces inside strings do not count, and a brace in the prose before the object is skipped. */
function firstJsonObject(text: string): unknown {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    for (let i = start; i < text.length; i += 1) {
      const c = text[i]
      if (inString) {
        if (c === '\\') i += 1
        else if (c === '"') inString = false
      } else if (c === '"') inString = true
      else if (c === '{') depth += 1
      else if (c === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(start, i + 1)) as unknown
          } catch {
            break
          }
        }
      }
    }
  }
  return undefined
}

/** Parses the model's text into a vision outcome; a reply with no JSON object, or one that does not match the schema, is `{ ok: false }` with the reason. */
export function parseVisionReply(text: string): VisionOutcome {
  const json = firstJsonObject(text)
  if (json === undefined) return { ok: false, reason: 'the reply held no JSON object' }
  const parsed = VisionReplySchema.safeParse(json)
  return parsed.success ? { ok: true, reply: parsed.data } : { ok: false, reason: `the reply did not match the schema: ${parsed.error.issues[0]?.path.join('.') ?? ''} ${parsed.error.issues[0]?.message ?? ''}`.trim() }
}
