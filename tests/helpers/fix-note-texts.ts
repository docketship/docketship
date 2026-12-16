// REGEX-262: a Fix note ends with a `docketship:fix-note` marker. A test that checks the words a person reads takes the notes through this wrapper, which strips each marker.
import { fixNoteText } from '../../packages/contracts/src/index.ts'
import type { SubjectKey } from '../../src/core/model.js'
import { fixSkipNotes as scan, type FixInput } from '../../src/launch/autostart.js'

/** `fixSkipNotes` with each note cut to its display text. */
export function fixSkipNotes(input: FixInput): ReadonlyMap<SubjectKey, string> {
  return new Map([...scan(input)].map(([key, note]) => [key, fixNoteText(note)]))
}
