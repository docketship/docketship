// reqts/card-contract.md: what a needs-you card must hold. Pure. The Needs page reads a card through `cardQuestions`, `cardRecommendation` and `choicesPicked`, and the hub checks the same card with `cardContractProblems`, so the two agree.
import { isPick, questionsOf, RECOMMENDED, type BriefQuestion } from './brief-options.js'
import { CLASS_WORDS } from './decision.js'
import { afterClaudeRecommends, claudeRecommendsAt } from './card-text.js'
import type { Decision } from './model.js'

const capital = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1)

/** The hub's sentences for a card whose thread named no pick; the card shows one "No recommendation" line in their place. */
const STAND_IN = /gave no recommendation|settle no pick|card['’]s default is/i
/** The page's old "why" boilerplate for a story marked as needing input. */
const BOILERPLATE = /Answer: a thread takes your answer/i

/** docketship#235: a thread writes `(Recommended)` after the option it names; the card's own box already says it is the recommendation. */
const WRITTEN_MARK = /\s*\(Recommended\)/gi

const recommendationOf = (written: string): { lead: string; rest: string } => {
  // docketship#272: the box says `Claude recommends:` itself, so a written `Claude recommends` prefix does not print twice.
  const text = (afterClaudeRecommends(written.trim()) ?? written).replace(WRITTEN_MARK, '').replace(/ {2,}/g, ' ').trim()
  const at = text.search(/\.\s/)
  return at < 0 ? { lead: capital(text.replace(/\.$/, '')), rest: '' } : { lead: capital(text.slice(0, at)), rest: text.slice(at + 1).trim() }
}

/** The owner, 2026-11-18: one recommendation per card. An approved card's, else the brief's, else the decision's; null when empty or a stand-in. */
export interface CardRec { lead: string; rest: string; /** docketship#55: the label of a recommendation the hub drafted; absent on the thread's own. */ drafted?: string; /** docketship#274: the recommendation is the card's own `(Recommended)` choice hoisted into the box, not a line the thread wrote. */ fromChoice?: boolean }
export function cardRecommendation(d: Decision): CardRec | null {
  const usable = (t: string | undefined): t is string => t !== undefined && t.trim() !== '' && !STAND_IN.test(t)
  // docketship#272, #274: an approve card shows its own recommendation (the one its card was approved with) ahead of the brief's, which may be older.
  const approved = d.approved?.recommendation
  if (usable(approved)) return recommendationOf(approved.replaceAll('<code>', '`').replaceAll('</code>', '`'))
  const brief = d.brief?.recommendation
  if (usable(brief)) return recommendationOf(brief)
  // docketship#274: a `Claude recommends:` clause after the last option leaves that option's text for the box (`questionsOf`), so the box reads it from the brief's options when the brief's own field is empty.
  if (d.brief !== undefined) {
    const at = claudeRecommendsAt(d.brief.options)
    const clause = at < 0 ? undefined : d.brief.options.slice(at)
    if (usable(clause) && usable(afterClaudeRecommends(clause) ?? undefined)) return recommendationOf(clause)
  }
  if (usable(d.recommendation)) return { ...recommendationOf(d.recommendation), ...(d.recommendationDrafted !== undefined ? { drafted: d.recommendationDrafted } : {}) }
  // The rationale of the one option a thread marked `(Recommended)` is the card's recommendation when nothing else is written. Several questions with one marked choice each give one line naming every pick.
  const questions = cardQuestions(d)
  const picks = (questions.length === 1 ? questions : questions.filter((q) => q.multi !== true)).flatMap((q) => {
    const marked = q.choices.filter((c) => c.recommended === true)
    return marked.length === 1 && marked[0]!.label.trim() !== '' ? [{ q, c: marked[0]! }] : []
  })
  if (picks.length === 1) return { lead: capital(picks[0]!.c.label.trim()), rest: picks[0]!.c.outcome.trim(), fromChoice: true }
  if (picks.length > 1) return { lead: picks.map(({ q, c }) => (q.header === null ? c.label : `${q.header}: ${c.label}`)).join('; '), rest: '', fromChoice: true }
  return null
}

/** A decision's structured questions as the card's choice groups. A header T3 left empty is dropped, so the answer line falls back to "Question n". */
function choicesOf(structured: NonNullable<Decision['questions']>): BriefQuestion[] {
  return structured.map((q) => ({ header: q.header === '' ? null : q.header, question: q.question, multi: q.multiSelect, choices: q.options.map((o) => ({ label: o.label.replace(RECOMMENDED, ' ').trim(), outcome: o.description, ...(o.op === undefined ? {} : { op: o.op }), ...(RECOMMENDED.test(o.label) ? { recommended: true } : {}) })) }))
}

/** The card's questions: the thread's structured ones, else the brief's options. */
export function cardQuestions(d: Decision): BriefQuestion[] {
  if (d.questions !== undefined && d.questions.length > 0) return choicesOf(d.questions)
  return d.brief === undefined ? [] : questionsOf(d.brief.options)
}

/** Whether any option of the card's questions carries Claude's pick: a `(Recommended)` mark, or, for one question, the recommendation's lead naming it. */
export function choicesPicked(questions: BriefQuestion[], rec: CardRec | null): boolean {
  if (questions.some((q) => q.choices.some((c) => c.recommended === true))) return true
  // docketship#55 / #182 / #207: a recommendation marks no option; it names the option only as its lead. That holds for a model-drafted one too, whose lead is the label of the option the model picked.
  return questions.length === 1 && rec !== null && questions[0]!.choices.some((c) => isPick(c.label, rec.lead))
}

const TAG = new RegExp(`^(?:HIGH:|(?:${Object.keys(CLASS_WORDS).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}|physics|spec-approval)\\.\\s)`, 'i')

/** The ways a decision breaks the card contract; empty when it holds. `actions` are the row's own, and an option naming an op outside them breaks it. A task card has no options to pick from, so only the text rules apply to it. */
export function cardContractProblems(d: Decision, actions?: ReadonlyArray<{ op: string }>): string[] {
  const out: string[] = []
  // docketship#3791: an option naming an op the row does not offer binds as text and starts a thread instead of the action.
  if (actions !== undefined) {
    const offered = new Set(actions.map((a) => a.op))
    const named = [...d.options.map((o) => o.op as string), ...(d.questions ?? []).flatMap((q) => q.options.flatMap((o) => (o.op === undefined ? [] : [o.op])))]
    for (const op of new Set(named)) if (!offered.has(op)) out.push(`an option names ${op}, which is not offered by the row's actions`)
  }
  if (d.question.trim() === '') out.push('empty question')
  else if (TAG.test(d.question.trim())) out.push(`headline starts with a class tag: ${d.question.trim().slice(0, 40)}`)
  const texts = [d.recommendation, d.brief?.recommendation, d.why].filter((t): t is string => t !== undefined)
  if (texts.some((t) => STAND_IN.test(t))) out.push('a stand-in stands for the recommendation')
  if ([d.question, d.why, ...(d.brief === undefined ? [] : [d.brief.what, d.brief.why, d.brief.recommendation, d.brief.options])].some((t) => BOILERPLATE.test(t))) out.push('boilerplate "Answer: a thread takes your answer"')
  if (d.task !== undefined) return out
  const questions = cardQuestions(d)
  const marked = questions.map((q) => q.choices.filter((c) => c.recommended === true))
  if (marked.some((m) => m.length > 1)) out.push('a question marks more than one (Recommended) option')
  const rec = cardRecommendation(d)
  if (questions.length === 1 && rec !== null && rec.drafted === undefined) {
    const lead = questions[0]!.choices.filter((c) => isPick(c.label, rec.lead))
    const [one] = marked[0] ?? []
    if (one !== undefined && lead.length > 0 && !lead.includes(one)) out.push('the recommendation leads with a different option than the marked one')
  }
  // docketship#233: a single-select question with a recommendation that names none of its choices highlights no pick, so the card shows an unbound recommendation.
  if (d.run === undefined && d.ownerRun === undefined && questions.length === 1 && questions[0]!.multi !== true && rec !== null && !choicesPicked(questions, rec)) out.push('the recommendation names none of the choices')
  if (d.pick !== undefined && marked.some((m) => m.some((c) => c.op !== undefined && c.op !== d.pick))) out.push('the card pick and the (Recommended) option name different actions')
  return out
}
