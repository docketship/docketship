// docketship#4079 (reqts/lessons.md § Closed-story compaction): folds a closed story's `## Guesses` and `## Parked` into one `## Outcome` line. The write replaces a whole issue body, so the fold removes only
// decision-log text. It keeps each unanswered parked bullet (as `parkedBullets` reads "answered"), every answer-pass marker (on the Outcome line, where `answerDone` still finds it) and every other
// section byte for byte. Story text also sits under log headings, so it keeps reference paragraphs (`Epic:`, `blocked by:`, `Spec:`, `**Won't:**`), a comment on its own line, and all that follows a
// `---` rule. A body in which a review item would read differently afterwards is held; an item that sat in the removed text leaves with it.
import { fenceRanges, parseMarkdown, walk } from '../../packages/markdown/src/index.ts'
import { NONE_BULLET, parkedBullets } from './parked-bullets.js'
import { normalizeIssueBody } from './issue-body.js'
import { ownerDoneWhenItems, stripAcceptedMarkerLines } from './review-items.js'

interface OutcomeFacts {
  /** The merged PR that closed the story, or null when none merged. */
  pr: number | null
}

type CompactResult =
  | { kind: 'nothing' }
  /** Removing a log section would change a review item's text and un-accept it. */
  | { kind: 'held'; reason: 'review-items' }
  | { kind: 'folded'; body: string }

