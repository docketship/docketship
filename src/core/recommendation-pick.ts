// docketship#61 / #182: a card whose thread and brief wrote no recommendation shows the option TypeSafe (https://docs.typesafe.ai/llms.txt) picked from the card's question, its why, the thread's last message and the PR body.
// Code lists the card's options as the Choice's criteria and asks a companion Noul whether the picked option is the step to take (a one-option card has a certain Choice, so the Noul is what can say no).
// A pick below its thresholds, an answer outside the options or a failed call leaves the card with no recommendation: the hub writes no text of its own. The pick presses nothing. Pure.
import { hashOf } from './hash.js'
import { insightQuestions, insightState } from './card-insight.js'
import type { Decision, RecommendationRead } from './model.js'
import { firstSentence } from './question-limits.js'

export type { RecommendationRead } from './model.js'

/** docketship#55: the label a card prints beside a recommendation the hub's model read wrote. */
const DRAFTED_LABEL = 'drafted from the thread and PR'

/** The System One model the question goes to. */
const PICK_MODEL = 'jev-latest'
/** A pick counts only at this probability for the picked option, this confidence and this fit probability; below any of them the card shows no recommendation. */
const PICK_MIN_PROBABILITY = 0.5
const PICK_MIN_CONFIDENCE = 0.5
const FIT_MIN_PROBABILITY = 0.5
/** The longest a thread message or PR body runs in the request, cut at the end. */
const TEXT_MAX = 4000

const PICK_INSTRUCTIONS =
  "Which option should the owner take? Read the card's question, why it is the owner's, the thread's last message and the pull request body, then pick the option that best follows from what they say is done, blocked or needed. Pick the option the facts support, not the one listed first."
const FIT_INSTRUCTIONS = 'Is one of these options the step the owner should take now, given what the card says?'
const FIT_CRITERIA = { true: "The text supports one of the options as the owner's next step", false: 'The text does not support any option, or names a step that is not among them' }

const cut = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text)
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * docketship#197: per read object, its key. The hub asks for a card's key in `sync`, in the pick lookup and in the insight lookup on every rows compute; each serialized and hashed the read,
 * thread message and PR body included (812 ms of a 15 s `hub-resource` profile). A read is not changed after it is built, so its key is computed once.
 */
const keys = new WeakMap<RecommendationRead, string>()

/** The key a kept pick goes by: the same question, options, thread message and PR body are one read. */
export const pickKey = (read: RecommendationRead): string => {
  let key = keys.get(read)
  if (key === undefined) {
    key = hashOf(JSON.stringify(read))
    keys.set(read, key)
  }
  return key
}

interface TypeSafeQuestion {
  type: 'choice' | 'noul'
  instructions: string
  criteria: Record<string, string>
}

export interface RecommendationPickRequest {
  model: string
  state: string
  questions: Record<string, TypeSafeQuestion>
}

/** The body of the one TypeSafe call for a card: the state is the card's question and why, the thread's last message and the PR body; the Choice is over the card's options, keyed by op; the Noul asks whether any of them fits. */
export function pickRequest(read: RecommendationRead): RecommendationPickRequest {
  const parts = [
    `The card asks the owner:\n${cut(read.question)}`,
    read.why.trim() === '' ? '' : `Why it is the owner's:\n${cut(read.why)}`,
    read.story === undefined ? '' : `The story:\n${cut(read.story)}`,
    read.thread === undefined ? '' : `The thread's last message:\n${cut(read.thread)}`,
    read.prBody === undefined ? '' : `The pull request body:\n${cut(read.prBody)}`,
    ...(read.insight === undefined ? [] : insightState(read.insight).map(cut)),
  ].filter((p) => p !== '')
  return {
    model: PICK_MODEL,
    state: parts.join('\n\n'),
    questions: {
      ...(read.options.length === 0
        ? {}
        : {
            option: { type: 'choice' as const, instructions: PICK_INSTRUCTIONS, criteria: Object.fromEntries(read.options.map((o) => [o.op, `${o.label}: ${o.outcome}`])) },
            fits: { type: 'noul' as const, instructions: FIT_INSTRUCTIONS, criteria: FIT_CRITERIA },
          }),
      ...insightQuestions(read),
    },
  }
}

/** Reads the response: the picked op, or null when the pick or the option's fit is below its thresholds. Throws on an answer outside the options (`TypeSafe answered choice "merge"`), so a bad answer is never taken for a pick. */
export function readPick(json: unknown, read: RecommendationRead): string | null {
  if (read.options.length === 0) return null
  const answers = (json as { answers?: { option?: { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> }; fits?: { noul?: unknown } } } | null)?.answers
  const answer = answers?.option
  const fit = answers?.fits
  if (answer === undefined || fit === undefined) throw new Error('TypeSafe answered without the option and fits answers')
  const picked = read.options.find((o) => o.op === answer.choice)
  if (picked === undefined) throw new Error(`TypeSafe answered choice ${JSON.stringify(answer.choice)}`)
  if (typeof fit.noul !== 'number') throw new Error(`TypeSafe answered fits ${JSON.stringify(fit.noul)}`)
  const probability = Number(answer.probabilities?.[picked.op])
  const confident = Number.isFinite(probability) && probability >= PICK_MIN_PROBABILITY && typeof answer.confidence === 'number' && answer.confidence >= PICK_MIN_CONFIDENCE
  return confident && fit.noul >= FIT_MIN_PROBABILITY ? picked.op : null
}

const listOf = (items: string[]): string => (items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`)
const sourcesOf = (read: RecommendationRead): string => listOf(["the card's question", ...(read.thread === undefined ? [] : ["the thread's last message"]), ...(read.prBody === undefined ? [] : ['the PR body'])])

/** The reason a pick gives: what the option does (its outcome, one sentence), then what the model read. Two sentences; none quotes the thread or the PR. */
function reasonOf(option: RecommendationRead['options'][number], read: RecommendationRead): string {
  const effect = firstSentence(option.outcome).replace(/[.?!\s]+$/, '')
  return `${effect === '' ? '' : `${capital(effect)}. `}TypeSafe picked this from ${sourcesOf(read)}.`
}

/**
 * The decision with the read laid over it: with a pick, the recommendation names the picked option and gives its reason, and carries the draft label. It sets no pick, so it presses nothing.
 * With no pick (none kept, or one the card lacks), the card carries no recommendation and no label. The read is dropped either way.
 */
export function withRecommendationPick(d: Decision, op: string | undefined): Decision {
  const { recommendationRead: read, ...rest } = d
  if (read === undefined || op === undefined) return rest
  const picked = read.options.find((o) => o.op === op)
  if (picked === undefined) return rest
  return { ...rest, recommendation: `${picked.label}. ${reasonOf(picked, read)}`, recommendationDrafted: DRAFTED_LABEL }
}
