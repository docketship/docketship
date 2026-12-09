// The `## Parked` section of a story's issue body as a list of questions. Pure text parsing; `src/core/story-outcome.ts` and
// `src/producer/issue-graph/classify.ts` both read it, so it lives below the producer.

const PARKED_BODY_HEADING = /^##\s+Parked\s*$/
/** A top-level markdown bullet. */
export const TOP_BULLET = /^[-*]\s+/
// docketship#834: `- None`, `- None.` and `- None; ...` say nothing is parked; `- None of the options fit` is a question.
export const NONE_BULLET = /^none\s*(?:[.;:]|$)/i
const ANSWER_CHILD = /^\s+[-*]\s+(\*\*)?answer\b/i
// docketship#3575: a bullet opening `<Owner>-only: <class>` (the owner's name in the brief) tags the question below it; the question is its first nested line.
const CLASS_TAG = /^[A-Za-z]+-only:\s*\S/
const NESTED_BULLET = /^\s+[-*]\s+/

/** docketship#820: the top-level bullets of the body's `## Parked` section, or null when the body has none. */
export function parkedBullets(body: string): { text: string; answered: boolean }[] | null {
  const lines = body.split('\n')
  const start = lines.findIndex((l) => PARKED_BODY_HEADING.test(l.trim()))
  if (start === -1) return null
  // reqts/parked-answered.md: only a top-level bullet is a question, and an indented `Answer` child answers it.
  const bullets: { text: string; answered: boolean }[] = []
  let tagged = false
  for (const line of lines.slice(start + 1)) {
    if (/^##\s+/.test(line.trim())) break
    if (TOP_BULLET.test(line)) {
      const text = line.replace(TOP_BULLET, '').trim()
      bullets.push({ text, answered: false })
      tagged = CLASS_TAG.test(text)
    } else if (ANSWER_CHILD.test(line) && bullets.length > 0) bullets[bullets.length - 1]!.answered = true
    else if (tagged && NESTED_BULLET.test(line)) {
      bullets[bullets.length - 1]!.text = line.replace(NESTED_BULLET, '').trim()
      tagged = false
    }
  }
  // #834: a `- None` bullet is no question.
  return bullets.map((b) => (NONE_BULLET.test(b.text) ? { ...b, answered: true } : b))
}
