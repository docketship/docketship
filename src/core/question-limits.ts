// docketship#3252: the 1b headline limits of a parked question (docketship#3244). The card shows the question's first sentence as its headline, so
// that sentence is one plain question of at most 100 characters; URLs, SHAs, check names and code spans go in the brief. Pure: no I/O.

const QUESTION_MAX_CHARS = 100

/** The text up to and including the first `.`, `?` or `!` that is followed by whitespace or the end; the whole text when none is. */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const end = /[.?!](?=\s|$)/.exec(flat)
  return end === null ? flat : flat.slice(0, end.index + 1)
}

const URL_RE = /https?:\/\/\S+/i
// A 7 to 40 character hex run holding a digit and a letter ("3a8b8e8c5"); a plain number or a word like "defaced" does not match.
const SHA_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i
const CODE_SPAN_RE = /`[^`]*`/
// GitHub's "workflow / job" form, or a name from the checks this repo runs (docketship#3252 guess; #3244's brief check can widen it).
const CHECK_NAME_RE = /\b[\w.-]+ \/ [\w.-]+\b|\b(?:typecheck|tsc|vitest|test:full|test:affected|test:contract|playwright)\b/i

/**
 * Why the first sentence of `question` breaks the 1b limits, naming the sentence and its length; null when it keeps them.
 * Only the first sentence is read: the facts that follow it may hold URLs and SHAs.
 */
export function questionLimitViolation(question: string): string | null {
  const sentence = firstSentence(question)
  const problems: string[] = []
  if (sentence.length > QUESTION_MAX_CHARS) problems.push(`the sentence is ${sentence.length} characters (over ${QUESTION_MAX_CHARS})`)
  if (URL_RE.test(sentence)) problems.push('it holds a URL')
  if (SHA_RE.test(sentence)) problems.push('it holds a SHA')
  if (CODE_SPAN_RE.test(sentence)) problems.push('it holds a code span')
  if (CHECK_NAME_RE.test(sentence)) problems.push('it holds a check name')
  if (problems.length === 0) return null
  return `the question's first sentence breaks the headline limits (${problems.join('; ')}): "${sentence}". Open with one plain question of ${QUESTION_MAX_CHARS} characters or fewer and move the facts into the brief.`
}
