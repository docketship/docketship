// docketship#3244: what `docketship brief post` checks in a `## For the owner` block before it stores the block. Pure: a block in, a list of problems out.
// Each problem names the text it objects to, so the thread that wrote the block can fix that text.
import { parseOwnerBrief, readQuestions, type BriefQuestions } from './brief.js'
import { parseOwnerRun, runLabelOf } from './owner-run.js'
import { questionsOf } from './brief-options.js'
import { firstSentence, questionLimitViolation } from './question-limits.js'
import { currentOwner } from './owner.js'
import { mentionsOf, ownerNameList, usableLogin } from './owner-mentions.js'

/** The brief's `What:` first sentence, which the card shows as its headline. */
const WHAT_MAX = 140
const RECOMMENDED_SUFFIX = / \(Recommended\)$/

/** One question's options as the check reads them: each label without its marker, and the label marked `(Recommended)` (null when none is). */
interface OptionGroup { labels: string[]; recommended: string | null }

/** The groups of a `docketship:questions` array. */
export const groupsOfQuestions = (questions: BriefQuestions): OptionGroup[] =>
  questions.map((q) => ({ labels: q.options.map((o) => o.label.replace(RECOMMENDED_SUFFIX, '')), recommended: q.options.find((o) => RECOMMENDED_SUFFIX.test(o.label))?.label.replace(RECOMMENDED_SUFFIX, '') ?? null }))

/** The groups of a brief's prose Options, read by the one parser the needs card uses. */
export const groupsOfProse = (options: string): OptionGroup[] =>
  questionsOf(options).map((q) => ({ labels: q.choices.map((c) => c.label), recommended: q.choices.find((c) => c.recommended === true)?.label ?? null }))

/**
 * docketship#3454: the three rules that tie a Recommendation to its options. Every question holds at least 2 options; some option is marked `(Recommended)`;
 * the Recommendation opens with that option's label word for word. Each problem names the text it objects to, so the thread that wrote the brief can fix that text.
 */
export function recommendationProblems(recommendation: string, groups: readonly OptionGroup[]): string[] {
  const thin = groups.length === 0 ? 0 : Math.min(...groups.map((g) => g.labels.length))
  if (thin < 2) {
    return [`the Options hold fewer than 2 options (the parser reads ${groups.length === 0 ? 'none' : thin}): write one \`Label: outcome\` item per option, or a docketship:questions comment with 2 to 4 options per question`]
  }
  const label = groups.find((g) => g.recommended !== null)?.recommended ?? null
  const lead = firstSentence(recommendation)
  if (label === null) {
    return [`the recommendation names no option: the Recommendation opens with "${lead}" and none of the Options is marked (Recommended); end the label of the option it names with (Recommended), put that option first, and open the Recommendation with that label word for word`]
  }
  const opens = recommendation.startsWith(label) && !/^[\p{L}\p{N}]/u.test(recommendation.slice(label.length))
  return opens ? [] : [`the Recommendation opens with "${lead}" but the option marked (Recommended) is "${label}"; open the Recommendation with that label word for word`]
}

/** A `cd` to an absolute path, a `~` path or a `$HOME` path: the only forms that work from any terminal (reqts/needs-card-visual-audit.md, V8). */
const ABSOLUTE_CD = /^cd\s+["']?(\/|~|\$HOME\/)/

/** The owner, 2026-11-23: the paste block names where it runs from, and from any terminal (V8, 2026-12-22). The problem when the block's first command is not a `cd` to an absolute or `~` path; an empty list when it is, or when the block holds no Run. */
function runCdProblems(block: string): string[] {
  // The Run part is the last part of a brief, so the check reads from its label on; a shell fence in Evidence is not part of it.
  const lines = block.split('\n')
  const at = lines.findIndex((l) => runLabelOf(l) !== null)
  if (at < 0) return []
  const first = parseOwnerRun(lines.slice(at).join('\n'))?.commands.find((c) => !c.startsWith('#'))
  if (first === undefined || ABSOLUTE_CD.test(first)) return []
  return [`the Run block's first command is \`${first}\`: start the block with a \`cd\` line into an absolute path or a \`~/\` path, so it works from any terminal (\`cd ~\` for a step that runs from any directory)`]
}

/** The brief parts the card shows to its reader as written to "you". Evidence quotes logs and comments, and Run holds commands, so neither is read. */
const READER_PARTS = ['what', 'why', 'recommendation', 'options'] as const

/** REGEX-247: a problem for each reader text that names the owner in the third person. The text a card shows is written to "you" at write time, so the card page rewrites no verb. */
function thirdPersonProblems(texts: ReadonlyArray<{ where: string; text: string }>): string[] {
  const owner = currentOwner()
  const names = ownerNameList([owner.name])
  const login = usableLogin(owner.login)
  return texts.flatMap(({ where, text }) => {
    const first = mentionsOf(text, names, login)[0]
    if (first === undefined) return []
    return [`the ${where} names ${first.name} in the third person ("${first.found}"): write to the reader as "you"`]
  })
}

/** Every problem in the block; an empty list means the block may be stored. A block with no `docketship:questions` comment has its prose Options read by `questionsOf`. */
export function checkBrief(block: string): string[] {
  const problems: string[] = []
  const parts = parseOwnerBrief(block)
  if (parts !== null) {
    const what = firstSentence(parts.what)
    if (what.length > WHAT_MAX) problems.push(`the first sentence of What is ${what.length} characters, over ${WHAT_MAX}: "${what}"`)
  }
  const read = readQuestions(block)
  if (read.kind === 'invalid') {
    problems.push(`the docketship:questions comment fails its schema (${read.reason})`)
    return problems
  }
  if (read.kind === 'ok') {
    for (const q of read.questions) {
      const bad = questionLimitViolation(q.question)
      if (bad !== null) problems.push(bad)
    }
  }
  problems.push(...runCdProblems(block))
  const readerTexts = [
    ...(parts === null ? [] : READER_PARTS.map((part) => ({ where: part === 'options' ? 'Options' : part[0]!.toUpperCase() + part.slice(1), text: parts[part] }))),
    ...(read.kind === 'ok' ? read.questions.flatMap((q) => [{ where: 'question', text: q.question }, ...q.options.flatMap((o) => [{ where: 'option label', text: o.label }, { where: 'option description', text: o.description }])]) : []),
  ]
  problems.push(...thirdPersonProblems(readerTexts))
  if (parts !== null) problems.push(...recommendationProblems(parts.recommendation, read.kind === 'ok' ? groupsOfQuestions(read.questions) : groupsOfProse(parts.options)))
  return problems
}
