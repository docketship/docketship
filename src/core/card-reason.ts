// docketship#200: a card with no written recommendation, once TypeSafe kept a pick for it, shows a reason and an After this sentence that Claude Haiku wrote from the card's facts.
// This module builds the Messages API request, reads the reply and lays the text over the card. It makes no call. Pure.
import { diffStat } from './card-insight.js'
import type { Decision, RecommendationRead } from './model.js'
import type { Owner } from './owner.js'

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

/** Third-person verbs that change form after "you". */
const AGREE: Record<string, string> = { has: 'have', is: 'are', was: 'were', does: 'do', "hasn't": "haven't", "isn't": "aren't", "wasn't": "weren't", "doesn't": "don't" }
/** Words before the owner's name that make the name an object, so the word after it is no verb of the owner's. */
const OBJECT_BEFORE = /(?:^|\s)(?:on|to|for|from|with|by|at|of|about|than|ask|asks|tell|tells|let|lets|ping|pings)\s*$/i
const MARK = '\u0000'
/** docketship#235: the tracker's `## Won't` section reads as the plural noun `scope rules`, so its verb is plural. */
const SCOPE_RULES_VERB = /\bscope rules (reserves|bars|forbids|keeps|requires)\b/gi
/** An object-side word after a verb: the verb in front of it is a verb (`and confirms that`), not a noun (`and tests`). */
const OBJECT_SIDE = '(?=\\s+(?:that|the|a|an|it|this|these|those|each|every|all|your|whether|if|on|in|to|for|with|from|after|before)\\b)'
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The verb form after "you": `has` becomes `have`, `needs` becomes `need`, `applies` becomes `apply`. Other words stay. */
function agree(word: string): string {
  const fixed = AGREE[word]
  if (fixed !== undefined) return fixed
  if (!/^[a-z]+s$/.test(word) || /(?:ss|us|is|as)$/.test(word)) return word
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (/(?:ch|sh|x|o)es$/.test(word)) return word.slice(0, -2)
  return word.slice(0, -1)
}

/** The word after a sentence-opening "you" that a question flips: "Does you" becomes "Do you". */
const QUESTION_VERB: Record<string, string> = { does: 'do', is: 'are', has: 'have', was: 'were' }
/** `Does` becomes `Do`, `DOES` becomes `DO`, `does` becomes `do`. */
const flipped = (verb: string): string => {
  const to = QUESTION_VERB[verb.toLowerCase()]!
  return verb === verb.toUpperCase() ? to.toUpperCase() : verb[0] === verb[0]!.toUpperCase() ? `${to[0]!.toUpperCase()}${to.slice(1)}` : to
}

/**
 * The text with each of `names` (and the GitHub `login`, when given) written as "you" ("your" for a possessive), the verb after a subject "you" in agreement,
 * and a sentence-opening "You" capitalized. "the owner" matches in any case; every other name matches as written.
 */
