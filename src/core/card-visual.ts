// reqts/needs-card-visual-audit.md: rubric V1 to V4, V6, V8 and V10 on the DOM record of one rendered Needs-you card. Pure; the browser test and the audit CLI build the record.
import { repeatsWords } from './card-headline.js'

type CardRole = 'headline' | 'header' | 'body' | 'recommendation' | 'button' | 'run-block' | 'other'

export interface CardElement {
  text: string
  role: CardRole
  box: { x: number; y: number; w: number; h: number }
  fontSize: number
  fontWeight: number
  color: string
  /** A button marked as Claude's pick. */
  recommended?: boolean
  /** A footer verb (Settle thread, Discuss in T3, Open issue) rather than an answer to the card's question. V6 skips it when it finds the first choice. */
  act?: boolean
}

/** One run of text as the browser drew it: a text node's line box. V10 compares these for text drawn on top of other text. */
interface CardInk {
  text: string
  box: CardElement['box']
}

/** The card's elements in DOM order, and the width of the viewport it rendered in. */
export interface CardDom {
  elements: CardElement[]
  viewport: { w: number }
  /** Every visible text run in the card, when the reader captured them. */
  ink?: CardInk[]
}

type VisualProblemId = 'V1' | 'V2' | 'V3' | 'V4' | 'V6' | 'V8' | 'V10'

export interface VisualProblem {
  id: VisualProblemId
  detail: string
}

/** Two elements whose tops differ by less than this many pixels sit on one visual row, and read left to right. */
const ROW_TOLERANCE = 8
/** V4: the headline's size, as a multiple of the median body size. */
const HEADLINE_RATIO = 1.15

const quote = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return `"${flat.length > 60 ? `${flat.slice(0, 57)}...` : flat}"`
}

const problem = (id: VisualProblemId, detail: string): VisualProblem => ({ id, detail })

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** True when `later` sits visually above or, on one row, left of `earlier`. An element wholly to the right of `earlier` is the next column, and reads after it wherever it sits vertically. */
const readsBefore = (later: CardElement, earlier: CardElement): boolean => {
  if (later.box.x >= earlier.box.x + earlier.box.w - ROW_TOLERANCE) return false
  const dy = later.box.y - earlier.box.y
  if (dy < -ROW_TOLERANCE) return true
  return Math.abs(dy) <= ROW_TOLERANCE && later.box.x < earlier.box.x - ROW_TOLERANCE
}

/** V1: the headline, recommendation and buttons read top to bottom and left to right in DOM order, and the headline comes first. */
function orderProblems(elements: CardElement[]): VisualProblem[] {
  const reading = elements.filter((e) => e.role === 'headline' || e.role === 'recommendation' || e.role === 'button')
  const headline = reading.find((e) => e.role === 'headline')
  if (headline === undefined) return [problem('V1', 'the card has no headline element')]
  const out: VisualProblem[] = []
  if (reading[0] !== headline) out.push(problem('V1', `the headline ${quote(headline.text)} is not the first element in the DOM`))
  const above = reading.find((e) => e !== headline && readsBefore(e, headline))
  if (above !== undefined) out.push(problem('V1', `${quote(above.text)} sits above the headline ${quote(headline.text)}`))
  reading.slice(1).forEach((e, i) => {
    const prev = reading[i]!
    if (readsBefore(e, prev)) out.push(problem('V1', `${quote(e.text)} follows ${quote(prev.text)} in the DOM but sits above or left of it`))
  })
  return out
}

/** V2: each body block has a header earlier in the DOM and no lower than the block. */
function headerProblems(elements: CardElement[]): VisualProblem[] {
  return elements.flatMap((e, i) => {
    if (e.role !== 'body') return []
    const headed = elements.slice(0, i).some((h) => h.role === 'header' && h.box.y <= e.box.y)
    return headed ? [] : [problem('V2', `the block ${quote(e.text)} has no header above it`)]
  })
}

/** V3: no two elements of 6 or more words share 60 percent of the shorter one's words. The crumb and the ask header (role `other`) repeat the row's repo and number by design, so they are not compared. */
function duplicateProblems(elements: CardElement[]): VisualProblem[] {
  const compared = elements.filter((e) => e.role !== 'other')
  const out: VisualProblem[] = []
  compared.forEach((a, i) => {
    for (const b of compared.slice(i + 1)) if (repeatsWords(pickBody(a, b), pickBody(b, a))) out.push(problem('V3', `${quote(a.text)} and ${quote(b.text)} share most of their words`))
  })
  return out
}

/**
 * The text of `e` that V3 compares against `other`. The owner picked "keep both" on the rec-vs-pick forks page (2026-12-27): the recommendation box names the action under the question, and the picked option keeps that action as its label by its button.
 * So against the recommendation, a picked option counts only its outcome lines, without its label and its CLAUDE'S PICK tag.
 */
const pickBody = (e: CardElement, other: CardElement): string =>
  e.role === 'button' && e.recommended === true && other.role === 'recommendation' ? e.text.split('\n').slice(1).filter((l) => l.trim() !== "CLAUDE'S PICK").join(' ') : e.text

