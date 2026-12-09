// docketship#4104: the lines of a unified-diff patch that end at one commented line, and the message a line comment sends to a thread.
// Pure: it parses a value and does no I/O.

import { z } from 'zod'

type DiffSide = 'LEFT' | 'RIGHT'

/** The body of a line comment, shared by the page's action request and the hub verb. */
export const lineCommentFields = { path: z.string().trim().min(1), line: z.number().int().min(1), side: z.enum(['LEFT', 'RIGHT']), text: z.string().trim().min(1) }

/** The most diff lines a line comment carries; the thread has the checkout for the rest. */
const HUNK_CONTEXT_LINES = 5

const HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/**
 * Up to `max` lines of `patch` (the `patch` field of GitHub's pulls/files entry) that end at the line the comment names, each with its diff marker.
 * `RIGHT` counts the new file's lines (context and `+`), `LEFT` the old file's (context and `-`). A line the patch does not hold gives an empty list.
 */
export function hunkExcerpt(patch: string, line: number, side: DiffSide, max: number = HUNK_CONTEXT_LINES): string[] {
  let hunk: string[] = []
  let old = 0
  let next = 0
  for (const text of patch.split('\n')) {
    const header = HEADER.exec(text)
    if (header !== null) {
      hunk = []
      old = Number(header[1])
      next = Number(header[2])
      continue
    }
    const marker = text[0]
    if (marker === '\\') continue
    const onLeft = marker !== '+'
    const onRight = marker !== '-'
    if (marker !== ' ' && marker !== '+' && marker !== '-') continue
    hunk.push(text)
    const here = side === 'RIGHT' ? (onRight ? next : null) : onLeft ? old : null
    if (here === line) return hunk.slice(-max)
    if (onLeft) old += 1
    if (onRight) next += 1
  }
  return []
}

/** The message a line comment sends: `path:line (SIDE)`, the excerpt in a diff block when there is one, then the text. It starts with the location and ends with the text. */
export function lineCommentMessage(input: { path: string; line: number; side: DiffSide; text: string }, excerpt: readonly string[]): string {
  const head = `${input.path}:${input.line} (${input.side})`
  const block = excerpt.length === 0 ? '' : `\n\n\`\`\`diff\n${excerpt.join('\n')}\n\`\`\``
  return `${head}${block}\n\n${input.text.trim()}`
}
