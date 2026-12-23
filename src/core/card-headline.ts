// docketship#212: the words a needs-you card prints for its headline and its buttons, shared by the Needs page (`src/page/needs-helpers.tsx`, `src/page/v2/needs-v2-model.ts`) and the plain-text card (`card-plain-text.ts`),
// so the two read one card the same way. Pure.
import type { BriefQuestion } from './brief-options.js'
import { bindOption, type OfferedVerb } from './option-binding.js'
import type { ActionOp, Decision } from './model.js'

/** Ops the page shows as their own buttons; open, reply and the issue links have their own controls. */
export const OP_LABEL: Record<string, string> = { settle: 'Settle', close: 'Close', 'close-pr': 'Close PR', approve: 'Approve', verify: 'Verify', answer: 'Answer in T3', review: 'Start review', 'mark-reviewed': 'Mark reviewed', resume: 'Resume', 'start-new': 'Start new', promote: 'Promote', 'retire-lesson': 'Retire', 'open-lesson': 'Open lesson' }

export const CI_WORDS: Record<string, string> = { success: 'green', failure: 'red', pending: 'pending', none: 'not reported' }
export const shortSha = (sha: string | null): string => (sha === null ? 'the head' : sha.slice(0, 7))
export const shortRef = (ref: string): string => ref.slice(ref.lastIndexOf('#'))
export const capital = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1)
/** Sentences of a brief part, so a long paragraph reads as a list. Splits after `. ` or `; ` before a capital, a backtick or a digit; keeps `e.g.` and decimals whole. */
export const sentencesOf = (text: string): string[] => text.split(/(?<=[^.]{3}[.;])\s+(?=[A-Z`(\d])/).map((t) => capital(t.trim().replace(/;$/, ''))).filter(Boolean)
export const HEADLINE_MAX = 140
export const firstSentence = (text: string): string => text.split(/(?<=[.?!])\s+(?=[A-Z`"(#])/)[0]?.trim() ?? ''
/** docketship#3792: the first sentence that ends in `?` when one follows a statement, else the first sentence. */
const askSentence = (text: string): string => {
  const sentences = text.split(/(?<=[.?!])\s+(?=[A-Z`"(#])/).map((t) => t.trim())
  return sentences.find((t) => t.endsWith('?')) ?? sentences[0] ?? ''
}
/** A closed-note lead such as `(Answered 2026-10-19, then superseded.)` is not part of the ask. */
const stripAnswered = (text: string): string => text.replace(/^\s*\(Answered[^)]*\)\s*/i, '')
export const stripLinks = (text: string): string => text.replace(/\s*\(https?:\/\/[^)]*\)/g, '').replace(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/(\d+)\S*/g, '#$1').replace(/https?:\/\/\S+/g, '').replace(/`/g, '')

/**
 * The owner, 2026-11-12: the card's headline is one short sentence: the brief's first What sentence when it fits in 140 characters (it is written for the card and is newer),
 * else the parked question's first sentence when that fits, else the first of them cut at a word. Links and code ticks drop.
 */
export const headlineOf = (question: string, briefWhat?: string): string => {
  const candidates = [briefWhat === undefined ? undefined : capital(firstSentence(stripLinks(briefWhat))), capital(askSentence(stripLinks(stripAnswered(question))))].filter((t): t is string => t !== undefined && t.trim() !== '')
  const fits = candidates.find((c) => c.length <= HEADLINE_MAX)
  if (fits !== undefined) return fits
  const one = candidates[0] ?? ''
  const cut = one.slice(0, HEADLINE_MAX)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 60)).replace(/[,;:]$/, '')}…`
}

/** The sentence with links, backticks, case, spacing and an ending mark taken out, so two spellings of one sentence compare equal. */
export const sameSentence = (a: string, b: string): boolean => {
  const plain = (t: string): string => stripLinks(t).replace(/`/g, '').replace(/\s+/g, ' ').trim().replace(/[.?!:]+$/, '').toLowerCase()
  return plain(a) === plain(b)
}

/** A text needs this many distinct words before `repeatsWords` compares it. */
const REPEAT_MIN_WORDS = 6
/** The share of the shorter text's words that the other must hold for `repeatsWords` to count a repeat. */
const REPEAT_SHARE = 0.6

/** Words that carry no fact of their own, so two sentences sharing only these do not repeat each other. */
const FILLER = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with'])

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w !== '' && !FILLER.has(w)))

/** Two texts of 6 or more distinct non-filler words each, where the other holds 60 percent of the shorter one's words. The card audit's V3 check and both card renderers use this one test. */
export const repeatsWords = (a: string, b: string): boolean => {
  const x = wordsOf(a)
  const y = wordsOf(b)
  if (x.size < REPEAT_MIN_WORDS || y.size < REPEAT_MIN_WORDS) return false
  const shared = [...x].filter((w) => y.has(w)).length
  return shared / Math.min(x.size, y.size) >= REPEAT_SHARE
}

