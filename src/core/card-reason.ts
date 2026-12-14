// docketship#200: a card with no written recommendation, once TypeSafe kept a pick for it, shows a reason and an After this sentence that Claude Haiku wrote from the card's facts.
// This module builds the Messages API request, reads the reply and lays the text over the card. It makes no call. Pure.
import { diffStat } from './card-insight.js'
import type { Decision, RecommendationRead } from './model.js'

/** The only model that writes these lines. */
export const REASON_MODEL = 'claude-haiku-5-5'
/** The longest a thread message or PR body runs in the request, cut at the end (the cut `pickRequest` uses). */
const TEXT_MAX = 4000

const SYSTEM_PROMPT = [
  "You write the reason line for an owner's decision card.",
  'Write plain English. Put a concrete subject first and give one fact per sentence. Use no em-dashes. Do not quote the thread or the pull request.',
  'Name facts from the inputs: the checks, the diff size, what the change does and what blocks it. Name a branch only when the inputs name it.',
  'Address the owner as "you". Never write the owner\'s name or "the owner".',
  'The reason is at most two sentences and says why the picked option is the step to take. The after field is one sentence and says what happens once the owner presses that option.',
  'Reply as JSON with the fields reason and after.',
].join('\n')

export interface CardReasonRequest {
  model: typeof REASON_MODEL
  max_tokens: 1024
  system: string
  messages: [{ role: 'user'; content: string }]
  output_config: {
    effort: 'low'
    format: { type: 'json_schema'; schema: { type: 'object'; properties: { reason: { type: 'string' }; after: { type: 'string' } }; required: ['reason', 'after']; additionalProperties: false } }
  }
}

export interface CardReason {
  reason: string
  after: string
}

/** The first `n` sentences of a model's text; the prompt asks for the limit and this holds it. */
const firstSentences = (text: string, n: number): string => text.split(/(?<=[.!?])\s+(?=[A-Z"(])/).slice(0, n).join(' ').trim()

const cut = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text)

/** The Messages API request for one read: the card's question and why, the picked option, the thread's last message, the PR body and the diff stat. */
export function reasonRequest(read: RecommendationRead, picked: RecommendationRead['options'][number]): CardReasonRequest {
  const parts = [
    `The card asks the owner:\n${cut(read.question)}`,
    read.why.trim() === '' ? '' : `Why it is the owner's:\n${cut(read.why)}`,
    `The option the owner should take:\n${picked.label}: ${picked.outcome}`,
    read.thread === undefined ? '' : `The thread's last message:\n${cut(read.thread)}`,
    read.prBody === undefined ? '' : `The pull request body:\n${cut(read.prBody)}`,
    read.insight?.diff === undefined ? '' : `The diff: ${diffStat(read.insight.diff)}`,
    read.base === undefined ? '' : `The pull request merges into the ${read.base} branch.`,
  ].filter((p) => p !== '')
  return {
    model: REASON_MODEL,
    max_tokens: 1024,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: parts.join('\n\n') }],
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: { type: 'object', properties: { reason: { type: 'string' }, after: { type: 'string' } }, required: ['reason', 'after'], additionalProperties: false },
      },
    },
  }
}

/** The reason and after of a Messages API reply. Throws (naming the cause) on a refusal, a cut-off reply, a reply with no text block, text that is not JSON, or an empty field. */
export function readReason(message: unknown): CardReason {
  const m = message as { stop_reason?: unknown; content?: unknown } | null
  if (m?.stop_reason === 'refusal') throw new Error('Claude refused the card reason (stop_reason refusal)')
  if (m?.stop_reason === 'max_tokens') throw new Error('Claude cut the card reason off (stop_reason max_tokens)')
  const block = Array.isArray(m?.content) ? (m.content as Array<{ type?: unknown; text?: unknown }>).find((b) => b.type === 'text') : undefined
  if (block === undefined || typeof block.text !== 'string') throw new Error('Claude answered with no text block')
  const json = JSON.parse(block.text) as { reason?: unknown; after?: unknown } | null
  for (const field of ['reason', 'after'] as const) {
    const value = json?.[field]
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`Claude answered with no ${field}`)
  }
  return { reason: (json!.reason as string).trim(), after: (json!.after as string).trim() }
}

/**
 * The decision with Claude's lines laid over a drafted recommendation: `<picked label>. <reason>` and its After this sentence; the drafted label stays.
 * With no reason, no pick or a pick outside the options, the decision stays as it was.
 */
export function withCardReason<T extends Decision>(d: T, read: RecommendationRead, op: string | undefined, reason: CardReason | undefined): T {
  if (reason === undefined || op === undefined) return d
  const picked = read.options.find((o) => o.op === op)
  if (picked === undefined) return d
  return { ...d, recommendation: `${picked.label}. ${firstSentences(reason.reason, 2)}`, after: firstSentences(reason.after, 1) }
}