function youFor(raw: string, names: readonly string[], login: string | undefined): string {
  // docketship#235: the verb after `scope rules` is plural (`scope rules reserve`), whoever the owner is.
  const text = raw.replace(SCOPE_RULES_VERB, (_m, verb: string) => `scope rules ${verb.slice(0, -1)}`)
  const sorted = [...names].sort((a, b) => b.length - a.length)
  if (sorted.length === 0 && login === undefined) return text
  let out = text.replace(/\bthe owner(?=\s+(?:items?|steps?|checks?|inputs?|briefs?|questions?|cards?|sections?)\b)/gi, `${MARK}your${MARK}`)
  if (login !== undefined) out = out.replace(new RegExp(`(?<![\\w@])@?${escape(login)}(?![\\w-])`, 'gi'), `${MARK}you${MARK}`)
  // docketship#224: a name in capitals (`ALEX RIVERA`) is the same person. A match in all lowercase stays when the name has capitals, so a first name that is also a verb (`Grant`) does not turn `grant` into "you".
  for (const name of sorted) out = out.replace(new RegExp(`(?<![\\w@])${escape(name)}(?!\\w|-\\w)`, 'gi'), (found) => (name.toLowerCase() !== 'the owner' && found === found.toLowerCase() && name !== name.toLowerCase() ? found : `${MARK}you${MARK}`))
  if (!out.includes(MARK)) return text
  out = out.replace(new RegExp(`${MARK}you${MARK}['\u2019]s(?!\\w)`, 'g'), `${MARK}your${MARK}`)
  // docketship#235: `<Name>: confirms the total` is a subject and its verb with a colon between them.
  out = out.replace(new RegExp(`${MARK}you${MARK}:\\s+([a-z]+s)\\b`, 'g'), (whole, word: string, at: number) => (OBJECT_BEFORE.test(out.slice(0, at)) ? whole : `${MARK}you${MARK} ${agree(word)}`))
  out = out.replace(new RegExp(`${MARK}you${MARK}(\\s+)([a-z]+(?:n't)?)`, 'g'), (whole, space: string, word: string, at: number) =>
    OBJECT_BEFORE.test(out.slice(0, at)) ? whole : `${MARK}you${MARK}${space}${agree(word)}`)
  // docketship#235: the verb after an adverb that follows you agrees too (`you then merges` becomes `you then merge`).
  out = out.replace(new RegExp(`(${MARK}you${MARK}\\s+(?:then|also|still|now|just|only))\\s+([a-z]+s)\\b`, 'g'), (whole, pre: string, verb: string, at: number) => (OBJECT_BEFORE.test(out.slice(0, at)) ? whole : `${pre} ${agree(verb)}`))
  // docketship#220, #235: a verb coordinated with the first by "and", "or" or ", then" in the same clause agrees too ("you open the card and confirms that" becomes "and confirm that"). It needs an object-side word after it, so a noun ("and tests") stays.
  const coordinated = new RegExp(`(\\b(?:and|or)\\s+|,\\s*then\\s+)([a-z]+s)${OBJECT_SIDE}`, 'g')
  out = out.replace(new RegExp(`${MARK}you${MARK}\\s+[a-z]+(?:n't)?(?:[^.!?;:]|\\.(?=[\\w\`]))*`, 'g'), (clause, at: number) =>
    OBJECT_BEFORE.test(out.slice(0, at)) ? clause : clause.replace(coordinated, (_w, join: string, verb: string) => `${join}${agree(verb)}`))
  out = out.replace(new RegExp(`(^|[.!?]\\s+)(Does|Is|Has|Was)(\\s+${MARK}you${MARK})`, 'gi'), (_w, lead: string, verb: string, rest: string) => `${lead}${flipped(verb)}${rest}`)
  // A text that opens in lowercase ("the owner's PR merges", an option's outcome) stays lowercase at its start; after a full stop the word always opens a sentence.
  const opensUpper = /^\s*\p{Lu}/u.test(text)
  out = out.replace(new RegExp(`(^|[.!?]\\s+)${MARK}(you|your)${MARK}`, 'g'), (_w, lead: string, word: string) => (lead === '' && !opensUpper ? word : `${lead}${word[0]!.toUpperCase()}${word.slice(1)}`))
  return out.replaceAll(MARK, '')
}

/**
 * The text with the owner's full name, first name and GitHub login written as "you" ("your" for a possessive), the verb after a subject "you" in agreement,
 * and a sentence-opening "You" capitalized. The default owner ("the owner") names no one and leaves the text as it was. Haiku copies names from thread text, so the
 * hub applies this to what it sends and to what Haiku returns.
 */
export function secondPerson(text: string, owner: Owner | undefined): string {
  if (owner === undefined) return text
  const names = [owner.name, owner.name.split(/\s+/)[0] ?? ''].filter((n) => n.length >= 2 && n.toLowerCase() !== 'the owner' && n.toLowerCase() !== 'the')
  const login = owner.login.length >= 2 && owner.login !== 'owner' ? owner.login : undefined
  return youFor(text, names, login)
}

/** docketship#207: the text with each of `names` written as "you" (the same rewrite as `secondPerson`, for names the caller already holds). "the owner" is among them when the caller adds it. */
export const secondPersonNames = (text: string, names: readonly string[]): string => youFor(text, names, undefined)

const cut = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text)

/** The Messages API request for one read: the card's question and why, the picked option, the thread's last message, the PR body and the diff stat. */
export function reasonRequest(read: RecommendationRead, picked: RecommendationRead['options'][number], owner?: Owner): CardReasonRequest {
  const you = (text: string): string => secondPerson(text, owner)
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
