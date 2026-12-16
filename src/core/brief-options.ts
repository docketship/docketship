// docketship#3244, #3251: a brief's prose Options as questions. `questionsOf` is the one parser for the layouts that reach the needs card (a dash list, numbered questions,
// quoted labels, `(1)` markers, labels with colons, one "X, or Y" sentence); the needs page reads a brief with no `docketship:questions` comment through it, and the backfill
// below converts a brief comment's prose Options into AskUserQuestion's `questions` with the same parse. Pure: a brief comment in, the comment's new text out.
import { parseBriefComment, QuestionsSchema, questionsCommentText, readQuestions, type BriefQuestions } from './brief.js'
import { claudeRecommendsAt } from './card-text.js'
import { firstSentence, questionLimitViolation } from './question-limits.js'

const capital = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1)
export const RECOMMENDED =/\s*\((?:recommended|claude[’']s pick)\)\s*/i
/** A `(Recommended)` marker in a label or outcome becomes the choice's flag and leaves the text. */
const withRecommended = (qs: BriefQuestion[]): BriefQuestion[] => qs.map((q) => ({ ...q, choices: q.choices.map((c) => (RECOMMENDED.test(c.label) || RECOMMENDED.test(c.outcome) ? { label: c.label.replace(RECOMMENDED, ' ').trim(), outcome: c.outcome.replace(RECOMMENDED, ' ').trim(), recommended: true } : c)) }))
/** A label and what pressing it does. */
interface Choice{ label: string; outcome: string; /** The thread marked it `(Recommended)`. */ recommended?: boolean; /** docketship#3461: the picker verb the option presses; absent sends the label to the thread. */ op?: string }
/** One question of the brief's Options: a header (null for a single unnamed question) and its choices. */
export interface BriefQuestion { header: string | null; choices: Choice[]; question?: string; multi?: boolean }
/** The first colon outside a `code` span, or -1. */
const labelColon = (t: string): number => {
  let inCode = false
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '`') inCode = !inCode
    else if (t[i] === ':' && !inCode) return i
  }
  return -1
}
/** `A (…); B; or C` and `A, or B`: the parts between top-level `;` and `, or` (outside parentheses, quotes and code spans). */
const topLevelChoices = (text: string): string[] => {
  const t = text.trim().replace(/\.$/, '')
  const parts: string[] = []
  let depth = 0, inCode = false, inQuote = false, start = 0
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (c === '`') inCode = !inCode
    else if (c === '"' && !inCode) inQuote = !inQuote
    else if (!inCode && !inQuote && (c === '(' || c === '[')) depth++
    else if (!inCode && !inQuote && (c === ')' || c === ']')) depth = Math.max(0, depth - 1)
    else if (depth === 0 && !inCode && !inQuote) {
      const semi = c === ';'
      const orAt = c === ',' && /^,\s+or\s+/i.test(t.slice(i))
      if (semi || orAt) { parts.push(t.slice(start, i)); start = i + (semi ? 1 : (/^,\s+or\s+/i.exec(t.slice(i))?.[0].length ?? 1)) }
    }
  }
  parts.push(t.slice(start))
  return parts.map((p) => p.trim().replace(/^or\s+/i, '')).filter((p) => p.length > 0)
}
const splitLabel = (t: string): Choice => {
  const at = labelColon(t)
  return at < 0 ? { label: t.trim(), outcome: '' } : { label: t.slice(0, at).trim().replace(/^"|"$/g, ''), outcome: capital(t.slice(at + 1).trim()) }
}
/** The text with every character inside a `code` span (and the backticks) replaced by `x`, so offsets stay and no colon or full stop in code can start a match. */
const blankCode = (t: string): string => {
  let inCode = false
  return [...t].map((c) => {
    if (c === '`') { inCode = !inCode; return 'x' }
    return inCode ? 'x' : c
  }).join('')
}
/** `Approve: … Decline: …` inside one question: each capitalised label (up to 60 characters) that starts the text or follows a sentence end and is followed by a colon outside any code span. */
const choicesIn = (text: string): Choice[] => {
  const starts = [...blankCode(text).matchAll(/(?:^|(?<=[.)]\s))([A-Z"][^:.]{0,60}?):\s/g)].map((m) => m.index ?? 0)
  if (starts.length === 0) return text.trim() === '' ? [] : [{ label: text.trim(), outcome: '' }]
  return starts.map((at, i) => splitLabel(text.slice(at, starts[i + 1] ?? text.length)))
}
/**
 * The brief's Options as questions. Three prose layouts reach the card today (2026-11-12 queue: 54, 2 and 10 cards):
 * `- Label: outcome - Label: outcome` (one question); `1. Header. Label: … Label: … 2. Header. …` (one question per number);
 * `"Label": outcome. "Label": outcome` (one question).
 */
export const questionsOf = (text: string): BriefQuestion[] => withRecommended(withoutRecommendsClause(rawQuestionsOf(text)))

/** docketship#272: a `Claude recommends: ...` clause a thread wrote after its last option belongs to the recommendation box, so it leaves the last option's text. */
const withoutRecommendsClause = (qs: BriefQuestion[]): BriefQuestion[] => qs.map((q) => {
  const last = q.choices.at(-1)
  if (last === undefined) return q
  const cut = (t: string): string => { const at = claudeRecommendsAt(t); return at < 0 ? t : t.slice(0, at).trim() }
  return { ...q, choices: [...q.choices.slice(0, -1), { ...last, label: cut(last.label), outcome: cut(last.outcome) }].filter((c) => c.label !== '') }
})

const rawQuestionsOf = (text: string): BriefQuestion[] => {
  const numbered = text.split(/(?:^|\s)\d+\.\s+(?=[A-Z])/).map((t) => t.trim()).filter(Boolean)
  if (/(?:^|\s)1\.\s+[A-Z]/.test(text) && numbered.length > 1) {
    return numbered.map((chunk) => {
      const at = chunk.search(/\.\s/)
      return at < 0 ? { header: chunk, choices: [] } : { header: chunk.slice(0, at), choices: choicesIn(chunk.slice(at + 1).trim()) }
    }).filter((q) => q.choices.length > 0)
  }
  if (/^\s*"/.test(text)) {
    const colon = choicesIn(text.trim())
    if (colon.length > 1) return [{ header: null, choices: colon }]
  }
  const dashed = text.split(/(?:^|\s)-\s+(?=[A-Z(])/).map((t) => t.trim()).filter(Boolean).map(splitLabel)
  if (dashed.length > 1) return [{ header: null, choices: dashed }]
  // `(1) …`, `(a) …`: one choice per marker.
  const marked = text.split(/(?:^|\s)\((?:\d+|[a-z])\)\s+/).map((t) => t.trim()).filter(Boolean)
  if (marked.length > 1) return [{ header: null, choices: marked.map(splitLabel) }]
  // `"Label" does this. "Label" does that.`: quoted labels with no colon.
  const quoted = [...text.matchAll(/(?:^|(?<=[.)]\s))"([^"]+)"\s+([^"]*?)(?=\s"|$)/g)].map((m) => ({ label: capital(m[1]!), outcome: capital((m[2] ?? '').trim()) }))
  if (quoted.length > 1) return [{ header: null, choices: quoted }]
  const labelled = choicesIn(text.trim())
  if (labelled.length > 1) return [{ header: null, choices: labelled }]
  // One sentence naming two choices: `close it now (…), or wait for X and close then.`
  const either = topLevelChoices(text)
  if (either.length > 1 && labelColon(text) < 0) return [{ header: null, choices: either.map((t) => ({ label: capital(t), outcome: '' })) }]
  return dashed.length === 0 ? [] : [{ header: null, choices: dashed }]
}

/** Lowercase words joined by single spaces; a hyphenated word stays one word, so "post-merge" is not "merge". */
const words = (t: string): string => (t.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).join(' ')
/** True when an option's label names the Recommendation's lead clause as whole words ("Ready, mark reviewed" and "Mark reviewed"). */
export const isPick = (label: string, lead: string): boolean => {
  const a = words(label)
  const b = words(lead)
  return b !== '' && a !== '' && (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `))
}

/** The longest run of whole words that fits 12 characters. */
function headerOf(text: string | null): string {
  if (text === null) return 'Decision'
  const words = text.trim().split(/\s+/)
  let out = ''
  for (const word of words) {
    const next = out === '' ? word : `${out} ${word}`
    if (next.length > 12) break
    out = next
  }
  return out === '' ? text.trim().slice(0, 12) : out
}

const GENERIC_QUESTION = 'Which option should Claude take?'

/** The questions for a brief's Options, or the reason the Options cannot become them. */
function convert(parts: { what: string; recommendation: string; options: string }): { questions: BriefQuestions } | { reason: string } {
  const groups = questionsOf(parts.options)
  if (groups.length === 0) return { reason: 'the Options have no layout the backfill reads' }
  if (groups.length > 4) return { reason: `the Options hold ${groups.length} questions, over 4` }
  const lead = firstSentence(parts.recommendation).replace(/[.?!]$/, '')
  const what = firstSentence(parts.what)
  const whatIsQuestion = what.endsWith('?') && questionLimitViolation(what) === null
  const questions = groups.map((group, index) => {
    const marked = group.choices.filter((c) => c.recommended)
    const guessed = index === 0 && marked.length === 0 ? group.choices.filter((c) => isPick(c.label, lead)) : []
    const picks = marked.length > 0 ? marked : guessed
    const pick = picks.length === 1 ? picks[0] : undefined
    const ordered = pick === undefined ? group.choices : [pick, ...group.choices.filter((c) => c !== pick)]
    const header = headerOf(group.header)
    const question = group.header !== null ? `${group.header.replace(/[.?!]$/, '')}?` : whatIsQuestion ? what : GENERIC_QUESTION
    return {
      question: questionLimitViolation(question) === null ? question : GENERIC_QUESTION,
      header,
      multiSelect: false,
      options: ordered.map((c) => ({ label: c === pick ? `${c.label} (Recommended)` : c.label, description: c.outcome })),
    }
  })
  const parsed = QuestionsSchema.safeParse(questions)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { reason: `the converted Options fail the schema (${issue?.path.join('.') ?? 'questions'}: ${issue?.message ?? 'invalid'})` }
  }
  return { questions: parsed.data }
}

/** What the backfill does with a brief comment: `has` (a valid questions comment is there), `convert` (the comment's new body, with the questions comment appended), or `remaining` (why it cannot convert). */
export type BackfillResult = { kind: 'has' } | { kind: 'convert'; body: string } | { kind: 'remaining'; reason: string }

export function backfillBody(comment: string): BackfillResult {
  const brief = parseBriefComment(comment)
  if (brief === null) return { kind: 'remaining', reason: 'the comment is not a brief' }
  if (brief.questions !== undefined) return { kind: 'has' }
  const existing = readQuestions(comment)
  if (existing.kind === 'invalid') return { kind: 'remaining', reason: `its docketship:questions comment fails the schema (${existing.reason})` }
  const result = convert(brief.parts)
  if ('reason' in result) return { kind: 'remaining', reason: result.reason }
  return { kind: 'convert', body: `${comment.trimEnd()}\n${questionsCommentText(result.questions)}` }
}

/** The owner, 2026-11-23: a card with a Run step shows the steps in place of the option that means "run it". That option is the first question's `(Recommended)` choice; a question left with no choices goes too. */
export function withoutRunOption(questions: BriefQuestion[]): BriefQuestion[] {
  const [first, ...rest] = questions
  if (first === undefined || !first.choices.some((c) => c.recommended === true)) return questions
  const choices = first.choices.filter((c) => c.recommended !== true)
  return choices.length === 0 ? rest : [{ ...first, choices }, ...rest]
}
