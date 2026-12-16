// docketship#3656: a thread parks its question as one bullet. REGEX-244: the bullet may carry a `docketship:questions` payload (`src/core/recommendation-payload.ts`); the prose form (`Options: (a) ...; (b) ...`,
// `Claude's default: (b), because ...`) is read by `src/core/legacy-recommendation.ts`. This is the one reader the card code calls.
import { legacyParkedQuestion, type ParkedQuestion } from './legacy-recommendation.js'
import { hasQuestionsMarker, parkedFromPayload } from './recommendation-payload.js'

export type { ParkedQuestion }

/** The parts of a parked bullet that lists at least two options after a question: its `docketship:questions` payload when it carries one (a payload that fails its schema gives null, never the prose form), else the prose form; null for any other text. */
export function parseParkedQuestion(raw: string): ParkedQuestion | null {
  return hasQuestionsMarker(raw) ? parkedFromPayload(raw) : legacyParkedQuestion(raw)
}
