// REGEX-243: the row note of a Fix thread that ended waiting (`Fix ended WAITING ON <kind>: <text>`). src/launch/fix-ending.ts writes it and src/core/red-card.ts reads it back, so both go through this file.
import type { Wait } from './model.js'

const PREFIX = 'Fix ended WAITING ON '

/** The note for a Fix ending that waits for `kind`, with the quoted text when it has any. */
export const fixEndedNote = (kind: Wait['kind'], quotedText: string): string => `${PREFIX}${kind}${quotedText === '' ? '' : `: ${quotedText}`}`

/** The wait kind and the text a Fix-ended note carries; null for any other note. The kind is read in any case; text is what follows the optional colon. */
export function readFixEndedNote(note: string): { kind: string; text: string } | null {
  if (!note.toLowerCase().startsWith(PREFIX.toLowerCase())) return null
  const rest = note.slice(PREFIX.length)
  const kind = /^\w+/.exec(rest)?.[0]
  if (kind === undefined) return null
  const after = rest.slice(kind.length)
  return { kind: kind.toLowerCase(), text: (after.startsWith(':') ? after.slice(1) : after).trimStart() }
}
