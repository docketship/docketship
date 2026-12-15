// docketship#207: card lint. A needs-you card speaks to its reader as "you" and carries no tracker jargon or raw machine text.
// `secondPersonText` and `secondPersonDecision` write the owner as "you" (the page applies them to what it renders); `cardLintProblems` lists what still leaks. Pure.
import { secondPersonNames } from './card-reason.js'
import type { Decision } from './model.js'
import { ownerName } from './owner.js'

/** The names `secondPersonText` rewrites: "the owner", each supplied full name, and its first word when that word has three or more characters. Longest first. */
function namesToRewrite(ownerNames: readonly string[] | undefined): string[] {
  const names = new Set<string>(['the owner'])
  for (const full of ownerNames ?? [ownerName()]) {
    const name = full.trim()
    if (name.length < 2 || name.toLowerCase() === 'the owner') continue
    names.add(name)
    const first = name.split(/\s+/)[0] ?? ''
    if (first.length >= 3 && first.toLowerCase() !== 'the') names.add(first)
  }
  return [...names].sort((a, b) => b.length - a.length)
}

/**
 * The text with "the owner" and each owner name written as "you" ("the owner's" and "Name's" as "your"), the verb after it in agreement ("Alex runs" becomes "You run"),
 * and "Can Alex" or "Will Alex" as "Can you" or "Will you". With no `ownerNames`, the installed owner's name stands in.
 */
export const secondPersonText = (text: string, ownerNames?: readonly string[]): string => secondPersonNames(text, namesToRewrite(ownerNames))

/**
 * The decision with its reader-facing text written as "you": the question, why, recommendation, thread ask, After this, What it changes, each option's label and outcome,
 * each structured question with its option labels and descriptions, the brief's parts, and an approved card's head, steps, recommendation and option labels.
 * The text an option sends (`options[].text`) stays as it was: it keys a marker or is an instruction for a thread. Returns a new decision.
 */
export function secondPersonDecision(d: Decision, ownerNames?: readonly string[]): Decision {
  const you = (text: string): string => secondPersonText(text, ownerNames)
  const { approved, brief, questions, ownerRun } = d
  const youOrNull = (text: string | null): string | null => (text === null ? null : you(text))
  return {
    ...d,
    question: you(d.question),
    why: you(d.why ?? ''),
    options: (d.options ?? []).map((o) => ({ ...o, label: you(o.label), outcome: you(o.outcome) })),
    ...(d.recommendation === undefined ? {} : { recommendation: you(d.recommendation) }),
    ...(d.threadAsk === undefined ? {} : { threadAsk: you(d.threadAsk) }),
    ...(d.after === undefined ? {} : { after: you(d.after) }),
    ...(d.changes === undefined ? {} : { changes: you(d.changes) }),
    ...(questions === undefined ? {} : { questions: questions.map((q) => ({ ...q, question: you(q.question), options: q.options.map((o) => ({ ...o, label: you(o.label), description: you(o.description) })) })) }),
    ...(brief === undefined ? {} : { brief: { what: you(brief.what), why: you(brief.why), evidence: you(brief.evidence), recommendation: you(brief.recommendation), options: you(brief.options) } }),
    // docketship#235: a Run step's prose fields reach the reader as card text; its commands are code and stay.
    ...(ownerRun === undefined ? {} : { ownerRun: { ...ownerRun, where: youOrNull(ownerRun.where), when: youOrNull(ownerRun.when), changes: youOrNull(ownerRun.changes), pasteBack: youOrNull(ownerRun.pasteBack), ...(ownerRun.steps === undefined ? {} : { steps: ownerRun.steps.map(you) }) } }),
    ...(approved === undefined ? {} : { approved: { ...approved, head: you(approved.head), steps: approved.steps.map(you), ...(approved.recommendation === undefined ? {} : { recommendation: you(approved.recommendation) }), options: approved.options.map((o) => ({ ...o, label: you(o.label) })) } }),
  }
}

