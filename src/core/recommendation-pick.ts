// docketship#61: a drafted recommendation (docketship#55) names the option TypeSafe (https://docs.typesafe.ai/llms.txt) picked from the thread's last message and the PR body.
// Code lists the card's options as the Choice's criteria; the Choice picks one. A pick below its thresholds, an answer outside the options or a failed call leaves #55's deterministic draft, which leads with the card's first option. The pick presses nothing. Pure.
import { hashOf } from './hash.js'
import { insightQuestions, insightState } from './card-insight.js'
import type { Decision, RecommendationRead } from './model.js'

export type { RecommendationRead } from './model.js'

/** The System One model the question goes to. */
const PICK_MODEL = 'jev-latest'
/** A pick counts only at this probability for the picked option and this confidence; below either, the deterministic draft stays. */
const PICK_MIN_PROBABILITY = 0.5
const PICK_MIN_CONFIDENCE = 0.5
/** The longest a thread message or PR body runs in the request, cut at the end. */
const TEXT_MAX = 4000

const PICK_INSTRUCTIONS =
  "Which option should the owner take? Read the thread's last message and the pull request body, then pick the option that best follows from what they say is done, blocked or needed. Pick the option the facts support, not the one listed first."

const cut = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text)

/** The key a kept pick goes by: the same options, thread message and PR body are one read. */
export const pickKey = (read: RecommendationRead): string => hashOf(JSON.stringify(read))

export interface RecommendationPickRequest {
  model: string
  state: string
  questions: Record<string, { type: 'choice'; instructions: string; criteria: Record<string, string> }>
}

/** The body of the one TypeSafe call for a drafted card: the state is the thread's last message and the PR body; the Choice is over the card's options, keyed by op. */
export function pickRequest(read: RecommendationRead): RecommendationPickRequest {
  const parts = [
    read.thread === undefined ? '' : `The thread's last message:\n${cut(read.thread)}`,
    read.prBody === undefined ? '' : `The pull request body:\n${cut(read.prBody)}`,
    ...(read.insight === undefined ? [] : insightState(read.insight).map(cut)),
  ].filter((p) => p !== '')
  return {
    model: PICK_MODEL,
    state: parts.join('\n\n'),
    questions: {
      ...(read.options.length === 0 ? {} : { option: { type: 'choice' as const, instructions: PICK_INSTRUCTIONS, criteria: Object.fromEntries(read.options.map((o) => [o.op, `${o.label}: ${o.outcome}`])) } }),
      ...insightQuestions(read),
    },
  }
}

/** Reads the response: the picked op, or null when the pick is below its thresholds. Throws on an answer outside the options (`TypeSafe answered choice "merge"`), so a bad answer is never taken for a pick. */
export function readPick(json: unknown, read: RecommendationRead): string | null {
  if (read.options.length === 0) return null
  const answer = (json as { answers?: { option?: { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } } } | null)?.answers?.option
  if (answer === undefined) throw new Error('TypeSafe answered without the option answer')
  const picked = read.options.find((o) => o.op === answer.choice)
  if (picked === undefined) throw new Error(`TypeSafe answered choice ${JSON.stringify(answer.choice)}`)
  const probability = Number(answer.probabilities?.[picked.op])
  const confident = Number.isFinite(probability) && probability >= PICK_MIN_PROBABILITY && typeof answer.confidence === 'number' && answer.confidence >= PICK_MIN_CONFIDENCE
  return confident ? picked.op : null
}

const sourcesOf = (read: RecommendationRead): string => [read.thread === undefined ? '' : "the thread's last message", read.prBody === undefined ? '' : 'the PR body'].filter((s) => s !== '').join(' and ')

/**
 * The decision with the read laid over it: the recommendation leads with the option the pick names and says TypeSafe picked it, and keeps the facts of #55's draft and its label. It sets no pick, so it presses nothing.
 * With no pick (or one #55's draft cannot carry), the deterministic draft stays. The read is dropped either way.
 */
export function withRecommendationPick(d: Decision, op: string | undefined): Decision {
  const { recommendationRead: read, ...rest } = d
  if (read === undefined || op === undefined || d.recommendation === undefined || d.recommendationDrafted === undefined) return rest
  const picked = read.options.find((o) => o.op === op)
  const first = read.options[0]
  const prefix = first === undefined ? undefined : `${first.label}. `
  if (picked === undefined || prefix === undefined || !d.recommendation.startsWith(prefix)) return rest
  return { ...rest, recommendation: `${picked.label}. TypeSafe picked this option from ${sourcesOf(read)}. ${d.recommendation.slice(prefix.length)}` }
}
