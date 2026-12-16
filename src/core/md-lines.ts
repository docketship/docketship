// REGEX-241 (epic #237): the Markdown marks the parked, owner-run, owner-input and message-step readers look for on one line or inside one line of text. Each function is the string form of a
// pattern those readers used to hold, so `scripts/lint-regex.ts` finds no Markdown-syntax regex in them. Pure and import-free.

const isSpace = (c: string | undefined): boolean => c !== undefined && c.trim() === ''
const isWord = (c: string | undefined): boolean => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_')
const isTerminator = (c: string): boolean => c === '\r' || c === ' ' || c === ' '
const hasTerminator = (text: string): boolean => [...text].some(isTerminator)

/** True when `text` opens with `word` (any case) and a non-word character or the end follows. */
function startsWithWord(text: string, word: string): boolean {
  return text.slice(0, word.length).toLowerCase() === word.toLowerCase() && !isWord(text[word.length])
}

/** The text after a `-` or `*` bullet marker and the spaces behind it, or null when the line opens with no such marker. */
export function bulletBody(line: string): string | null {
  return (line[0] === '-' || line[0] === '*') && isSpace(line[1]) ? line.slice(1).trimStart() : null
}

/** The text of an indented bullet (one or more spaces or tabs, the marker, the spaces behind it), or null. */
function nestedBulletBody(line: string): string | null {
  const text = line.trimStart()
  return text.length === line.length ? null : bulletBody(text)
}

/** True for an indented bullet whose text opens with `Answer`, plain or bold: the owner's answer under a parked question or an owner input. */
export function isAnswerChild(line: string): boolean {
  const body = nestedBulletBody(line)
  return body !== null && startsWithWord(body.startsWith('**') ? body.slice(2) : body, 'answer')
}

/** The depth (1 to 6) and text of an ATX heading line (`## Parked`): the marks, a space or tab, then the text. Null for any other line. */
export function headingOf(line: string): { depth: number; text: string } | null {
  let depth = 0
  while (line[depth] === '#') depth++
  if (depth < 1 || depth > 6 || !isSpace(line[depth])) return null
  return { depth, text: line.slice(depth).trim() }
}

/** True when the line, once trimmed, is a level-2 heading whose text is `title` in any case. */
export const isH2Titled = (line: string, title: string): boolean => {
  const heading = headingOf(line.trim())
  return heading !== null && heading.depth === 2 && heading.text.toLowerCase() === title.toLowerCase()
}

/** The marks and language word of a line that opens a code fence (three or more backticks or tildes, then at most one word), or null. */
export function fenceOpen(line: string): { mark: string; lang: string } | null {
  const text = line.trim()
  const ch = text[0]
  if (ch !== '`' && ch !== '~') return null
  let marks = 0
  while (text[marks] === ch) marks++
  if (marks < 3) return null
  const lang = text.slice(marks).trimStart()
  return [...lang].every((c) => isWord(c) || c === '-') ? { mark: text.slice(0, marks), lang } : null
}

/** True when a line begins with three backticks or three tildes (after any spaces when `indented`). */
export const startsFence = (line: string, indented = false): boolean => {
  const text = indented ? line.trimStart() : line
  return text.startsWith('```') || text.startsWith('~~~')
}

/** True when the trimmed line is one HTML comment (`<!-- docketship:park id -->`). */
export const isCommentLine = (text: string): boolean => text.length >= 7 && text.startsWith('<!--') && text.endsWith('-->')

/** The text a bold or plain label line carries: a line label (`Run:`, `**When:**`, `- **Paste back**:`) from `names`, with the bullet and bold marks around it left off. */
export interface LabelLine { name: string; rest: string }

/**
 * The label a line opens with, or null. The line may start with a bullet and a bold mark; the label is one of `names` (any case), or `Why <word>` when `why`; a `:`, `:**` or `**:` follows.
 * `rest` is the text after the colon and its spaces, and a line that continues past a carriage return has no `rest`, as a pattern ending in `(.*)$` read it.
 */
export function labelLine(line: string, names: readonly string[], why = false): LabelLine | null {
  let text = line.trimStart()
  if ((text[0] === '-' || text[0] === '*') && isSpace(text[1])) text = text.slice(1).trimStart()
  if (text.startsWith('**')) text = text.slice(2)
  const lower = text.toLowerCase()
  const candidates = names.filter((n) => lower.startsWith(n.toLowerCase())).map((n) => text.slice(0, n.length))
  if (why && lower.startsWith('why ')) {
    let end = 4
    while (isWord(text[end])) end++
    if (end > 4) candidates.push(text.slice(0, end))
  }
  for (const name of candidates) {
    const after = text.slice(name.length)
    const colon = after.startsWith(':**') ? 3 : after.startsWith('**:') ? 3 : after.startsWith(':') ? 1 : 0
    if (colon === 0) continue
    const rest = after.slice(colon).trimStart()
    if (hasTerminator(rest)) continue
    return { name, rest }
  }
  return null
}

