// docketship#22, #55, #233: the two reads of a thread message the WAITING ON parser shares with the thread machine (packages/core/src/thread-copies.ts).
// REGEX-242: a leaf with no import, so plain Node (`scripts/gen-diagrams.ts`, type stripping) loads it from packages/core; work.ts and thread-copies.ts both import it.

// docketship#22: "403" next to a docketship or hub word, or a "write failed" phrase naming docketship: the thread says its brief or status write did not land.
const WRITE_FAILURE_RE = /\b(?:docketship|hub)\b[^\n]{0,120}\b(?:403|forbidden)\b|\b(?:403|forbidden)\b[^\n]{0,120}\b(?:docketship|hub)\b|\bdocketship\b[^\n]{0,60}\bwrites?\b[^\n]{0,40}\bfail/i

/** True when a message body reports that a docketship write failed (a 403 from the hub, say). */
export function reportsWriteFailure(body: string): boolean {
  return WRITE_FAILURE_RE.test(body)
}

/** docketship#233: the label of a recommendation line (`Recommendation:`, `Claude recommends:`), which the card shows in its own box and the context leaves out. */
const CONTEXT_REC_LINE = /^\s*(?:[-*]\s+)?\**(?:Claude\s+recommends|Recommendation):\**(.*)$/i

/** docketship#55, #233: every paragraph of a message body that is not a recommendation line, whitespace collapsed inside each and the paragraphs joined by a blank line, cut to 1500 characters; '' when the body holds none. Fenced blocks are left out (the steps carry them). A bare `Claude recommends:` label takes the text that follows it out too. */
export function firstParagraph(body: string): string {
  let skipNext = false
  let fence: string | null = null
  const paragraphs: string[] = []
  const prose = body.split('\n').filter((line) => {
    if (fence !== null) { if (line.trim().startsWith(fence)) fence = null; return false }
    fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? null
    return fence === null
  })
  for (const block of prose.join('\n').split(/\n\s*\n/)) {
    const lines = block.split('\n')
    const kept: string[] = []
    let labelEndsBlock = false
    for (const [i, line] of lines.entries()) {
      const label = CONTEXT_REC_LINE.exec(line)
      if (label === null) { kept.push(line); continue }
      if (label[1]!.trim() !== '') continue
      if (i === lines.length - 1) labelEndsBlock = true
      else break
    }
    const text = kept.join(' ').replace(/\s+/g, ' ').trim()
    if (skipNext && lines.every((l) => !CONTEXT_REC_LINE.test(l))) { skipNext = false; continue }
    skipNext = labelEndsBlock
    if (text !== '') paragraphs.push(text)
  }
  const context = paragraphs.join('\n\n')
  return context.length > 1500 ? `${context.slice(0, 1499).trimEnd()}…` : context
}