/** R3: tracker and bridge words a reader never needs. */
const JARGON = /(?<![\w-])owner:(?=\s|$)|`(?:cmd|test|journey):`|needs-decision|## Parked|## Won['’]t|## For the owner|merge_hold|\[!t\]|not-listed|the bridge hit a bug|no rule routes that pair to a thread/gi
/** R10: text a machine wrote for itself. */
const ARTIFACT = [/^\s*🤖\s*docketship/, /^\s*---\s*\n/, /^\s*yaml\s+id:/, /\b[0-9a-f]{40}\b/, /Its need is ".*" and its facts read ".*"/]

/** The card's text a reader sees first: the question, why, recommendation, what it changes, After this and each option's label and outcome. */
function readerText(d: Decision): string[] {
  const parts = [
    d.question, d.why, d.recommendation, d.changes, d.after, ...(d.options ?? []).flatMap((o) => [o.label, o.outcome]),
    // docketship#220: a held PR's hold reasons and an approved card's own fields reach the reader too.
    ...(d.facts?.holds ?? []).map((h) => h.reason),
    ...(d.approved === undefined ? [] : [d.approved.head, ...d.approved.steps, d.approved.recommendation, ...d.approved.options.map((o) => o.label)]),
  ]
  return parts.filter((t): t is string => t !== undefined)
}

const plain = (t: string): string => t.trim().replace(/\s+/g, ' ').toLowerCase()
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The ways a card's text breaks the card lint (docketship#207); empty when it holds.
 * R3 jargon, R6 the owner written in the third person, R7 a thread ask that repeats the question or sits on a card with no thread, R10 a raw machine artifact.
 * `ownerNames` extends R6 to those names; `hasThread` is false for a row with no thread.
 */
export function cardLintProblems(d: Decision, opts?: { ownerNames?: readonly string[]; hasThread?: boolean }): string[] {
  const out: string[] = []
  const text = readerText(d)
  const jargon = [...new Set(text.flatMap((t) => t.match(JARGON) ?? []))]
  if (jargon.length > 0) out.push(`jargon in the card text: ${jargon.join(', ')}`)
  const names = namesToRewrite(opts?.ownerNames ?? []).filter((n) => n !== 'the owner')
  const generic = /\bthe owner(?!-\w)\b|\bowner['’]s\b/gi
  const byName = names.length === 0 ? undefined : new RegExp(names.map((n) => `(?<![\\w@])${escape(n)}(?!\\w)`).join('|'), 'gi')
  const named = [...new Set(text.flatMap((t) => [...(t.match(generic) ?? []), ...(byName === undefined ? [] : (t.match(byName) ?? []).filter((found) => found !== found.toLowerCase() || names.includes(found)))]))]
  if (named.length > 0) out.push(`third person in the card text: ${named.join(', ')}`)
  const capQuestion = `${d.question.charAt(0).toUpperCase()}${d.question.slice(1)}`
  if (d.threadAsk !== undefined) {
    if (opts?.hasThread === false) out.push('threadAsk is set on a card whose row has no thread')
    else if (d.threadAsk !== d.question && d.threadAsk !== capQuestion && plain(d.threadAsk) === plain(d.question)) out.push('threadAsk repeats the question')
  }
  if (plain(d.why) === plain(d.question)) out.push('why repeats the question')
  // docketship#222: a recommendation that leads with the blank text box ("Reply.") names no answer to send.
  // `rowButtons` drops a bare Reply always, and a bare Answer or Open thread when structured questions replace the buttons; with no questions those stay real buttons.
  const lead = d.recommendation?.split('.')[0]?.trim() ?? ''
  const droppedBox = /^Reply$/i.test(lead) || (/^(?:Answer(?: in T3)?|Open thread)$/i.test(lead) && (d.questions?.length ?? 0) > 0)
  if (d.recommendation !== undefined && droppedBox && !d.options.some((o) => o.text !== undefined && o.label.toLowerCase() === lead.toLowerCase())) out.push('recommendation names a bare reply box without saying what to send')
  if (d.recommendation !== undefined && plain(d.recommendation) === plain(d.question)) out.push('recommendation repeats the question')
  const raw = [...text, ...(d.threadAsk === undefined ? [] : [d.threadAsk]), ...(d.brief === undefined ? [] : [d.brief.what, d.brief.why, d.brief.evidence, d.brief.recommendation, d.brief.options])]
  if (raw.some((t) => ARTIFACT.some((re) => re.test(t)))) out.push('a raw machine artifact reaches the card text')
  return out
}