/** The code between a leading and a trailing backtick when the whole text is one code span, else null. */
export function wholeCodeSpan(text: string): string | null {
  if (text.length < 3 || !text.startsWith('`') || !text.endsWith('`')) return null
  const inner = text.slice(1, -1)
  return inner.includes('`') ? null : inner
}

/** The text without a leading `**` and a trailing `**`, and without backticks. */
export const withoutBoldAndTicks = (text: string): string => {
  let t = text.trim()
  if (t.startsWith('**')) t = t.slice(2)
  if (t.endsWith('**')) t = t.slice(0, -2)
  return t.replaceAll('`', '').trim()
}

/** One matched span of a text: `start` to `end` (exclusive), and the part the caller asked for. */
export interface Span { start: number; end: number; text: string }

/** Each `http://` or `https://` link of the text: the scheme, then characters other than whitespace, backticks, angle brackets, parentheses and square brackets, ending in a character that is no trailing punctuation. */
export function urlSpans(text: string): Span[] {
  const spans: Span[] = []
  const stops = new Set(['`', '<', '>', '(', ')', '[', ']'])
  const trailing = new Set(['.', ',', ';', ':', '!', '?'])
  let at = 0
  while (at < text.length) {
    const scheme = text.startsWith('https://', at) ? 8 : text.startsWith('http://', at) ? 7 : 0
    if (scheme === 0) { at++; continue }
    let end = at + scheme
    while (end < text.length && !isSpace(text[end]) && !stops.has(text[end]!)) end++
    let last = end
    while (last > at + scheme && trailing.has(text[last - 1]!)) last--
    if (last === at + scheme) { at++; continue }
    spans.push({ start: at, end: last, text: text.slice(at, last) })
    at = last
  }
  return spans
}

/** Each inline code span of the text (`` `x` ``): a backtick, characters that are no backtick, a backtick. With `single`, the span holds one line and at least one character. `text` is the code inside. */
export function codeSpans(text: string, single = false): Span[] {
  const spans: Span[] = []
  let pos = 0
  for (;;) {
    const open = text.indexOf('`', pos)
    const close = open === -1 ? -1 : text.indexOf('`', open + 1)
    if (close === -1) return spans
    const inner = text.slice(open + 1, close)
    if (single && (inner === '' || inner.includes('\n'))) { pos = open + 1; continue }
    spans.push({ start: open, end: close + 1, text: inner })
    pos = close + 1
  }
}

/** Each Markdown link `[label](target)` of the text. `target` is `text`. With `plain`, the target holds no parenthesis or whitespace and at least one character; without, it runs to the next `)` and an image `![label](target)` includes its `!`. */
export function linkSpans(text: string, plain = false): Span[] {
  const spans: Span[] = []
  let pos = 0
  for (;;) {
    const open = text.indexOf('[', pos)
    if (open === -1) return spans
    const close = text.indexOf(']', open + 1)
    if (close === -1) return spans
    let end = -1
    if (text[close + 1] === '(') {
      if (plain) {
        let at = close + 2
        while (at < text.length && !isSpace(text[at]) && text[at] !== '(' && text[at] !== ')') at++
        if (at > close + 2 && text[at] === ')') end = at
      } else end = text.indexOf(')', close + 2)
    }
    if (end === -1) { pos = open + 1; continue }
    const start = !plain && open > pos && text[open - 1] === '!' ? open - 1 : open
    spans.push({ start, end: end + 1, text: text.slice(close + 2, end) })
    pos = end + 1
  }
}

/** The text with each span replaced by `fill`. */
export function replaceSpans(text: string, spans: readonly Span[], fill: string): string {
  let out = ''
  let at = 0
  for (const span of spans) {
    out += text.slice(at, span.start) + fill
    at = span.end
  }
  return out + text.slice(at)
}

/** The text with each triple-backtick block (a fence and what it holds, up to the next triple backtick) replaced by `fill`. An unclosed fence stays. */
export function withoutTripleFences(text: string, fill: string): string {
  let out = ''
  let at = 0
  for (;;) {
    const open = text.indexOf('```', at)
    const close = open === -1 ? -1 : text.indexOf('```', open + 3)
    if (close === -1) return out + text.slice(at)
    out += text.slice(at, open) + fill
    at = close + 3
  }
}
