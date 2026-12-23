// reqts/needs-card-visual-audit.md: rubric V1 to V4, V6, V8 and V10 on the DOM record of one rendered Needs-you card. Pure; the browser test and the audit CLI build the record.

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
}

/** The card's elements in DOM order, and the width of the viewport it rendered in. */
export interface CardDom {
  elements: CardElement[]
  viewport: { w: number }
}

type VisualProblemId = 'V1' | 'V2' | 'V3' | 'V4' | 'V6' | 'V8' | 'V10'

export interface VisualProblem {
  id: VisualProblemId
  detail: string
}

/** Two elements whose tops differ by less than this many pixels sit on one visual row, and read left to right. */
const ROW_TOLERANCE = 8
/** V3: an element needs this many words before it is compared. */
const MIN_WORDS = 6
/** V3: the share of the shorter element's words found in the other. */
const SHARED_SHARE = 0.6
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

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w !== ''))

/** V3: no two elements of 6 or more words share 60 percent of the shorter one's words. The crumb and the ask header (role `other`) repeat the row's repo and number by design, so they are not compared. */
function duplicateProblems(elements: CardElement[]): VisualProblem[] {
  const long = elements.filter((e) => e.role !== 'other').map((e) => ({ e, words: wordsOf(e.text) })).filter((x) => x.words.size >= MIN_WORDS)
  const out: VisualProblem[] = []
  long.forEach((a, i) => {
    for (const b of long.slice(i + 1)) {
      const shared = [...a.words].filter((w) => b.words.has(w)).length
      if (shared / Math.min(a.words.size, b.words.size) >= SHARED_SHARE) out.push(problem('V3', `${quote(a.e.text)} and ${quote(b.e.text)} share most of their words`))
    }
  })
  return out
}

/** V4: the headline is at least 1.15 times the median body size, or weight 600 or more over a body of weight 500 or less. */
function standOutProblems(elements: CardElement[]): VisualProblem[] {
  const headline = elements.find((e) => e.role === 'headline')
  const body = elements.filter((e) => e.role === 'body')
  if (headline === undefined || body.length === 0) return []
  const bigger = headline.fontSize >= HEADLINE_RATIO * median(body.map((e) => e.fontSize))
  const bolder = headline.fontWeight >= 600 && median(body.map((e) => e.fontWeight)) <= 500
  return bigger || bolder ? [] : [problem('V4', `the headline ${quote(headline.text)} (${headline.fontSize}px, weight ${headline.fontWeight}) is styled like the body`)]
}

/** V6: a recommendation element exists, and the first button is the one marked recommended. */
function recommendationProblems(elements: CardElement[]): VisualProblem[] {
  const out: VisualProblem[] = []
  if (!elements.some((e) => e.role === 'recommendation')) out.push(problem('V6', 'the card has no recommendation element'))
  const first = elements.find((e) => e.role === 'button')
  if (first !== undefined && first.recommended !== true) out.push(problem('V6', `the first button ${quote(first.text)} is not the one marked as Claude's pick`))
  return out
}

const ABSOLUTE_CD = /^cd\s+["']?(\/|~|\$HOME\/)/
const CLONE_BLOCK = /^(\(|bash\s+-uo\s+pipefail)/

/** V8: a run block's first non-comment line goes to an absolute or home path, or is the clone block. */
function runProblems(elements: CardElement[]): VisualProblem[] {
  return elements.flatMap((e) => {
    if (e.role !== 'run-block') return []
    const first = e.text.split('\n').map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('#'))
    if (first !== undefined && (ABSOLUTE_CD.test(first) || CLONE_BLOCK.test(first))) return []
    return [problem('V8', `the run block's first line is ${quote(first ?? '')}: it must be \`cd\` to an absolute or ~/ path, or the clone block`)]
  })
}

/** V10: no element's box extends past the viewport. */
function overflowProblems(dom: CardDom): VisualProblem[] {
  return dom.elements.flatMap((e) => (e.box.x < -0.5 || e.box.x + e.box.w > dom.viewport.w + 0.5 ? [problem('V10', `${quote(e.text)} extends past the ${dom.viewport.w}px viewport`)] : []))
}

/** Every rubric problem the DOM record shows; an empty list is a clean card. */
export function cardVisualProblems(dom: CardDom): VisualProblem[] {
  const { elements } = dom
  return [...orderProblems(elements), ...headerProblems(elements), ...duplicateProblems(elements), ...standOutProblems(elements), ...recommendationProblems(elements), ...runProblems(elements), ...overflowProblems(dom)]
}
