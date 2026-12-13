// docketship#55: the recommendation a thread wrote into its own message. A `Recommendation: <option>, because <one fact>.` line is the contract's form; a sentence
// that says "Claude recommends ..." counts as well, since threads wrote that form before the contract named a line. Pure.

const LINE = /^\s*(?:[-*]\s+)?\**Recommendation:\**\s*(.+?)\s*$/im
const SENTENCE = /[^.?!\n]*\bClaude recommends\b[^.?!\n]*[.?!]?/i

/** The text of the message's `Recommendation:` line, else the first "Claude recommends ..." sentence; null when the message holds neither. */
export function writtenRecommendation(body: string): string | null {
  const line = LINE.exec(body)?.[1]?.trim()
  if (line !== undefined && line !== '') return line
  const sentence = SENTENCE.exec(body)?.[0]?.trim()
  return sentence === undefined || sentence === '' ? null : sentence
}

/** The nudge a thread gets when its WAITING ON OWNER message wrote no recommendation. */
export const RECOMMENDATION_NUDGE =
  'Your last reply ended with a WAITING ON OWNER line and no recommendation. Add a line to the message body above it: `Recommendation: <option>, because <one fact>.` The card shows that line as Claude\'s recommendation; without it the hub drafts one from your message and the PR and labels it as a draft. Send the message again with the line in it and the same WAITING ON OWNER line last.'
