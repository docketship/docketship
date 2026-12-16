// REGEX-244 (epic #237): a thread's recommendation and options as a typed payload, the `<!-- docketship:questions [...] -->` comment a brief already carries (AskUserQuestion's `questions` shape).
// The option whose label ends in `(Recommended)` is the thread's pick and its `description` is the reason. A comment that is not JSON or fails the schema is no payload, and never falls back to a prose line:
// the prose form (`Claude recommends ...`, `Options: (a) ...`) is read by `src/core/legacy-recommendation.ts` only when the text holds no `docketship:questions` comment at all. Pure; no regex.
import { QuestionsSchema, type BriefQuestions } from './brief.js'
import type { ParkedOption, ParkedQuestion } from './legacy-recommendation.js'

const COMMENT_OPEN = '<!--'
const COMMENT_CLOSE = '-->'
const MARKER_NAME = 'docketship:questions'
const PICK_SUFFIX = '(recommended)'

/** The JSON text of the first `docketship:questions` comment in the text, or null when it holds none. The comment may be closed by the first `-->` (a `-->` inside the JSON is escaped when a brief writes it). */
function markerJson(text: string): string | null {
  for (let at = text.indexOf(COMMENT_OPEN); at !== -1; at = text.indexOf(COMMENT_OPEN, at + 1)) {
    const body = text.slice(at + COMMENT_OPEN.length).trimStart()
    if (!body.startsWith(MARKER_NAME) || body.length === MARKER_NAME.length || body[MARKER_NAME.length]!.trim() !== '') continue
    const close = body.indexOf(COMMENT_CLOSE)
    return close === -1 ? null : body.slice(MARKER_NAME.length, close).trim()
  }
  return null
}

/** True when the text holds a `docketship:questions` comment, valid or not. A bad comment is a payload of nothing: the prose readers do not read a text that carries one. */
export const hasQuestionsMarker = (text: string): boolean => markerJson(text) !== null

/** The questions of the text's `docketship:questions` comment; null when it has no such comment, the comment is not JSON, or the JSON fails the questions schema. */
export function questionsIn(text: string): BriefQuestions | null {
  const json = markerJson(text)
  if (json === null) return null
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return null
  }
  const parsed = QuestionsSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** The option label without its `(Recommended)` suffix, and whether it had one. */
function pickOf(label: string): { label: string; picked: boolean } {
  const trimmed = label.trim()
  const picked = trimmed.toLowerCase().endsWith(PICK_SUFFIX)
  return { label: picked ? trimmed.slice(0, -PICK_SUFFIX.length).trim() : trimmed, picked }
}

export interface PayloadRecommendation {
  /** The question the option answers, as the thread wrote it. */
  question: string
  /** The recommended option's label, without `(Recommended)`. */
  option: string
  /** The recommended option's description: the fact behind the pick. */
  reason: string
}

/** The first option marked `(Recommended)` in the questions, with the question it answers and its reason; null when no option is marked. */
export function recommendationOf(questions: BriefQuestions): PayloadRecommendation | null {
  for (const q of questions) {
    for (const o of q.options) {
      const { label, picked } = pickOf(o.label)
      if (picked) return { question: q.question.trim(), option: label, reason: o.description.trim() }
    }
  }
  return null
}

/** The recommendation the text's payload states, as the card's sentence (`<option>. <reason>.`); null when the text holds no payload or the payload marks no option. */
export function payloadRecommendationText(text: string): string | null {
  const questions = questionsIn(text)
  const rec = questions === null ? null : recommendationOf(questions)
  if (rec === null) return null
  const reason = rec.reason.endsWith('.') || rec.reason.endsWith('!') || rec.reason.endsWith('?') ? rec.reason : `${rec.reason}.`
  return `${rec.option}. ${reason}`
}

/**
 * A parked bullet that carries a payload, as the parts the card draws: the first question with two or more options. The question text stays as the thread wrote it, so a prompt of several
 * sentences keeps its declarative sentences and gains no `?`. Null when the text holds no payload, or no question of it has two options.
 */
export function parkedFromPayload(raw: string): ParkedQuestion | null {
  const questions = questionsIn(raw)
  const asked = questions?.find((q) => q.options.length >= 2)
  if (asked === undefined) return null
  const read = asked.options.map((o) => ({ ...pickOf(o.label), description: o.description.trim() }))
  const options: ParkedOption[] = read.map((o, i) => ({ letter: String.fromCharCode(97 + i), label: o.label, text: `${o.label}: ${o.description}` }))
  const at = read.findIndex((o) => o.picked)
  return {
    question: asked.question.trim(),
    context: '',
    options,
    recommended: at === -1 ? null : options[at]!.letter,
    reason: at === -1 ? null : read[at]!.description,
    stated: null,
    fallback: null,
  }
}
