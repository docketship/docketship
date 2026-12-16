// REGEX-244 (epic #237): the prose readers for what a thread wrote as `Claude recommends ...` and `Options: (a) ...; (b) ...`. A thread now sends the same facts as a `docketship:questions` payload
// (`src/core/recommendation-payload.ts`); these readers stay for the messages and issue bodies written before it, and `scripts/lint-regex-baseline.json` allowlists this file (corpus: tests/unit/regex-corpus/legacy-recommendation.test.ts).
// docketship#3656: a thread parks its question as one bullet: the question, its context, `Options: (a) ...; (b) ...` and `Claude's default: (b), because ...`.
// docketship#3780: a thread also writes the options unlettered (`Options: x; y; or z.`), with `Claude recommends ...` and `Default Claude takes if nobody answers: ...`.
// This splits that bullet into the parts the card draws, so the card asks one sentence, lists the options as choices and shows the thread's own pick.
// docketship#224: the options also arrive as numbered (`1) ...; 2) ...`), as one line each (`(a) ...`, `1. ...`, a markdown bullet) and in markdown wrappers; `canonical` rewrites each form into the lettered one-line form below.
import { startsFence, withoutTripleFences } from './md-lines.ts'
import { unwrapChoiceToken, unwrapInlineMarkers, unwrapMarkerLine } from './prose-normalize.ts'

/** One option of a parked bullet: `label` is the clause before its first comma or parenthesis (the whole text when unlettered), `text` is the whole option. */
export interface ParkedOption { letter: string; label: string; text: string }

/** A parked bullet taken apart. `recommended` is the letter the thread named as its default, `reason` the fact it gave for it.
 *  `stated` is a `Claude recommends ...` sentence from the context, which names no option letter. `fallback` is what the thread does when nobody answers. */
export interface ParkedQuestion { question: string; context: string; options: ParkedOption[]; recommended: string | null; reason: string | null; stated: string | null; fallback: string | null }

