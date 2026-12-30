// docketship#419: a brief or a stored card can carry a machine comment (`<!-- docketship:questions [...] -->`) that the page printed as card text. This removes each such comment. Pure, no regex.

const OPEN = '<!--'
const CLOSE = '-->'

/** True when the text after a `<!--` opens a docketship comment (`docketship:` after optional spaces). */
function isDocketshipComment(rest: string): boolean {
  return rest.trimStart().startsWith('docketship:')
}

/**
 * The text without each `<!-- docketship:... -->` comment, the blank left behind trimmed. A comment with no closing `-->` (a step cut off mid-marker) is dropped to the end of the text.
 * Any other HTML comment stays as written.
 */
export function stripDocketshipMarkers(text: string): string {
  if (!text.includes(OPEN)) return text
  let out = ''
  let from = 0
  let at = text.indexOf(OPEN)
  while (at >= 0) {
    if (!isDocketshipComment(text.slice(at + OPEN.length))) {
      out += text.slice(from, at + OPEN.length)
      from = at + OPEN.length
    } else {
      out += text.slice(from, at)
      const close = text.indexOf(CLOSE, at + OPEN.length)
      from = close < 0 ? text.length : close + CLOSE.length
    }
    at = text.indexOf(OPEN, from)
  }
  out += text.slice(from)
  return out.trim()
}
