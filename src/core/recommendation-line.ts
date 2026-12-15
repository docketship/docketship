// docketship#55: the recommendation a thread wrote into its own message. A `Claude recommends: <action>. <one fact>.` line is the contract's form (#199); the older `Recommendation:` line still reads; a sentence
// that says "Claude recommends ..." counts as well, since threads wrote that form before the contract named a line. Pure.

import { unwrapMarkerLine } from './prose-normalize.ts'

const LINE = /^\s*(?:[-*]\s+)?\**(?:Recommendation|Claude(?:'|’)s default):\**\s*(.+?)\s*$/im
// docketship#235: the sentence must open with it (after a line start or a sentence end, an optional bullet and emphasis), so a quoted report (`now reads "Claude recommends A"`) is no recommendation.
const SENTENCE = /(?<=(?:^|[.?!][ \t]+)[ \t]*(?:[-*][ \t]+)?[*_]*)\b(?:Claude recommends|Claude(?:'|’)s default:)\b[^.?!\n]*[.?!]?/im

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
export function writtenRecommendation(body: string): string | null {
  const claude = claudeRecommendsLine(body)
  if (claude !== null) return claude
  const line = LINE.exec(body.split('\n').map(unwrapMarkerLine).join('\n'))?.[1]?.trim()
  if (line !== undefined && line !== '') return line
  const sentence = SENTENCE.exec(body)?.[0]?.trim()
  return sentence === undefined || sentence === '' ? null : sentence
}

/** The nudge a thread gets when its WAITING ON OWNER message wrote no recommendation. */
export const RECOMMENDATION_NUDGE =
  'Your last reply ended with a WAITING ON OWNER line and no recommendation. Add one line to the message body above it: `Claude recommends: <action>. <one fact>.` The card shows that line as Claude\'s recommendation; without it the hub drafts one from your message and the PR and labels it as a draft. Send the message again with the line in it and the same WAITING ON OWNER line last.'