/** V4: the headline is at least 1.15 times the median body size, or weight 600 or more over a body of weight 500 or less. */
function standOutProblems(elements: CardElement[]): VisualProblem[] {
  const headline = elements.find((e) => e.role === 'headline')
  const body = elements.filter((e) => e.role === 'body')
  if (headline === undefined || body.length === 0) return []
  const bigger = headline.fontSize >= HEADLINE_RATIO * median(body.map((e) => e.fontSize))
  const bolder = headline.fontWeight >= 600 && median(body.map((e) => e.fontWeight)) <= 500
  return bigger || bolder ? [] : [problem('V4', `the headline ${quote(headline.text)} (${headline.fontSize}px, weight ${headline.fontWeight}) is styled like the body`)]
}

/** V6: a recommendation element exists, and the first choice button (act buttons skipped) is the one marked recommended. */
function recommendationProblems(elements: CardElement[]): VisualProblem[] {
  const out: VisualProblem[] = []
  if (!elements.some((e) => e.role === 'recommendation')) out.push(problem('V6', 'the card has no recommendation element'))
  const first = elements.find((e) => e.role === 'button' && e.act !== true)
  if (first !== undefined && first.recommended !== true) out.push(problem('V6', `the first button ${quote(first.text)} is not the one marked as Claude's pick`))
  return out
}

const ABSOLUTE_CD = /^cd\s+["']?(\/|~|\$HOME\/)/
const CLONE_BLOCK = /^(\(|bash\s+-uo\s+pipefail)/
/** Commands that act on the machine or an account, never on the directory they run in. */
const CWD_FREE = new Set(['aws', 'brew', 'curl', 'defaults', 'docketship', 'echo', 'export', 'launchctl', 'op', 'open', 'printf', 'security', 'set', 'ssh', 'tailscale', 'tmutil'])
/** gh subcommands that need no repo checkout. */
const GH_CWD_FREE = new Set(['auth', 'api', 'gist', 'repo', 'secret', 'ssh-key'])
const HOME_PATH = /^["']?(\/|~\/|\$HOME\/)/

/** A token that names a file or folder relative to the shell's directory: it holds a slash, is not a URL, a placeholder, or an owner/repo after --repo. */
const relativePath = (token: string, previous: string | undefined): boolean =>
  token.includes('/') && !HOME_PATH.test(token) && !token.includes('://') && !token.startsWith('<') && previous !== '--repo' && previous !== '-R'

/** True when the line gives the same result from any directory. */
function cwdFree(line: string): boolean {
  const tokens = line.split(/\s+/).filter((t) => t !== '')
  const words = tokens.filter((t, i) => !(i === 0 && t === 'sudo') && !/^[A-Z_]+=/.test(t))
  if (words.some((t, i) => relativePath(t, words[i - 1]))) return false
  const [command, sub] = words
  if (command === undefined) return true
  if (command === 'gh') return GH_CWD_FREE.has(sub ?? '') || words.includes('--repo') || words.includes('-R')
  if (CWD_FREE.has(command)) return true
  return words.slice(1).some((t) => HOME_PATH.test(t))
}

/** V8: a run block works from any terminal. Each command line before the first absolute `cd` must give the same result in any directory, or the block opens with the clone block. */
function runProblems(elements: CardElement[]): VisualProblem[] {
  return elements.flatMap((e) => {
    if (e.role !== 'run-block') return []
    const lines = e.text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
    if (lines[0] !== undefined && CLONE_BLOCK.test(lines[0])) return []
    const anchor = lines.findIndex((l) => ABSOLUTE_CD.test(l))
    const before = anchor === -1 ? lines : lines.slice(0, anchor)
    const bad = before.find((l) => l.startsWith('cd') || !cwdFree(l))
    if (bad === undefined && (anchor !== -1 || lines.length > 0)) return []
    return [problem('V8', `the run block's line ${quote(bad ?? '')} depends on the directory the terminal opens in: start the block with \`cd\` to an absolute or ~/ path, or the clone block`)]
  })
}

/** V10: two text runs overlap when their boxes share at least this many pixels both ways; line boxes on adjacent lines share a sliver. */
const OVERLAP_PX = 4

const shared = (a: CardInk['box'], b: CardInk['box']): { w: number; h: number } => ({
  w: Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x),
  h: Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y),
})

/** V10: no element's box extends past the viewport, and no text run is drawn on top of another. */
function overflowProblems(dom: CardDom): VisualProblem[] {
  const past = dom.elements.flatMap((e) => (e.box.x < -0.5 || e.box.x + e.box.w > dom.viewport.w + 0.5 ? [problem('V10', `${quote(e.text)} extends past the ${dom.viewport.w}px viewport`)] : []))
  const ink = dom.ink ?? []
  const over = ink.flatMap((a, i) => ink.slice(i + 1).flatMap((b) => {
    const s = shared(a.box, b.box)
    return s.w >= OVERLAP_PX && s.h >= OVERLAP_PX ? [problem('V10', `${quote(a.text)} and ${quote(b.text)} are drawn on top of each other`)] : []
  }))
  return [...past, ...over]
}

/** Every rubric problem the DOM record shows; an empty list is a clean card. */
export function cardVisualProblems(dom: CardDom): VisualProblem[] {
  const { elements } = dom
  return [...orderProblems(elements), ...headerProblems(elements), ...duplicateProblems(elements), ...standOutProblems(elements), ...recommendationProblems(elements), ...runProblems(elements), ...overflowProblems(dom)]
}