const LOG_HEADING = /^##[ \t]+(Guesses|Parked)(?:[ \t]+\(.*\))?[ \t]*$/
const OUTCOME_HEADING = /^##[ \t]+Outcome[ \t]*$/
const SECTION_END = /^##?[ \t]/
const TOP_ITEM = /^(?:[-*+]|\d+[.)])[ \t]+/
const QUESTION_ITEM = /^[-*][ \t]+/
/** The first line of a paragraph about the story, not about a decision: threads and filing tools append these under whatever section the body ends with. */
const REFERENCE = /^(?:(?:epic|parent|blocked by|after|pr|merged|closes|refs|spec|source|related|order)[ \t]*:|(?:closes|refs|epic)[ \t]+#\d|follow-?up of #\d)/i
/** A thematic break after a blank line. Filing tools put it above the story's supplemental text. */
const RULE = /^(?:-{3,}|\*{3,}|_{3,})[ \t]*$/
const ANSWER_PASS = '<!-- answer-pass '
const BOLD_WONT = ["**won't:**", "**won't**", '**won’t:**', '**won’t**']

/** `**Won't:**` or `**Won't**`, in any case, at the start of the line (a reference paragraph a story's text keeps). */
const startsBoldWont = (line: string): boolean => BOLD_WONT.some((prefix) => line.toLowerCase().startsWith(prefix))

/** A line that is only HTML comments: a status or review-item marker, which a line-anchored reader must still find. */
function isCommentLine(line: string): boolean {
  let rest = line
  if (rest === '') return false
  while (rest !== '') {
    const close = rest.startsWith('<!--') ? rest.indexOf('-->', 4) : -1
    if (close < 0) return false
    rest = rest.slice(close + 3).replace(/^[ \t]+/, '')
  }
  return true
}

/** Each `<!-- ... -->` in `text`, the whole comment. With `start` set, only a comment that opens with it and closes on its own line. */
function commentsIn(text: string, start = '<!--'): string[] {
  const found: string[] = []
  for (let at = text.indexOf(start); at >= 0; at = text.indexOf(start, at + 1)) {
    const close = text.indexOf('-->', at + 4)
    if (close < 0) break
    const comment = text.slice(at, close + 3)
    if (start !== '<!--' && comment.includes('\n')) continue
    found.push(comment)
    at = close + 2
  }
  return found
}
/** The line this fold writes, so a story that reopens and closes again adds to it instead of writing a second one. */
const FOLD_COUNTS = /^(?:PR #(\d+) merged; )?(\d+) guess(?:es)?, (\d+) parked(?:, all answered|, (\d+) still open)?/

/** The counts and markers of a line an earlier fold wrote: the counts, then any number of HTML comments, each after a space or tab. */
interface FoldLine {
  pr: string | undefined
  guesses: string
  parked: string
  open: string | undefined
  markers: string[]
}

function parseFoldLine(line: string): FoldLine | null {
  const counts = FOLD_COUNTS.exec(line)
  if (counts === null) return null
  const markers: string[] = []
  let rest = line.slice(counts[0].length)
  while (rest !== '') {
    const spaced = rest.replace(/^[ \t]+/, '')
    if (spaced === '') break
    const close = spaced.startsWith('<!--') && spaced.length < rest.length ? spaced.indexOf('-->', 4) : -1
    if (close < 0) return null
    markers.push(spaced.slice(0, close + 3))
    rest = spaced.slice(close + 3)
  }
  return { pr: counts[1], guesses: counts[2]!, parked: counts[3]!, open: counts[4], markers }
}

interface Section {
  /** The heading line, or null for the text before the first one. */
  heading: string | null
  lines: string[]
}

/** Whether source line `line` (1-based) of `lines` sits in a fenced block, as the AST reads the block; with `after`, the state once that line is read (the opening fence line is then inside, the closing one is not). */
function fenceStates(lines: readonly string[]): { inside: (line: number) => boolean; after: (line: number) => boolean } {
  const ranges = fenceRanges(parseMarkdown(lines.join('\n')))
  return {
    inside: (line) => ranges.some((range) => range.line < line && line <= range.end),
    after: (line) => ranges.some((range) => range.line <= line && line < range.end),
  }
}

/** The body cut at each `#` or `##` heading that sits outside a code fence. */
function sectionsOf(lines: readonly string[]): Section[] {
  const sections: Section[] = [{ heading: null, lines: [] }]
  const fence = fenceStates(lines)
  for (const [index, line] of lines.entries()) {
    if (!fence.inside(index + 1) && !fence.after(index + 1) && SECTION_END.test(line)) sections.push({ heading: line, lines: [] })
    else sections[sections.length - 1]!.lines.push(line)
  }
  return sections
}

const logKind = (section: Section): 'Guesses' | 'Parked' | null => {
  const match = section.heading === null ? null : LOG_HEADING.exec(section.heading)
  return match === null ? null : (match[1] as 'Guesses' | 'Parked')
}

/** True when the body holds a `## Guesses` or `## Parked` section. */
export function hasLogSection(body: string): boolean {
  return sectionsOf(body.split(/\r?\n/)).some((section) => logKind(section) !== null)
}

type Chunk = { kind: 'item' | 'keep' | 'log'; lines: string[] }

const isKept = (line: string): boolean => REFERENCE.test(line) || startsBoldWont(line) || (isCommentLine(line) && !line.includes(ANSWER_PASS))

/** A log section's lines as list items (each with its nested, wrapped and fenced lines), paragraphs to keep (each with its wrapped lines), and other log text. */
function chunksOf(lines: readonly string[]): Chunk[] {
  const chunks: Chunk[] = []
  const fence = fenceStates(lines)
  let inComment = false
  /** The list item or kept paragraph the next line may belong to. */
  let held: Chunk | null = null
  let blanks: string[] = []
  for (const [index, line] of lines.entries()) {
    const fenced = fence.inside(index + 1)
    if (!fenced && !inComment && line.trim() === '') {
      blanks.push(line)
      continue
    }
    if (!fenced && !inComment && RULE.test(line) && (blanks.length > 0 || chunks.length === 0)) {
      chunks.push({ kind: 'keep', lines: [...blanks, ...lines.slice(index)] })
      break
    }
    const startsItem = !fenced && !inComment && TOP_ITEM.test(line)
    const startsKept = !fenced && !inComment && isKept(line)
    // A line belongs to the open chunk when it sits in the chunk's fence or follows it with no blank line between; a list item also takes its indented lines.
    const continues: boolean = held !== null && !startsItem && !startsKept && (fenced || blanks.length === 0 || (held.kind === 'item' && /^[ \t]/.test(line)))
    if (continues) held!.lines.push(...blanks, line)
    else {
      // A kept paragraph keeps the blank lines above it, so two of them stay two paragraphs.
      held = startsItem ? { kind: 'item', lines: [line] } : startsKept ? { kind: 'keep', lines: [...blanks, line] } : null
      chunks.push(held ?? { kind: 'log', lines: [line] })
    }
    blanks = []
    if (!fence.after(index + 1)) {
      const opened = line.lastIndexOf('<!--')
      if (opened >= 0 && line.indexOf('-->', opened) < 0) inComment = true
      else if (line.includes('-->')) inComment = false
    }
  }
  return chunks
}

const isNone = (item: Chunk): boolean => NONE_BULLET.test(item.lines[0]!.replace(TOP_ITEM, '').trim())

/** True for a parked question nobody answered: what `parkedBullets` reads from this one bullet. */
const isOpenQuestion = (item: Chunk): boolean => QUESTION_ITEM.test(item.lines[0]!) && parkedBullets(['## Parked', ...item.lines].join('\n'))?.[0]?.answered === false

/** The text of `text` outside a code fence and a code span: the paragraphs, headings and HTML blocks the AST reads, one to a line. */
function proseOf(text: string): string {
  const parts: string[] = []
  for (const node of walk(parseMarkdown(text))) {
    if (node.type === 'text') parts.push(node.text)
    else if (node.type === 'other') parts.push(node.raw)
    else if (node.type === 'section') parts.push(node.title)
  }
  return parts.join('\n')
}

/** The HTML comments in removed text. An answer-pass marker always survives; another comment quoted in code is only text. */
function markersIn(text: string): string[] {
  return [...commentsIn(text, ANSWER_PASS), ...commentsIn(proseOf(text))]
}

const trimBlank = (lines: readonly string[]): string[] => {
  const from = lines.findIndex((line) => line.trim() !== '')
  if (from < 0) return []
  let to = lines.length
  while (lines[to - 1]!.trim() === '') to -= 1
  return lines.slice(from, to)
}

const nonBlank = (lines: readonly string[]): string => lines.filter((line) => line.trim() !== '').join('\n')

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

interface Counts {
  pr: number | null
  guesses: number
  parked: number
  open: number
  markers: string[]
}

function outcomeLine({ pr, guesses, parked, open, markers }: Counts): string {
  const asked = parked === 0 ? '' : open === 0 ? ', all answered' : `, ${open} still open`
  const line = `${pr === null ? '' : `PR #${pr} merged; `}${plural(guesses, 'guess', 'guesses')}, ${parked} parked${asked}`
  return [line, ...new Set(markers.map((marker) => marker.replace(/\s*\n\s*/g, ' ')))].join(' ')
}

/** The counts of a line an earlier fold wrote. Its open bullets are still under `## Parked`, so the new count adds them again. */
function addEarlier(counts: Counts, line: FoldLine): Counts {
  const { pr, guesses, parked, open, markers } = line
  return {
    pr: counts.pr ?? (pr === undefined ? null : Number(pr)),
    guesses: counts.guesses + Number(guesses),
    parked: counts.parked + Number(parked) - Number(open ?? 0),
    open: counts.open,
    markers: [...markers, ...counts.markers],
  }
}

/** The text of each review item the body yields: its accepted marker is keyed by this text. `legacyText` is left out: it runs to the end of the body, so any fold changes it (#4337). */
const reviewTexts = (body: string): string[] => ownerDoneWhenItems(normalizeIssueBody(stripAcceptedMarkerLines(body))).map(({ text, referencePath }) => JSON.stringify({ text, referencePath }))

/** True when every item of `after` is an item of `before`, in order. An item that sat in the removed text (prose naming an `owner:` tag under `## Guesses`) leaves with it; an item whose text changed does not pass. */
function keepsItems(before: readonly string[], after: readonly string[]): boolean {
  let next = 0
  for (const item of after) {
    next = before.indexOf(item, next) + 1
    if (next === 0) return false
  }
  return true
}

/** The body with its decision-log sections folded into `## Outcome`. `nothing` when a second run would change no byte. */
export function compactBody(body: string, facts: OutcomeFacts): CompactResult {
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const sections = sectionsOf(body.split(/\r?\n/))
  const counts: Counts = { pr: facts.pr, guesses: 0, parked: 0, open: 0, markers: [] }
  /** What replaces each log section: the unanswered bullets under their heading, then the lines to keep. */
  const replaced = new Map<Section, { open: string[]; keep: string[] }>()
  let changes = false
  for (const section of sections) {
    const kind = logKind(section)
    if (kind === null) continue
    const open: string[] = []
    const keep: string[] = []
    const removed: string[] = []
    for (const chunk of chunksOf(section.lines)) {
      if (chunk.kind === 'keep') keep.push(...chunk.lines)
      else {
        const counted = chunk.kind === 'item' && !isNone(chunk)
        if (kind === 'Guesses' && counted) counts.guesses += 1
        if (kind === 'Parked' && counted && QUESTION_ITEM.test(chunk.lines[0]!)) counts.parked += 1
        if (kind === 'Parked' && chunk.kind === 'item' && isOpenQuestion(chunk)) {
          counts.open += 1
          open.push(...chunk.lines)
        } else removed.push(...chunk.lines)
      }
    }
    counts.markers.push(...markersIn(removed.join('\n')))
    // A Parked section that already holds only open questions and kept lines stays as it is.
    if (kind === 'Parked' && open.length > 0 && removed.length === 0) continue
    changes = true
    replaced.set(section, { open: open.length === 0 ? [] : [section.heading!, '', ...open], keep })
  }
  if (!changes) return { kind: 'nothing' }

  const outcome = sections.find((section) => section.heading !== null && OUTCOME_HEADING.test(section.heading))
  const earlier = outcome?.lines.findIndex((line) => parseFoldLine(line) !== null) ?? -1
  const merged = earlier < 0 ? counts : addEarlier(counts, parseFoldLine(outcome!.lines[earlier]!)!)
  const line = outcomeLine(merged)

  const out: string[] = []
  /** Appends a block with one blank line on each side of it. */
  const block = (lines: readonly string[]): void => {
    if (lines.length === 0) return
    if (out.length > 0 && out[out.length - 1]!.trim() !== '') out.push('')
    out.push(...lines, '')
  }
  let written = outcome !== undefined
  for (const section of sections) {
    const replacement = replaced.get(section)
    if (replacement !== undefined) {
      if (!written) block(['## Outcome', '', line])
      written = true
      block(replacement.open)
      block(trimBlank(replacement.keep))
      continue
    }
    if (section === outcome) {
      const lines = earlier < 0 ? [...trimBlank(section.lines), '', line] : trimBlank(section.lines.map((held, i) => (i === earlier ? line : held)))
      block([section.heading!, '', ...lines])
      continue
    }
    if (section.heading !== null) out.push(section.heading)
    out.push(...section.lines)
  }
  while (out.length > 0 && out[out.length - 1]!.trim() === '') out.pop()
  const next = `${out.join(eol)}${/\r?\n$/.test(body) ? eol : ''}`
  if (next === body || nonBlank(next.split(eol)) === nonBlank(body.split(eol))) return { kind: 'nothing' }
  return keepsItems(reviewTexts(body), reviewTexts(next)) ? { kind: 'folded', body: next } : { kind: 'held', reason: 'review-items' }
}
