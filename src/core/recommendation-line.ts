// docketship#55: the recommendation a thread wrote into its own message. A `Claude recommends: <action>. <one fact>.` line is the contract's form (#199); the older `Recommendation:` line still reads; a sentence
// that says "Claude recommends ..." counts as well, since threads wrote that form before the contract named a line. REGEX-244: the prose readers live in legacy-recommendation.ts, which this file re-exports. Pure.

import { claudeRecommendsLine, legacyWrittenRecommendation } from './legacy-recommendation.ts'

export { claudeRecommendsLine }

/** The text of the message's `Claude recommends:` line, else its `Recommendation:` line, else the first "Claude recommends ..." sentence; null when the message holds neither. */
export const writtenRecommendation = (body: string): string | null => legacyWrittenRecommendation(body)

/** The nudge a thread gets when its WAITING ON OWNER message wrote no recommendation. */
export const RECOMMENDATION_NUDGE =
  'Your last reply ended with a WAITING ON OWNER line and no recommendation. Add one line to the message body above it: `Claude recommends: <action>. <one fact>.` The card shows that line as Claude\'s recommendation; without it the hub drafts one from your message and the PR and labels it as a draft. Send the message again with the line in it and the same WAITING ON OWNER line last.'
