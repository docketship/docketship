// REGEX-262: the marker syntax of a Fix note (packages/contracts/src/fix-note.ts). This file imports no zod, so the page bundle (src/page/row-format.ts) can strip a marker for display.

export const FIX_NOTE_TAG = 'docketship:fix-note'
/** Where a marker starts and ends within a note. */
export const FIX_NOTE_OPEN = ` <!-- ${FIX_NOTE_TAG} `
export const FIX_NOTE_CLOSE = ' -->'

/** The display text of a note: the note without its marker. */
export function fixNoteText(note: string): string {
  const at = note.lastIndexOf(FIX_NOTE_OPEN)
  return at >= 0 && note.endsWith(FIX_NOTE_CLOSE) ? note.slice(0, at) : note
}