/** After this restates what the card already prints: an option's outcome (`After <label>: <outcome>`, however short) or the recommendation. */
export const afterRepeats = (after: string, options: ReadonlyArray<{ label: string; outcome: string }>, rec: string): boolean => {
  const tail = after.replace(/^After [^:]+:\s*/, '')
  return options.some((o) => o.outcome.trim() !== '' && (sameSentence(tail, o.outcome) || repeatsWords(after, o.outcome))) || repeatsWords(after, rec)
}

/** The verbs a row offers now: its actions plus its decision's options, each with the reason its own check disables it. */
export const offeredVerbs = (rowOps: readonly string[], options: Decision['options']): OfferedVerb[] => {
  const withReason = (op: string): OfferedVerb => {
    const disabled = options.find((o) => o.op === op)?.disabled
    return disabled === undefined ? { op } : { op, disabled }
  }
  return [...new Set([...rowOps, ...options.map((o) => o.op)])].map(withReason)
}

/** The verbs the card's choices press (docketship#3694): a choice bound to Mark reviewed is that decision's one control, so the row's own Mark reviewed button drops out. */
const pressedByChoices = (questions: readonly BriefQuestion[], options: Decision['options']): Set<string> => {
  const offered = offeredVerbs([], options)
  const ops = new Set<string>()
  for (const q of questions) for (const c of q.choices) { const bound = bindOption(c, offered); if (bound.kind === 'verb') ops.add(bound.op) }
  return ops
}
/** The row's own buttons. When the card's choices act (the row takes text), the hub's generic Answer and Reply would repeat them and drop out, and so does a verb a choice already presses. */
export function rowButtons(d: Decision, questions: BriefQuestion[], textOp: ActionOp | null): { hasChoices: boolean; rest: Decision['options'] } {
  const hasChoices = questions.length > 0 && textOp !== null
  const pressed = hasChoices ? pressedByChoices(questions, d.options) : new Set<string>()
  return { hasChoices, rest: d.options.filter((o) => (o.op !== 'reply' || o.text !== undefined) && !(hasChoices && (o.op === 'answer' || o.op === 'answer-with-text')) && !pressed.has(o.op)) }
}

/** `story:acme/prediction#2179` as `2179`. */
export const keyNumber = (key: string | undefined): string | null => (key === undefined ? null : /#(\d+)$/.exec(key)?.[1] ?? null)

/** A headline that is only a short question (`Start one?`) names no subject; it leads with the row's title, else its ref. Any other headline is returned as it is. */
export function withSubject(headline: string, row: { title?: string | undefined; key?: string | undefined }): string {
  const bare = headline.trim().endsWith('?') && headline.trim().split(/\s+/).length <= 3
  if (!bare) return headline
  const subject = (row.title ?? '').trim() !== '' ? row.title!.trim() : keyNumber(row.key) === null ? '' : `#${keyNumber(row.key)}`
  return subject === '' || headline.toLowerCase().includes(subject.toLowerCase()) ? headline : `${subject}: ${headline}`
}

/** What the card holds, as `doThisCaption` reads it: the decision, its questions, the questions after a Run block, whether it has one, and the row buttons the card prints. */
export interface CaptionInput { d: Decision | null; questions: readonly BriefQuestion[]; instead: readonly BriefQuestion[]; hasRun: boolean; hasChoices: boolean; rest: Decision['options']; textOp: ActionOp | null }

/**
 * docketship#274: the words over the DO THIS controls, each true of what the card draws. A card with a radio group says to select and confirm; a card of several questions says to pick every answer and send;
 * a card whose row takes no text says so; any other card tells the owner to act or reply.
 */
export function doThisCaption({ d, questions, instead, hasRun, hasChoices, rest, textOp }: CaptionInput): string {
  const plain = d === null || (d.task === undefined && d.lesson === undefined)
  const single = (qs: readonly BriefQuestion[]): boolean => qs.length === 1 && qs[0]!.multi !== true && textOp !== null && qs[0]!.choices.length > 1
  // An approved card draws its own options and neither the questions nor the row buttons.
  const free = d !== null && plain && d.approved === undefined
  const radio = d !== null && plain && ((d.approved !== undefined && d.approved.options.length > 1) || (free && ((!hasRun && single(questions)) || single(instead) || (!hasChoices && rest.filter((o) => o.op !== 'accept-item').length > 1))))
  if (radio) return 'SELECT ONE, THEN CONFIRM'
  const several = (qs: readonly BriefQuestion[]): boolean => qs.length > 1 || qs[0]?.multi === true
  if (free && (several(questions) || several(instead)) && textOp !== null) return 'PICK YOUR ANSWERS, THEN SEND'
  return textOp === null ? 'THIS CARD TAKES NO TEXT' : 'ACT OR REPLY BELOW'
}
