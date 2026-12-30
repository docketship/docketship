// REGEX-247: the frozen conjugator for third-person text written before a brief and an AskUserQuestion rejected it at write time (`brief-check.ts`, `ask-gate.ts`).
// A story, a `## Parked` bullet or a thread message already stored in an open issue (`Alex runs the suite`, `the owner decides`) reads as written; the card page writes the name as "you" and puts the verb after it in agreement.
// The one file that holds these patterns; scripts/lint-regex-baseline.json allowlists it. New text is second person, and `card-reason.ts` only redacts names.
import { mentionsOf, vocativeComma } from './owner-mentions.js'
import type { Owner } from './owner.js'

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
 * docketship#292: the text without each greeting to the owner (`Dana, a read-only path does not exist.` reads `A read-only path does not exist.`). The scan is plain character logic
 * (`vocativeComma`); "the owner" is never a greeting, so it stays out of the name list.
 */
function withoutGreetings(text: string, names: readonly string[], login: string | undefined): string {
  let out = ''
  let from = 0
  let upperNext = false
  const add = (piece: string): void => {
    if (piece === '') return
    out += upperNext ? `${piece[0]!.toUpperCase()}${piece.slice(1)}` : piece
    upperNext = false
  }
  for (const m of mentionsOf(text, names.filter((n) => n.toLowerCase() !== 'the owner'), login)) {
    add(text.slice(from, m.start))
    const greeting = vocativeComma(out, text.slice(m.end), m.found, false)
    if (greeting === null) {
      add(text.slice(m.start, m.end))
      from = m.end
    } else {
      upperNext = greeting.capitalizeNext
      from = m.end + greeting.skip
    }
  }
  add(text.slice(from))
  return out
}

/**
 * The text with each of `names` (and the GitHub `login`, when given) written as "you" ("your" for a possessive), the verb after a subject "you" in agreement,
 * and a sentence-opening "You" capitalized. "the owner" matches in any case; every other name matches as written.
 */
function legacyYouFor(raw: string, names: readonly string[], login: string | undefined): string {
  // docketship#235: the verb after `scope rules` is plural (`scope rules reserve`), whoever the owner is.
  const scoped = raw.replace(SCOPE_RULES_VERB, (_m, verb: string) => `scope rules ${verb.slice(0, -1)}`)
  const sorted = [...names].sort((a, b) => b.length - a.length)
  if (sorted.length === 0 && login === undefined) return scoped
  const text = withoutGreetings(scoped, sorted, login)
  let out = text.replace(/\bthe owner(?=\s+(?:items?|steps?|checks?|inputs?|briefs?|questions?|cards?|sections?|note|comment|decisions?)\b)/gi, `${MARK}your${MARK}`)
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
export function legacySecondPerson(text: string, owner: Owner | undefined): string {
  if (owner === undefined) return text
  const names = [owner.name, owner.name.split(/\s+/)[0] ?? ''].filter((n) => n.length >= 2 && n.toLowerCase() !== 'the owner' && n.toLowerCase() !== 'the')
  const login = owner.login.length >= 2 && owner.login !== 'owner' ? owner.login : undefined
  return legacyYouFor(text, names, login)
}

/** docketship#207: the text with each of `names` written as "you" (the same rewrite as `legacySecondPerson`, for names the caller already holds). "the owner" is among them when the caller adds it. */
export const legacySecondPersonNames = (text: string, names: readonly string[]): string => legacyYouFor(text, names, undefined)

