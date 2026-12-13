// docketship#4067: a thread's own ask gets its card question from TypeSafe (https://docs.typesafe.ai/llms.txt). Code builds the candidate rewrites from the ask's own words; a Choice picks one; a second
// Choice names the escalation risk; a Noul says whether the ask is still pending. Every question, option and threshold of that call lives here. A pick below its thresholds, or a failed call, keeps the
// thread's words as the question: the failure is logged by the caller and never counts as an answer. Pure.
import { plainQuestion, splitParagraphs } from './card-text.js'
import type { Decision } from './model.js'
import { draftQuestion, questionProblems } from './question-lint.js'

/** The System One model every question goes to. */
const ASK_MODEL = 'jev-latest'
/** A pick counts only at this probability for the picked candidate and this confidence; below either, the thread's words stay. */
const PICK_MIN_PROBABILITY = 0.5
const PICK_MIN_CONFIDENCE = 0.5
/** A Noul answer at or above this probability reads "still pending". */
const PENDING_MIN = 0.5
/** The longest a candidate runs before it is cut at a word. */
const CANDIDATE_MAX = 160

/** The escalation risks of a step, in the order the Choice lists them. */
export const ASK_ESCALATIONS = ['architecture', 'new tool', 'cost increase', 'data deletion', 'irreversible', 'large build', 'none'] as const
type AskEscalation = (typeof ASK_ESCALATIONS)[number]

const ESCALATION_CRITERIA: Record<AskEscalation, string> = {
  architecture: 'A new service, datastore or protocol, or a change other repos build on',
  'new tool': 'Adopts a new tool, service or dependency',
  'cost increase': 'Raises spend or recurring cost',
  'data deletion': 'Deletes or overwrites data, files or branches',
  irreversible: 'Cannot be undone once done',
  'large build': 'A large build: many files or days of work',
  none: 'None of these',
}

const QUESTION_INSTRUCTIONS =
  'Which candidate is the best question to put at the top of a card for a reader who has not seen the thread? A good question is one short sentence the reader can answer or do in one step. A candidate that lists several steps, repeats code or commands, or cuts off mid-sentence is worse.'
const ESCALATION_INSTRUCTIONS = 'What kind of risk does the step in this ask carry if it goes wrong?'
const PENDING_INSTRUCTIONS = "Is this ask still waiting on the owner's answer?"
const PENDING_CRITERIA = { true: 'The story is open and no later comment answers the ask', false: 'The story is closed, or a later comment answers the ask' }

export interface AskCandidate {
  id: string
  text: string
}

