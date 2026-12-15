// docketship#224: one canonicalizer for the markdown a thread wraps around the markers the card reads. A thread writes `Claude recommends:` as `**Claude recommends:**`, a backticked
// `Options:`, a `\## Parked` heading or a `**(A)**` option token; each reader used to carry its own pattern per form. These helpers strip the wrapper so the reader sees the bare marker. Pure.

/** A code fence line: its contents are code, never a marker. */
const FENCE = /^\s*(?:`{3,}|~{3,})/
/** The structural markers a line may open with, once unwrapped: a bullet or blockquote before one of these is part of the marker line, not a list item. */
const MARKER = /^(?:#{1,6}\s+Parked\b|WAITING ON\b|Options?\s*:|Claude(?:'|’)s (?:default|recommendation|pick)\s*:|Claude recommends\b|Recommend(?:ation|ed)\s*:|Default\s*:|[A-Za-z]+-only\s*:)/i
/** The label words an inline wrapper may surround. */
const LABEL = String.raw`(?:Options?|Claude recommends|Claude(?:'|’)s (?:default|recommendation|pick)|Recommend(?:ation|ed)|Default|WAITING ON [A-Za-z]+|[A-Za-z]+-only)`
/** An option token: `(a)`, `a)`, `A.`, `1)`, `1.`. */
const CHOICE = String.raw`\(?[A-Za-z0-9]{1,2}[.)]`

const WHOLE_LINE: readonly RegExp[] = [/^`([^`]+)`$/, /^\*\*([^*]+)\*\*$/, /^__([^_]+)__$/, /^\*([^*\s][^*]*)\*$/, /^_([^_\s][^_]*)_$/]

/** The text with the wrapper around its first character run removed: `` `x` ``, `**x**`, `__x__` and `*x*` leave `x`. The same text when no wrapper surrounds it. */
function unwrapWhole(text: string): string {
  for (const re of WHOLE_LINE) {
    const m = re.exec(text)
    if (m !== null) return m[1]!
  }
  return text
}

/** A backslash before punctuation or before the first letter of a marker word (`\##`, `\(a\)`, `\WAITING`). Text elsewhere keeps its backslashes. */
const unescapeMarker = (text: string): string => text.replace(/\\([^\w\s])/g, '$1').replace(/^\\(?=[A-Za-z])/, '')

/** The text with a wrapper around a leading label removed: `**Claude recommends:** x` and `**Claude recommends**: x` leave `Claude recommends: x`. */
function unwrapLeadLabel(text: string): string {
  const m = /^(?:`([^`]{1,48})`|\*\*([^*]{1,48})\*\*|__([^_]{1,48})__)(\s*:)?(\s|$)/.exec(text)
  if (m === null) return text
  const inner = (m[1] ?? m[2] ?? m[3])!.trim()
  const colon = m[4] === undefined ? '' : ':'
  if (!inner.endsWith(':') && colon === '') return text
  return `${inner.replace(/:$/, '')}:${m[5] === '' ? '' : ' '}${text.slice(m[0].length)}`.trimEnd()
}

/**
 * One line of thread text without the markdown around its marker: a blockquote `> `, a whole-line backtick or bold, a backslash escape, a bold or backticked leading label
 * (`**Claude recommends:**`, `` `WAITING ON OWNER:` ``) and, when a marker follows, the list bullet in front of it. A code fence line and a line with no wrapper come back as they were.
 */
export function unwrapMarkerLine(line: string): string {
  if (FENCE.test(line)) return line
  let t = line.trim().replace(/^(?:>\s*)+/, '')
  t = unescapeMarker(t)
  for (let i = 0; i < 3; i++) {
    const next = unwrapWhole(t).trim()
    if (next === t) break
    t = next
  }
  t = unwrapLeadLabel(t)
  const bare = t.replace(/^[-*]\s+/, '')
  return bare !== t && MARKER.test(unwrapLeadLabel(bare)) ? unwrapLeadLabel(bare) : t
}

/** An option prefix without the wrapper around it: `` `(a)` keep three `` leaves `(a) keep three`, `**(A)** keep three` leaves `(A) keep three`, `` `1)` keep three `` leaves `1) keep three`. */
export function unwrapChoiceToken(raw: string): string {
  const t = unescapeMarker(raw.trimStart())
  const m = new RegExp(String.raw`^(?:\x60(${CHOICE})\x60|\*\*(${CHOICE})\*\*|__(${CHOICE})__|\*(${CHOICE})\*)(?=\s)`).exec(t)
  return m === null ? t : `${(m[1] ?? m[2] ?? m[3] ?? m[4])!}${t.slice(m[0].length)}`
}

/** The text with each label or option token that a wrapper surrounds written bare, anywhere in the text: `` `Options:` (a) x `` leaves `Options: (a) x`. Fenced code stays as it was. */
export function unwrapInlineMarkers(text: string): string {
  const parts = text.split(/(^[ \t]*(?:`{3,}|~{3,})[\s\S]*?^[ \t]*(?:`{3,}|~{3,})[ \t]*$)/m)
  return parts.map((part, i) => (i % 2 === 1 ? part : unwrapInline(part))).join('')
}

function unwrapInline(text: string): string {
  const label = new RegExp(String.raw`(?:\x60(${LABEL}:?)\x60|\*\*(${LABEL}:?)\*\*|__(${LABEL}:?)__)(\s*:)?`, 'gi')
  const choice = new RegExp(String.raw`(?:\x60(${CHOICE})\x60|\*\*(${CHOICE})\*\*|__(${CHOICE})__)(?=\s)`, 'g')
  return text
    .replace(new RegExp(String.raw`\\(?=${LABEL})`, 'gi'), '')
    .replace(/\\([()#])/g, '$1')
    .replace(label, (_w, a: string | undefined, b: string | undefined, c: string | undefined, colon: string | undefined) => {
      const name = (a ?? b ?? c)!
      return name.endsWith(':') || colon === undefined || colon === '' ? name : `${name}:`
    })
    .replace(choice, (_w, a: string | undefined, b: string | undefined, c: string | undefined) => (a ?? b ?? c)!)
}
