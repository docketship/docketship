// docketship#4078 (reqts/lessons.md § MISTAKES.md entries import as lessons): the entries of a MISTAKES.md file as lesson candidates. Pure: the caller reads the file and posts the rows.
// An entry is a `## YYYY-MM-DD: title` section. It becomes a lesson only when it has a `**Prevention:**` line; the owner wrote that line, so the lesson skips `proposed` and starts `active`.
import { createHash } from 'node:crypto'

/** The longest `text` and `title` the lessons table accepts (`LessonCreateDataSchema`). */
const MAX_TEXT = 240

const ENTRY_HEADING = /^## (\d{4}-\d{2}-\d{2})\b/
const PREVENTION = /^\*\*Prevention:\*\*\s*/

interface MistakeLesson {
  /** The heading without its `## `: `2026-11-19: the #3340 thread patched...`. */
  heading: string
  /** The heading after the date and colon, cut to 240 characters. */
  title: string
  /** The first sentence of the Prevention line. */
  text: string
  /** SHA-256 hex of the whole entry block; `source.hash` of the stored lesson. */
  hash: string
}

interface MistakeSkip {
  heading: string
  reason: 'no Prevention line' | 'prevention too long'
}

interface MistakeImport {
  /** Every dated heading in the file. */
  entries: number
  lessons: MistakeLesson[]
  skipped: MistakeSkip[]
}

/** The text up to and including the first sentence end (a `.`, `!` or `?` before whitespace and a capital, backtick or quote), or all of it. */
function firstSentence(text: string): string {
  const end = /[.!?](?=\s+[A-Z`"'(])/.exec(text)
  return end === null ? text : text.slice(0, end.index + 1)
}

function titleOf(heading: string): string {
  const title = heading.replace(/^\d{4}-\d{2}-\d{2}:?\s*/, '').trim()
  return title.length <= MAX_TEXT ? title : `${title.slice(0, MAX_TEXT - 3)}...`
}

/** Splits `markdown` into its dated entries. Text before the first dated heading, and a `## ` heading with no date, belong to no entry. */
export function parseMistakes(markdown: string): MistakeImport {
  const blocks: string[][] = []
  let current: string[] | undefined
  for (const line of markdown.split('\n')) {
    if (line.startsWith('## ')) {
      current = ENTRY_HEADING.test(line) ? [line] : undefined
      if (current !== undefined) blocks.push(current)
    } else current?.push(line)
  }
  const lessons: MistakeLesson[] = []
  const skipped: MistakeSkip[] = []
  for (const block of blocks) {
    const heading = (block[0] ?? '').slice(3).trim()
    const line = block.find((l) => PREVENTION.test(l))
    const text = line === undefined ? '' : firstSentence(line.replace(PREVENTION, '').trim())
    if (text === '') skipped.push({ heading, reason: 'no Prevention line' })
    else if (text.length > MAX_TEXT) skipped.push({ heading, reason: 'prevention too long' })
    else lessons.push({ heading, title: titleOf(heading), text, hash: createHash('sha256').update(block.join('\n').trim()).digest('hex') })
  }
  return { entries: blocks.length, lessons, skipped }
}