const withoutCode = (text: string): string => text.replace(/`([^`]*)`/g, '$1')
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** The text as one question: a closing period or colon becomes `?`, an existing `?` stays, and a long text is cut at a word. */
function asQuestion(text: string): string {
  const flat = plainQuestion(text).replace(/[.:;,\s]+$/, '')
  const cut = flat.length > CANDIDATE_MAX ? flat.slice(0, flat.lastIndexOf(' ', CANDIDATE_MAX)).replace(/[.:;,\s]+$/, '') : flat
  return `${capital(cut.replace(/\?+$/, ''))}?`
}

/**
 * The rewrites code builds from the ask's own words (never a word the ask lacks): its first clause, the ask whole, and the decision it ends on (`decide whether X` as `Decide whether X?`).
 * A candidate that repeats another is left out, so the Choice has one to three options.
 */
export function askCandidates(ask: string): AskCandidate[] {
  const head = withoutCode(splitParagraphs(ask).head)
  const first = head.split(/,\s|;\s|\s\(/)[0] ?? head
  const decision = /\bdecide whether\s+(.+?)[.?\s]*$/i.exec(head)
  const texts = [first === head ? null : asQuestion(first), asQuestion(head), decision === null ? null : asQuestion(`decide whether ${decision[1] ?? ''}`)]
  const unique = [...new Set(texts.filter((t): t is string => t !== null && t !== '?'))]
  return unique.slice(0, 3).map((text, i) => ({ id: String.fromCharCode(97 + i), text }))
}

/** What the call knows about the ask beyond its words. */
export interface AskContext {
  askedAt: string
  storyState: 'open' | 'closed'
}

interface TypeSafeQuestion {
  type: 'choice' | 'noul'
  instructions: string
  criteria: Record<string, string>
}

export interface AskRewriteRequest {
  model: string
  state: string
  questions: { question: TypeSafeQuestion; escalation: TypeSafeQuestion; pending: TypeSafeQuestion }
}

/** The body of the one TypeSafe call for an ask: the state is the ask and what is known of it; the questions are the Choice over the candidates, the escalation Choice and the pending Noul. */
export function rewriteRequest(ask: string, context: AskContext): AskRewriteRequest {
  const criteria = Object.fromEntries(askCandidates(ask).map((c) => [c.id, c.text]))
  return {
    model: ASK_MODEL,
    state: `Ask from an automation thread to the project owner (asked ${context.askedAt}):\n${ask}\n\nStory state: ${context.storyState}.`,
    questions: {
      question: { type: 'choice', instructions: QUESTION_INSTRUCTIONS, criteria },
      escalation: { type: 'choice', instructions: ESCALATION_INSTRUCTIONS, criteria: ESCALATION_CRITERIA },
      pending: { type: 'noul', instructions: PENDING_INSTRUCTIONS, criteria: PENDING_CRITERIA },
    },
  }
}

/** What a TypeSafe answer says about an ask. `question` is null when the pick was below its thresholds: the thread's words stay. */
export interface AskRewrite {
  question: string | null
  escalation: AskEscalation
  /** The Noul's probability that the ask is still pending. */
  pending: number
  /** The thread's own words: the ask's first paragraph, as the thread wrote it. */
  threadWords: string
}

/** Reads the response. Throws on an answer outside the options (`TypeSafe answered choice "z"`), so a bad answer is never taken for a pick. */
export function readAskRewrite(json: unknown, candidates: readonly AskCandidate[], ask: string): AskRewrite {
  const answers = (json as { answers?: Record<string, { choice?: unknown; confidence?: unknown; noul?: unknown; probabilities?: Record<string, unknown> } | undefined> } | null)?.answers
  const q = answers?.question
  const e = answers?.escalation
  const p = answers?.pending
  if (q === undefined || e === undefined || p === undefined) throw new Error('TypeSafe answered without the question, escalation and pending answers')
  const picked = candidates.find((c) => c.id === q.choice)
  if (picked === undefined) throw new Error(`TypeSafe answered choice ${JSON.stringify(q.choice)}`)
  const escalation = ASK_ESCALATIONS.find((x) => x === e.choice)
  if (escalation === undefined) throw new Error(`TypeSafe answered escalation ${JSON.stringify(e.choice)}`)
  if (typeof p.noul !== 'number') throw new Error(`TypeSafe answered pending ${JSON.stringify(p.noul)}`)
  const probability = Number(q.probabilities?.[picked.id])
  const confident = Number.isFinite(probability) && probability >= PICK_MIN_PROBABILITY && typeof q.confidence === 'number' && q.confidence >= PICK_MIN_CONFIDENCE
  return { question: confident ? picked.text : null, escalation, pending: p.noul, threadWords: splitParagraphs(ask).head }
}

/**
 * The question the card shows once the rewrite is laid over it (docketship#110). A picked rewrite that fails the question lint (`PR #<N>?`, a clause cut from the ask) never shows:
 * the card keeps the thread's question when that passes, else the hub drafts one from the thread's words.
 */
function linted(d: Decision, picked: string | null): string {
  if (picked !== null && questionProblems(picked).length === 0) return picked
  return questionProblems(d.question).length === 0 ? d.question : draftQuestion(d.threadAsk ?? d.question, 'this card')
}

/** The decision with the rewrite laid over it: the picked question, the thread's own words, the escalation risk and whether the ask is still pending. */
export function withAskRewrite(d: Decision, rewrite: AskRewrite): Decision {
  return {
    ...d,
    question: linted(d, rewrite.question),
    askRewrite: { ...(rewrite.escalation === 'none' ? {} : { escalation: rewrite.escalation }), pending: rewrite.pending >= PENDING_MIN, threadWords: rewrite.threadWords },
  }
}