const OPTIONS_AT_ALL = /\bOptions?:\s*/gi
const LETTERED = /^(?:\(a\)|a\)|1[.)])\s/i
const DEFAULT_AT = /\bClaude(?:'|’)s (?:default|recommendation|pick):\s*(?:\(([a-z0-9])\)|([a-z0-9])(?=\s*[,:.]|\s+because\b|\s*$))\s*[,:.]?\s*(?:because\s+)?/i
const FALLBACK_AT = /\bDefault(?:\s+Claude\s+takes)?\s+if\s+(?:nobody|no one|unanswered)(?:\s+answers)?\s*:\s*/i
const OPTION_SPLIT = /;\s*(?=(?:\([b-z]\)|[b-z]\)|\d{1,2}[.)])\s)/i
const PLAIN_SPLIT = /;\s*(?:or\s+)?/
// docketship#210: a line after the options that states the thread's own pick (`Claude recommends (b): ...`, `Claude's recommendation: ...`, `Recommendation: ...`, `Default: ...`) is not part of the last option.
const TRAILING_PICK = /(?:[.;\n]\s*)(?:Claude(?:'|’)s recommendation|Claude recommends|Recommendation|Recommended|Default)\b(?:\s*\(([a-z0-9])\))?\s*:\s*(?:\(([a-z0-9])\)\s*[,:.]?\s*)?(?:because\s+)?/i
const STATED_OPEN = 'claude recommends'
const isWordChar = (c: string | undefined): boolean => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_')

/** The `Claude recommends ...` sentence of a text: from the words to the first `.`, `?` or `!` that a space or the end follows. `index` is where it starts in the text, `text` is the sentence. Null when none. */
function statedSentence(text: string): { index: number; text: string } | null {
  const lower = text.toLowerCase()
  for (let at = lower.indexOf(STATED_OPEN); at !== -1; at = lower.indexOf(STATED_OPEN, at + 1)) {
    const end = at + STATED_OPEN.length
    if (isWordChar(text[at - 1]) || isWordChar(text[end])) continue
    for (let stop = end; stop < text.length; stop++) {
      const c = text[stop]
      if ((c === '.' || c === '?' || c === '!') && (stop + 1 === text.length || text[stop + 1]!.trim() === '')) return { index: at, text: text.slice(at, stop + 1) }
    }
    return null
  }
  return null
}

const trimEnd = (text: string): string => text.trim().replace(/[.;\s]+$/, '')

const INLINE_REC = /^(?:Claude(?:'|’)s (?:recommendation|default|pick)|Claude recommends)\s*:\s*/i
const QUESTION_FOR = /\bQuestion(?:\s+for\s+[^:.\n]+)?:\s*([^?\n]+\?)/i
const DEFAULT_SENTENCE = /\bClaude(?:'|’)s (?:default|recommendation|pick):\s*([^\n]+?[.?!])(?=\s|$)/i
const capFirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

/** The letter an option marker stands for: `a`, `B` and `1` are the first, second and first option's letters `a`, `b`, `a`. */
const letterOf = (marker: string): string => (/^\d+$/.test(marker) ? String.fromCharCode(96 + Number(marker)) : marker.toLowerCase())

/** The text of one option without its `(a) ` prefix (or inline `Claude's recommendation:` tag), and the short label a button can carry. The prefix may be `(a)`, `(A)`, `a)`, `1)` or `1.`. */
function optionOf(raw: string): (ParkedOption & { inlinePick?: boolean }) | null {
  const m = /^(?:\(([a-z])\)|([a-z])\)|(\d{1,2})[.)])\s+([\s\S]+)$/i.exec(unwrapChoiceToken(raw.trim()))
  if (m === null) return null
  const inlinePick = INLINE_REC.test(m[4]!.trim())
  const text = trimEnd(m[4]!.trim().replace(INLINE_REC, ''))
  const label = trimEnd(text.split(/\s*\(|,\s+/)[0] ?? text)
  return label === '' ? null : { letter: letterOf((m[1] ?? m[2] ?? m[3])!), label, text, ...(inlinePick ? { inlinePick: true } : {}) }
}

/** docketship#211 (#3384): a multi-line parked bullet ending with `Question (for <owner>): <A>, or <B>?` and an optional `Claude's default: ...` sentence. */
function parseQuestionFor(text: string): ParkedQuestion | null {
  const qAt = QUESTION_FOR.exec(text)
  if (qAt === null || qAt[1] === undefined) return null
  const question = capFirst(qAt[1].trim())
  const withoutFence = withoutTripleFences(`${text.slice(0, qAt.index)} ${text.slice(qAt.index + qAt[0].length)}`, ' ').replace(/\s+/g, ' ').trim()
  const def = DEFAULT_SENTENCE.exec(withoutFence)
  const stated = def?.[1]?.trim() ?? statedSentence(withoutFence)?.text.trim() ?? null
  const context = (def === null ? withoutFence : `${withoutFence.slice(0, def.index)} ${withoutFence.slice(def.index + def[0].length)}`).replace(/^[a-z]+(?:[- ][a-z]+)?\.\s+/i, '').replace(/\s*Starting query[^.]*:\s*$/i, '').replace(/\s+/g, ' ').trim()
  const fork = /^([^?,]{4,120}?),\s+or\s+([^?]{4,120})\?$/.exec(question)
  if (fork === null) return null
  const branches = [trimEnd(capFirst(fork[1]!.trim())), trimEnd(capFirst(fork[2]!.trim()))]
  const options: ParkedOption[] = branches.map((b, i) => ({ letter: String.fromCharCode(97 + i), label: b.length <= 72 ? b : (trimEnd(b.split(/\s*\(/)[0] ?? b) || b), text: b }))
  let recommended: string | null = null
  if (stated !== null) {
    const lowerStated = stated.toLowerCase()
    const hit = options.find((o) => {
      const verb = o.label.split(/\s+/)[0]?.toLowerCase() ?? ''
      return verb.length >= 3 && new RegExp(`\\b${verb}s?\\b`).test(lowerStated)
    })
    if (hit !== undefined) recommended = hit.letter
  }
  const reason = recommended !== null && stated !== null ? trimEnd(stated) : null
  return { question, context, options, recommended, reason, stated: recommended === null ? stated : null, fallback: null }
}

/** A list item line: a markdown bullet, or an option marker (`(a)`, `A)`, `1.`, `1)`) at the start. */
const ITEM = /^(?:[-*]\s+|\(?[A-Za-z]\)\s+|\(?\d{1,2}[.)]\s+)(.+)$/
/** A labelled line (`Options:`, `Claude recommends:`, `Default: ...`), which is no option though a bullet may carry it. */
const LABELLED = /^(?:Options?|Claude(?:'|’)s (?:default|recommendation|pick)|Claude recommends|Recommend(?:ation|ed)|Default(?:\s+Claude\s+takes)?)\b/i

/** docketship#235: a list line whose marker is a letter (`(a)`, `A)`), as against a number (`1.`) or a bullet. */
const LETTER_MARKER = /^\(?[A-Za-z]\)\s+/
/** docketship#235: a line that labels the list under it as choices. */
const CHOICE_HEADER = /\b(?:options?|choices?):\s*$/i
/** docketship#235: a line that labels the list under it as procedure or evidence, which no choice button stands for. */
const PROCEDURE_HEADER = /\b(?:steps?|instructions?|commands?|evidence|notes?)\b[^?\n]*:\s*$/i

/**
 * docketship#224, #235: the bullet text in the one-line form the parser reads. A run of two or more option lines (markdown bullets, `(a)` lines, `1.` lines) under a question becomes
 * `<question> Options: (a) x; (b) y. <the lines after the list>`; the wrapper around `Options:`, `Claude recommends:` and the option tokens comes off. Text with no such run (a fenced query, a one-line bullet) keeps its lines.
 * A run is a set of choices when the line before it says `Options:` or `Choices:`; when every line carries a letter marker and the line before it does not label steps or evidence; or when
 * the line before it is a question. A numbered or bulleted run under `Steps once you have both:` or a plain sentence is procedure, and the text keeps its lines.
 */
function canonical(raw: string): string {
  const text = unwrapInlineMarkers(raw)
  if (!text.includes('\n')) return text
  const lines = text.split('\n')
  let fenced = false
  const items = lines.map((line) => {
    if (startsFence(line, true)) { fenced = !fenced; return null }
    if (fenced) return null
    const unwrapped = unwrapChoiceToken(unwrapMarkerLine(line.replace(/^\s*(?:>\s*)+/, '')).trim())
    const m = ITEM.exec(unwrapped)
    return m === null || LABELLED.test(m[1]!) ? null : { text: m[1]!.trim(), lettered: LETTER_MARKER.test(unwrapped) }
  })
  const joinLines = (part: string[]): string => part.map((l) => unwrapMarkerLine(l.replace(/^\s*(?:>\s*)+/, ''))).filter((l) => l !== '').join(' ')
  for (let from = 0; from < items.length; ) {
    const start = items.findIndex((item, i) => i >= from && item !== null && items[i + 1] !== null && items[i + 1] !== undefined)
    if (start === -1) break
    let end = start
    while (items[end] !== null && items[end] !== undefined) end++
    const before = lines.slice(0, start).map((l) => unwrapMarkerLine(l.replace(/^\s*(?:>\s*)+/, ''))).filter((l) => l !== '')
    const prev = before.at(-1) ?? ''
    const run = items.slice(start, end) as Array<{ text: string; lettered: boolean }>
    const choices = CHOICE_HEADER.test(prev) || (run.every((item) => item.lettered) && !PROCEDURE_HEADER.test(prev)) || (prev.endsWith('?') && !prev.endsWith(':'))
    if (!choices) { from = end; continue }
    const listed = run.map((item) => trimEnd(item.text.replace(/^(?:\(?[A-Za-z]\)|\d{1,2}[.)])\s+/, '')))
    const lead = joinLines(lines.slice(0, start))
    const trailer = joinLines(lines.slice(end))
    const header = /\bOptions?:\s*$/i.test(lead) ? lead : `${lead} Options:`
    return `${header} ${listed.map((o, i) => `(${String.fromCharCode(97 + i)}) ${o}`).join('; ')}.${trailer === '' ? '' : ` ${trailer}`}`
  }
  return text
}

/** An unlettered option is its own label: a clause such as `set up key pair, security group, ...` has no shorter name to cut it to. */
const plainOptions = (listed: string): ParkedOption[] =>
  listed.split(PLAIN_SPLIT).map(trimEnd).filter((text) => text !== '').map((text, i) => ({ letter: String.fromCharCode(97 + i), label: text, text }))

/** docketship#270: the `Options:` that opens the list. A bullet may quote a Done-when item that says "an `Options:` list with `(a)` and `(b)`" before its own list, so the first `Options:` that a lettered marker follows wins; with none, the first `Options:` (the unlettered form). */
function optionsAt(text: string): { index: number; end: number } | null {
  const all = [...text.matchAll(OPTIONS_AT_ALL)].map((m) => ({ index: m.index, end: m.index + m[0].length }))
  return all.find((m) => LETTERED.test(text.slice(m.end))) ?? all[0] ?? null
}

/** The parts of a parked bullet that lists at least two options after a question sentence (lettered `(a)`, separated by semicolons, or a `Question for ...: <A>, or <B>?` fork); null for any other text. */
export function legacyParkedQuestion(raw: string): ParkedQuestion | null {
  const text = canonical(raw)
  const open = optionsAt(text)
  if (open === null || open.index <= 0) return parseQuestionFor(text)
  const lead = text.slice(0, open.index).trim()
  const rest = text.slice(open.end)
  const fallbackAt = FALLBACK_AT.exec(rest)
  const body = fallbackAt === null ? rest : rest.slice(0, fallbackAt.index)
  const fallback = fallbackAt === null ? '' : trimEnd(rest.slice(fallbackAt.index + fallbackAt[0].length))
  const lettered = LETTERED.test(rest)
  const def = lettered ? DEFAULT_AT.exec(body) : null
  const pick = def === null ? TRAILING_PICK.exec(body) : null
  const listed = def !== null ? body.slice(0, def.index) : pick !== null ? body.slice(0, pick.index) : body
  const parsed = lettered ? listed.split(OPTION_SPLIT).map(optionOf).filter((o): o is ParkedOption & { inlinePick?: boolean } => o !== null) : plainOptions(listed).map((o) => ({ ...o, inlinePick: false }))
  const inlineLetter = parsed.find((o) => o.inlinePick === true)?.letter
  const options: ParkedOption[] = parsed.map(({ letter, label, text: t }) => ({ letter, label, text: t }))
  if (options.length < 2) return null
  const end = lead.search(/\?(?:\s|$)/)
  const question = end < 0 ? lead : lead.slice(0, end + 1)
  if (question === '') return null
  const after = lead.slice(question.length).trim()
  const said = statedSentence(after)
  const context = said === null ? after : `${after.slice(0, said.index)} ${after.slice(said.index + said.text.length)}`.trim().replace(/\s+/g, ' ')
  const named = def !== null ? (def[1] ?? def[2]) : pick !== null ? (pick[1] ?? pick[2]) : inlineLetter
  const namedLetter = named === undefined ? undefined : letterOf(named)
  const inlineText = inlineLetter === undefined ? '' : (options.find((o) => o.letter === inlineLetter)?.text ?? '')
  const reason = def !== null ? trimEnd(body.slice(def.index + def[0].length)) : pick !== null ? trimEnd(body.slice(pick.index + pick[0].length)) : inlineText
  const recommended = namedLetter !== undefined && options.some((o) => o.letter === namedLetter) ? namedLetter : null
  // A trailing pick that names no option letter is a statement of the thread's pick, when the context holds none.
  const stated = said !== null ? said.text.trim() : pick !== null && recommended === null && reason !== '' ? trimEnd(body.slice(pick.index).trim().replace(/^[.;\n]\s*/, '')) : null
  return { question, context, options, recommended, reason: reason === '' || recommended === null ? null : reason, stated, fallback: fallback === '' ? null : fallback }
}

// ---- the `Claude recommends` line and sentence (moved from recommendation-line.ts)

const LINE = /^\s*(?:[-*]\s+)?\**(?:Recommendation|Claude(?:'|’)s default):\**\s*(.+?)\s*$/im
// docketship#235: the sentence must open with it (after a line start or a sentence end, an optional bullet and emphasis), so a quoted report (`now reads "Claude recommends A"`) is no recommendation.
const SENTENCE_OPEN = /(?<=(?:^|[.?!][ \t]+)[ \t]*(?:[-*][ \t]+)?[*_]*)\b(?:Claude recommends|Claude(?:'|’)s default:)\b/im

const isSentenceBreakAfter = (c: string | undefined): boolean => c === undefined || c.trim() === '' || c === '"' || c === '\'' || c === ')' || c === ']' || c === '\u201d' || c === '*' || c === '_'

/**
 * docketship#284: where the sentence that runs through `from` ends: just after its `.`, `?` or `!` when followed by whitespace, a closing quote or bracket, or the end of the text, or at the end of its line.
 * A `.` inside a decimal (`0.94`) or a filename (`predictor.py`) ends nothing.
 */
function sentenceEnd(text: string, from: number, stopAtNewline: boolean): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (stopAtNewline && c === '\n') return i
    if ((c === '.' || c === '?' || c === '!') && isSentenceBreakAfter(text[i + 1])) return i + 1
  }
  return text.length
}

const CLAUDE_LINE = /^Claude recommends:[ \t]*(.*?)[ \t]*$/i
// docketship#210: the line under a bare `Claude recommends:` heading is a section label (`Done when:`, `## Risk`) when it ends in a colon or opens with `#`.
const SECTION_LABEL = /^(?:#+\s|[^\n]*:$)/

/** docketship#199, #210, #224: the first `Claude recommends: <action>. <reason>` line, on any line of the text, in any case and under any wrapper (`**Claude recommends:**`, `` `Claude recommends:` ``, `\Claude recommends:`, a `> ` quote or a bullet). A bare `Claude recommends:` heading (the form `approve-issue.md` writes) takes the paragraph under it, up to the next blank line. Null when no such line exists or it is empty; `Claude recommends doing it` has no colon and is no line. */
export function claudeRecommendsLine(text: string): string | null {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = CLAUDE_LINE.exec(unwrapMarkerLine(lines[i]!))
    if (m === null) continue
    if (m[1] !== '') return m[1]!
    const paragraph: string[] = []
    for (const line of lines.slice(i + 1)) {
      const t = line.trim().replace(/^(?:>\s*)+/, '')
      if (t === '') {
        if (paragraph.length > 0) break
        continue
      }
      if (SECTION_LABEL.test(t)) {
        if (paragraph.length === 0) return null
        break
      }
      paragraph.push(t)
    }
    return paragraph.length === 0 ? null : paragraph.join(' ')
  }
  return null
}

/** The text of the message's `Claude recommends:` line, else its `Recommendation:` line, else the first "Claude recommends ..." sentence; null when the message holds neither. */
export function legacyWrittenRecommendation(body: string): string | null {
  const claude = claudeRecommendsLine(body)
  if (claude !== null) return claude
  const line = LINE.exec(body.split('\n').map(unwrapMarkerLine).join('\n'))?.[1]?.trim()
  if (line !== undefined && line !== '') return line
  const open = SENTENCE_OPEN.exec(body)
  const sentence = open === null ? '' : body.slice(open.index, sentenceEnd(body, open.index + open[0].length, true)).trim()
  return sentence === '' ? null : sentence
}

/** docketship#235: true when the words at `at` sit inside a pair of double quotes, so a quoted report (`now reads "Claude recommends A"`) is no recommendation of the thread's own. */
function inQuotes(text: string, at: number): boolean {
  let open = false
  for (let i = 0; i < at; i++) if (text[i] === '"' || text[i] === '\u201c' || text[i] === '\u201d') open = !open
  return open
}

/** The sentence of a thread's question that states Claude's recommendation (`Claude recommends ...`, `Recommended: ...`), or null when it states none or only quotes one. */
export function legacyStatedRecommendation(text: string): string | null {
  for (let start = 0; start < text.length; ) {
    const end = sentenceEnd(text, start, false)
    const sentence = text.slice(start, end)
    const found = /\brecommend(?:s|ed|ation)?\b/i.exec(sentence)
    if (found !== null && !inQuotes(text, start + found.index) && sentence.trim() !== '') return sentence.trim()
    start = end
  }
  return null
}
