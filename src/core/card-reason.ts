// docketship#200: a card with no written recommendation, once TypeSafe kept a pick for it, shows a reason and an After this sentence that Claude Haiku wrote from the card's facts.
// This module builds the Messages API request, reads the reply and lays the text over the card. It makes no call. Pure.
import { diffStat } from './card-insight.js'
import type { Decision, RecommendationRead } from './model.js'
import type { Owner } from './owner.js'
import { legacySecondPerson, NOT_VOCATIVE } from './legacy-second-person.js'
import { mentionsOf, THE_OWNER, usableLogin } from './owner-mentions.js'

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

/** After the owner's name, these nouns make "the owner" a possessive: `the owner step` reads `your step`. */
const OWNED_NOUNS = ['item', 'step', 'check', 'input', 'brief', 'question', 'card', 'section']

/** The length of `'s` or `’s` at the start of `rest` when the `s` ends a word, else 0. */
const possessiveLength = (rest: string): number => ((rest.startsWith("'s") || rest.startsWith('\u2019s')) && !/\w/.test(rest[2] ?? '') ? 2 : 0)

/** True when `rest` opens with one of OWNED_NOUNS (or its plural) after a space, as a whole word. */
function opensWithOwnedNoun(rest: string): boolean {
  const word = rest.replace(/^\s+/, '')
  if (word.length === rest.length) return false
  const first = (word.split(/\W/)[0] ?? '').toLowerCase()
  return OWNED_NOUNS.some((noun) => first === noun || first === `${noun}s`)
}

/** `you` or `your` with a capital when it opens the text in capitals or opens a sentence. */
function youWord(word: string, before: string, textOpensUpper: boolean): string {
  let k = before.length
  while (k > 0 && /\s/.test(before[k - 1]!)) k--
  const opensSentence = before === '' ? textOpensUpper : k > 0 && k < before.length && '.!?'.includes(before[k - 1]!)
  return opensSentence ? `${word[0]!.toUpperCase()}${word.slice(1)}` : word
}

/**
 * REGEX-247: the text with each of `names` (and the GitHub `login`, when given) written as "you" ("your" for a possessive), a sentence-opening "You" capitalized.
 * It changes no verb: a brief and an AskUserQuestion reject third-person text at write time (`brief-check.ts`, `ask-gate.ts`), so the text that reaches a card is already second person.
 * Text written before that gate (`Alex runs`) reads `You runs`. "the owner" matches in any case; every other name matches as written.
 */
function youFor(text: string, names: readonly string[], login: string | undefined): string {
  const found = mentionsOf(text, [...names, THE_OWNER], login)
  if (found.length === 0) return text
  const opensUpper = /^\s*\p{Lu}/u.test(text)
  let out = ''
  let from = 0
  for (const m of found) {
    out += text.slice(from, m.start)
    const rest = text.slice(m.end)
    // docketship#292: a name that opens a sentence or follows a label's colon, then a comma and a lowercase word, is a form of address (`Dana, a path is missing.`). It is dropped, not written as "You,".
    const before = text.slice(0, m.start).trimEnd()
    const next = /^,\s+([a-z][\w'-]*)/.exec(rest)
    const lead = before === '' ? 'start' : '.!?'.includes(before.slice(-1)) ? 'sentence' : before.endsWith(':') ? 'label' : null
    if (lead !== null && next !== null && !NOT_VOCATIVE.has(next[1]!) && /^\s/.test(out.slice(-1) || ' ')) {
      const at = m.end + rest.indexOf(next[1]!)
      out += lead === 'sentence' || (lead === 'start' && opensUpper) ? text.charAt(at).toUpperCase() : text.charAt(at)
      from = at + 1
      continue
    }
    const own = possessiveLength(rest)
    const possessive = own > 0 || (m.name === THE_OWNER && opensWithOwnedNoun(rest))
    out += youWord(possessive ? 'your' : 'you', out, opensUpper)
    from = m.end + own
  }
  return out + text.slice(from)
}

/**
 * The text with the owner's full name, first name and GitHub login written as "you" ("your" for a possessive) and a sentence-opening "You" capitalized.
 * The default owner ("the owner") names no one and leaves the text as it was. Haiku copies names from thread text, so the hub applies this to what it sends and to what Haiku returns.
 */
export function secondPerson(text: string, owner: Owner | undefined): string {
  if (owner === undefined) return text
  const names = [owner.name, owner.name.split(/\s+/)[0] ?? ''].filter((n) => n.length >= 2 && n.toLowerCase() !== THE_OWNER && n.toLowerCase() !== 'the')
  const login = usableLogin(owner.login)
  return names.length === 0 && login === undefined ? text : youFor(text, names, login)
}

const cut = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text)

/** The Messages API request for one read: the card's question and why, the picked option, the thread's last message, the PR body and the diff stat. */
export function reasonRequest(read: RecommendationRead, picked: RecommendationRead['options'][number], owner?: Owner): CardReasonRequest {
  // The thread's text and the PR body are stored text, which may still name the owner in the third person (legacy-second-person.ts).
  const you = (text: string): string => legacySecondPerson(text, owner)
  const parts = [
    `The card asks the owner:\n${cut(you(read.question))}`,
    read.why.trim() === '' ? '' : `Why it is the owner's:\n${cut(you(read.why))}`,
    `The option the owner should take:\n${picked.label}: ${you(picked.outcome)}`,
    read.thread === undefined ? '' : `The thread's last message:\n${cut(you(read.thread))}`,
    read.prBody === undefined ? '' : `The pull request body:\n${cut(you(read.prBody))}`,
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

/** The reason and after of a Messages API reply, with the owner's name written as "you". Throws (naming the cause) on a refusal, a cut-off reply, a reply with no text block, text that is not JSON, or an empty field. */
export function readReason(message: unknown, owner?: Owner): CardReason {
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
  return { reason: secondPerson((json!.reason as string).trim(), owner), after: secondPerson((json!.after as string).trim(), owner) }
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
