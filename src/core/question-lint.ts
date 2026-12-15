// docketship#57: a Needs You card opens with a question that names an action and its object. The lint fails a question with no verb or of three words or fewer
// (live on 2026-12-13: "Secret?", "PR #<N>?", "Restart OrbStack?", "Production data. The second Done-when item?"); the draft builds a replacement from the thread's own ending. Pure.
import { breaksOf, plainQuestion } from './card-text.js'

/** The fewest words a question may have. */
const MIN_WORDS = 4

/** Base forms of the verbs an owner question uses, plus the auxiliaries that open a yes/no question. There is no part-of-speech tagger here: a word that is a noun and a verb (`release`, `file`) counts as a verb. */
const VERBS = new Set(
  ('accept add allow answer apply approve ask assign be bring build bump call cancel carry change check choose claim clean clear click close commit configure confirm connect contain continue copy cover create decide decline defer delete deny deploy disable discard do drop edit enable ensure expect extend fail fetch file find finish fix flip follow force get give go grant handle have hold ignore include install is issue join keep kill land leave let link list load lock log look make mark may mean merge might mint move must name need open park pass paste pause pick pin plan post prefer press promote provide publish pull push put queue raise read rebase record reject release remove rename reopen replace reply report require reset resolve restart restore resume retire retrieve retry return revert review revoke rewrite rotate run save say schedule see select send serve set settle share ship should show sign skip split spend start stay stop submit switch sync tag take tell test think touch track trigger try turn unblock undo uninstall unpause unpublish unset update upgrade use validate verify wait want watch will wipe wire work would write can could shall am are was were has had did').split(' '),
)
/** Irregular forms the suffix rules do not reach. */
const IRREGULAR = new Set('ran went made took gave sent got gotten kept left wrote written chose chosen held built found said saw seen came became broke broken began begun'.split(' '))
/** Words that open a question and carry no verb of their own. */
const QUESTION_WORDS = new Set(['which', 'what', 'who', 'whom', 'whose', 'where', 'when', 'why', 'how', 'whether'])

/** The base forms a word may stand for: `lets`, `started`, `restarting`, `stopped`, `retries`. */
function stems(word: string): string[] {
  const out = [word, word.replace(/s$/, ''), word.replace(/es$/, ''), word.replace(/ies$/, 'y'), word.replace(/ed$/, ''), word.replace(/ed$/, 'e'), word.replace(/(.)\1ed$/, '$1'), word.replace(/ing$/, ''), word.replace(/ing$/, 'e'), word.replace(/(.)\1ing$/, '$1'), word.replace(/ied$/, 'y')]
  return out
}

/** Words that open an un-questioned clause without being its verb: determiners, prepositions, pronouns, conjunctions and adverbs. */
const NON_VERB_OPENERS = new Set(
  'the and but for not its our your their his her they them then than also onto upon about above below with from into over under after before between through during without within against among because while since until although though whether when where which what that this these those there here only still just both each every some none'.split(' '),
)
/** One of the article-like words an imperative's object opens with. */
const OBJECT_OPENER = /^(?:the|a|an|your|this|these|that|those|our|all|each|every|one|two|three)\s+\w/i

/**
 * docketship#224: an un-questioned clause that opens `<base verb> <determiner> <noun>` (`provision the staging bucket`, `whitelist the egress IP`) is a step addressed to the reader.
 * The opening word is any 3 to 18 letter word that is no determiner, preposition, pronoun or conjunction, and no `-ed`, `-ing` or third-person `-s` form (a statement about the past or about someone).
 * This replaces a list of every verb a thread might use for a step.
 */
export function isImperativeClause(text: string): boolean {
  const t = text.trim().replace(/^[*`_"'(\s]+/, '')
  if (t.includes('?')) return false
  const m = /^([A-Za-z]{3,18})\s+(.+)$/.exec(t)
  if (m === null) return false
  const word = m[1]!.toLowerCase()
  if (NON_VERB_OPENERS.has(word) || /(?:ed|ing)$/.test(word) || /[^s]s$/.test(word)) return false
  return OBJECT_OPENER.test(m[2]!)
}

const isVerb = (word: string): boolean => IRREGULAR.has(word) || stems(word).some((s) => VERBS.has(s))
const wordsOf = (text: string): string[] => (text.match(/[A-Za-z][A-Za-z'-]*/g) ?? []).map((w) => w.toLowerCase())
const countWords = (text: string): number => text.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
const lower = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1)

/** The sentences of a question's first paragraph, without their closing punctuation. A full stop inside a word (`scripts/a.sh`) does not split. */
function sentencesOf(text: string): string[] {
  return plainQuestion(breaksOf(text)).split(/(?<=[.?!])\s+/).map((s) => s.trim().replace(/[.?!:;,\s]+$/, '')).filter((s) => s !== '')
}

/** The sentence the card asks: the last one that ends in `?`, else the last one. */
function askingSentence(text: string): string {
  const plain = plainQuestion(breaksOf(text))
  const sentences = plain.split(/(?<=[.?!])\s+/).map((s) => s.trim()).filter((s) => s !== '')
  const asked = sentences.filter((s) => s.endsWith('?'))
  return (asked.at(-1) ?? sentences.at(-1) ?? '').replace(/[.?!:;,\s]+$/, '')
}

/** Why a question fails the lint; empty when it passes. The question is the whole first paragraph: a recommendation sentence before a short "Post it?" gives it the verb and the words. */
export function questionProblems(text: string): string[] {
  const plain = plainQuestion(breaksOf(text)).replace(/[.?!:;,\s]+$/, '')
  const problems: string[] = []
  const count = countWords(plain)
  if (count < MIN_WORDS) problems.push(`it has ${count} word${count === 1 ? '' : 's'}, and a question needs at least ${MIN_WORDS}`)
  if (!wordsOf(plain).some(isVerb) && !isImperativeClause(plain)) problems.push('it names no action')
  return problems
}

/** Whether a sentence opens on a verb or a question word, as an ask does (`Delete the copy`, `Should it merge`), so a statement about the past is never taken for the ask. */
export function opensAsAsk(sentence: string): boolean {
  const first = wordsOf(sentence)[0]
  return first !== undefined && (QUESTION_WORDS.has(first) || isVerb(first) || isImperativeClause(sentence))
}

/**
 * A question the hub drafts from the thread's ending when its own question fails the lint. In order:
 * the last sentence of the ending that opens as an ask and passes the lint; the asking sentence with the card's subject added when only its length fails;
 * else "Answer what <subject> asks about <topic>?", where the topic is the owner-only class in plain words or the ending's own words (none for a template placeholder such as `<N>`).
 * Every draft passes `questionProblems`.
 */
export function draftQuestion(ending: string, subject: string, classWords: Readonly<Record<string, string>> = {}): string {
  const sentences = sentencesOf(ending)
  const whole = sentences.filter((s) => opensAsAsk(s) && questionProblems(s).length === 0).at(-1)
  if (whole !== undefined) return `${capital(whole)}?`
  const asking = askingSentence(ending)
  if (asking !== '' && opensAsAsk(asking)) return `${capital(asking)} for ${subject}?`
  const norm = asking.toLowerCase().replace(/[.?!:\s]+$/, '').trim()
  const classWord = classWords[norm]
  const placeholder = /<[^>]*>/.test(ending)
  const topic = classWord ?? (placeholder ? '' : sentences.map(lower).join(', '))
  return topic === '' ? `Answer what ${subject} asks?` : `Answer what ${subject} asks about ${topic}?`
}
