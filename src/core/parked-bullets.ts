// The `## Parked` section of a story's issue body as a list of questions. Pure text parsing; `src/core/story-outcome.ts` and
// `src/producer/issue-graph/classify.ts` both read it, so it lives below the producer.

import { bulletBody, isAnswerChild, isCommentLine, startsFence } from './md-lines.js'
import { unwrapMarkerLine } from './prose-normalize.js'
import { hasQuestionsMarker } from './recommendation-payload.js'

// docketship#224: the heading matches in any case, with a backslash escape or a bold or backtick wrapper around it.
const PARKED_BODY_HEADING = /^##\s+Parked\s*$/i
// docketship#834: `- None`, `- None.` and `- None; ...` say nothing is parked; `- None of the options fit` is a question.
export const NONE_BULLET = /^none\s*(?:[.;:]|$)/i
// docketship#3575: a bullet opening `<Owner>-only: <class>` (the owner's name in the brief) tags the question below it; the question is its first nested line.
const BARE_CLASS_TAG = /^[A-Za-z]+-only:\s*[\w-]{1,30}(?:\s+[\w-]{1,30})?\.?\s*$/i
const NESTED_BULLET = /^\s+[-*]\s+/
// docketship#224: an indented line that is one option of a list: a markdown bullet that is not a labelled line (`- Options: ...`), or a `(a)`, `A)`, `1.` or `1)` item.
const OPTION_LINE = /^\s+(?:[-*]\s+(?!(?:options?|claude|default|recommend\w*|question|answer|context|why)\b)|(?:\([a-zA-Z]\)|[a-zA-Z]\)|\d{1,2}[.)])\s+)/i

/** One top-level bullet of `## Parked`. `text` is the question (its first line, or for a class-tagged bullet its first line under the tag). `detail` (docketship#210) is the bullet's whole multi-line text, with its
 *  options and `Claude recommends:` lines, for `parseParkedQuestion`; absent when the bullet has no line past its question. */
export interface ParkedBullet { text: string; answered: boolean; detail?: string }

/** docketship#308: true when the body's `## Parked` section has at least one bullet answered by an `Answer` child (not a `- None` bullet) and no unanswered bullet. */
export function parkedAllAnswered(body: string): boolean {
  const bullets = parkedBullets(body)
  return bullets !== null && bullets.some((b) => b.answered && !NONE_BULLET.test(b.text)) && bullets.every((b) => b.answered)
}

/** docketship#820: the top-level bullets of the body's `## Parked` section, or null when the body has none. */
export function parkedBullets(body: string): ParkedBullet[] | null {
  const lines = body.split('\n')
  const start = lines.findIndex((l) => PARKED_BODY_HEADING.test(unwrapMarkerLine(l)))
  if (start === -1) return null
  // reqts/parked-answered.md: only a top-level bullet is a question, and an indented `Answer` child answers it.
  // docketship#210: the bullet's other indented lines (its question under an `Owner-only:` tag, its `Options:` and `Claude recommends:` lines) are the same question, so they join its text.
  const bullets: ParkedBullet[] = []
  let tagged = false
  let first = ''
  let more: Array<{ text: string; option: boolean; dash: boolean }> = []
  const close = (): void => {
    const last = bullets[bullets.length - 1]
    if (last === undefined) return
    // docketship#224: two or more option lines (a markdown list under the question) keep their line breaks and bullet marks, so `parseParkedQuestion` reads the list.
    const list = more.filter((m) => m.option).length >= 2
    const rest = more.map((m) => (list && m.dash ? `- ${m.text}` : m.text))
    // A tagged bullet's own line is a class tag, not a question: its question is the first line under it, and the tag line stays as the text when nothing is under it.
    const lead = tagged && rest.length > 0 ? rest : [first, ...rest]
    last.text = lead[0]!.replace(/^- /, '')
    const hasFence = lead.some((l) => startsFence(l))
    if (lead.length > 1) last.detail = lead.join(hasFence || list ? '\n' : ' ')
  }
  for (const raw of lines.slice(start + 1)) {
    // docketship#224: an indented line a thread quoted (`  > - keep three`) reads as the line itself.
    const line = raw.replace(/^(\s+)(?:>\s*)+/, '$1')
    if (/^##\s+/.test(unwrapMarkerLine(line))) break
    const top = bulletBody(line)
    if (top !== null) {
      close()
      first = top.trim()
      more = []
      bullets.push({ text: first, answered: false })
      tagged = BARE_CLASS_TAG.test(unwrapMarkerLine(first))
    } else if (isAnswerChild(line) && bullets.length > 0) bullets[bullets.length - 1]!.answered = true
    else if (bullets.length > 0 && /^\s+\S/.test(line) && (!isCommentLine(line.trim()) || hasQuestionsMarker(line))) more.push({ text: line.replace(NESTED_BULLET, '').trim(), option: OPTION_LINE.test(line), dash: NESTED_BULLET.test(line) })
  }
  close()
  // #834: a `- None` bullet is no question.
  return bullets.map((b) => (NONE_BULLET.test(b.text) ? { ...b, answered: true } : b))
}
