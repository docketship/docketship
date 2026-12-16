// REGEX-243: the row note of a Fix thread that ended waiting (`Fix ended WAITING ON <kind>: <text>`). src/launch/fix-ending.ts writes it. REGEX-262: the note carries a typed payload for the kinds red-card.ts reads (`james`, `person`, `merge`); src/core/legacy-fix-note.ts reads the old text.
import { fixNote, type FixNotePayload } from '../../packages/contracts/src/index.ts'
import type { Wait } from './model.js'

const PREFIX = 'Fix ended WAITING ON '

/** `#N` of a wait's `owner/repo#N` or `#N` ref; null when the ref carries no number sign. */
const prRefOf = (ref: string): string | null => (ref.includes('#') ? ref.slice(ref.lastIndexOf('#')) : null)

/** What a Fix-ended note reports for `wait`; null for a wait kind no reader acts on (`checks`, `children`, `until`). */
function payloadOf(wait: Wait, text: string): FixNotePayload | null {
  switch (wait.kind) {
    case 'james':
      return { kind: 'asked-james', text }
    case 'person':
      return { kind: 'asked-person', text }
    case 'merge': {
      const ref = prRefOf(wait.ref)
      return { kind: 'waits-on-pr', ref }
    }
    default:
      return null
  }
}

/** The note for a Fix ending that waits for `wait`, with the quoted text when it has any. */
export function fixEndedNote(wait: Wait, quotedText: string): string {
  const text = `${PREFIX}${wait.kind}${quotedText === '' ? '' : `: ${quotedText}`}`
  const payload = payloadOf(wait, quotedText)
  return payload === null ? text : fixNote(text, payload)
}
