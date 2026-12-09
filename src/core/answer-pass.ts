import { storyOfSubject } from './attempt-launch.js'
import { hashOf } from './hash.js'
import { currentOwner, ownerName } from './owner.js'
import type { OpenQuestion, RepoPolicy } from './model.js'
// docketship#2700 (reqts/answer-pass.md): the pure half of the answer pass. Pure: no I/O, no clock read.

/** The kinds of question that only the owner settles (the owner, 2026-11-16: executive calls, major architecture or mechanical-engineering changes, actions only the owner can take, and the hard floors). A repo's `answer_pass.owner_only` policy replaces this list; an entry that names no kind here is matched as a phrase in the question. */
export const OWNER_ONLY_DEFAULT: readonly string[] = ['secret', 'service-restart', 'network-outage', 'owner-done-when', 'epic-closure', 'production-merge', 'spend', 'spec-approval', 'pr-review', 'physical-action', 'irreversible', 'architecture', 'executive', 'mech-eng', 'partner']

/** reqts/owner-only-rule-version.md: the version of the owner-only rules, a hash of the sorted list and the text of `src/templates/_owner-only.md` (the caller passes the text; this file reads none). A change to either moves it. */
export function ownerOnlyVersion(list: readonly string[], ruleText: string): string {
  return hashOf(`${[...list].sort().join('\n')}\u0000${ruleText}`)
}

/** reqts/owner-only-rule-version.md: the fingerprint of a parked question under one rule version. The `parked-answer` record's key; `pickParkedAnswers` writes it and `deriveRows` reads it. */
export function questionFingerprint(detail: string, ruleVersion: string): string {
  return hashOf(`${detail}\u0000${ruleVersion}`)
}

const KIND_PATTERNS: Readonly<Record<string, readonly RegExp[]>> = {
  secret: [/\b(secrets?|tokens?|passwords?|api[ -]?keys?|credentials?|private keys?)\b/i],
  'service-restart': [/\brestart(?:s|ed|ing)?\b[^.?\n]{0,60}\b(service|daemon|launchd|bridge|hub|server|agent|t3)\b/i, /\b(service|daemon|launchd|bridge|hub|server|agent)\b[^.?\n]{0,40}\brestart/i],
  'network-outage': [/\boutage\b/i, /\b(network|tailnet|tailscale|vpn|wi-?fi|internet)\b[^.?\n]{0,40}\b(down|unreachable|offline|dropped|lost)\b/i],
  'owner-done-when': [/\b(?:owner|James):/],
  'epic-closure': [/\bclos(?:e|es|ed|ing)\b[^.?\n]{0,40}\bepic\b/i, /\bepic\b[^.?\n]{0,40}\bclos(?:e|ure|ing)\b/i],
  'production-merge': [/\b(?:develop|staging|release)\b\s*(?:->|→|=>|into|to)\s*\b(?:main|prod|production)\b/i, /\bpromot\w*\b[^.?\n]{0,40}\b(?:production|main|prod)\b/i, /\b(?:merge|ship|deploy)\w*\b[^.?\n]{0,30}\b(?:to|into)\s+(?:production|prod|main)\b/i],
  'spec-approval': [/\bapprov\w*\b[^.?\n]{0,40}\b(?:spec|story|epic)\b/i, /\b(?:spec|story)\b[^.?\n]{0,30}\bapproval\b/i],
  'pr-review': [/\bneeds-review\b/i, /\bpr-review\b/i],
  'physical-action': [/\b(sudo|hardware|usb|plug(?:ged)? in|power cycle|physical(?:ly)?)\b/i, /\b(?:confirmation|verification) (?:email|link)\b/i, /\b(?:his|her|their|the owner's) inbox\b/i],
  // docketship#2958: the five classes the owner's approval rules add (reqts/picker-home-redesign.md, piece 3). Each pattern is narrow: a class matched by prose alone sends an ordinary question to the owner, so the `owner-only: <class>` first line is the usual route.
  irreversible: [/\birreversibl[ey]\b/i, /\bdry[- ]run\b/i],
  'outside-worktree': [/\boutside (?:the |this |its |a )?(?:thread's )?(?:worktree|branch)\b/i],
  architecture: [/\barchitectur(?:e|al)\b[^.?\n]{0,40}\b(?:change|decision|shift|rewrite)\b/i, /\b(?:change|changes|changing)\b[^.?\n]{0,40}\barchitecture\b/i],
  // The owner, 2026-11-16: product and business calls, and changes that reach the mechanical engineering, stay the owner's.
  executive: [/\b(?:product|business|pricing|executive|strategic)\s+(?:decision|direction|call|strategy|priority)\b/i],
  'mech-eng': [/\bmechanical(?: engineering)?\b/i, /\bMechE\b/i],
  partner: [/\b(?:contact|email|message|notify|reach(?:es|ed|ing)? out to)\w*\b[^.?\n]{0,40}\bpartners?\b/i],
  spend: [/\b(spend|spending|billing|purchase|subscribe|subscription|upgrade (?:the )?plan|pay(?:ing)? for|invoice)\b/i, /\$\s?\d/],
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** reqts/answer-pass-reads-tag.md: the words a tag line may start with before `-only:`: `owner`, the owner's login, and the first word of the owner's name (`James-only:`). */
function tagPrefixes(): string {
  const { login, name } = currentOwner()
  const first = name.trim().split(/\s+/)[0] ?? ''
  return ['owner', login, first].filter((word, i, all) => /^[A-Za-z]\w*$/.test(word) && word.toLowerCase() !== 'the' && all.indexOf(word) === i).map(escapeRe).join('|')
}

/** The classes a thread tagged on its own question (briefs: `src/templates/_contract.md`), in the order they appear. Two shapes, both read from any line:
 *  - a line `Owner-only: <class>` (or `<owner name>-only: <class>`, behind the page's `Asking: ` prefix when it has one); every word of the line counts, so `Owner-only: irreversible. James: copy it` names `irreversible`.
 *  - the class `splitTag` (src/core/decision.ts) strips into `Decision.tag`: the question opens with the class, an optional `HIGH:` before it, and a period or a newline after it. */
function taggedClasses(question: string): string[] {
  const out: string[] = []
  const lead = /^\s*(?:Asking:\s*)?(?:HIGH:\s*)?([A-Za-z][A-Za-z-]*)(?:\.\s+|\s*\n)/.exec(question)?.[1]
  if (lead !== undefined) out.push(lead.toLowerCase())
  const line = new RegExp(`^[ \\t>*_-]*(?:Asking:[ \\t]*)?(?:${tagPrefixes()})-only[ \\t]*:[ \\t]*(\\S[^\\n]*)$`, 'gim')
  for (const found of question.matchAll(line)) out.push(...(found[1] ?? '').toLowerCase().split(/[^a-z0-9-]+/).filter((word) => word !== ''))
  return out
}

/** The first entry of `list` the question falls under: a class the thread tagged on it (see `taggedClasses`) when `list` holds it, else a kind's name when its pattern matches, else a free entry when the question contains it (case-insensitive). Null when none does. */
export function ownerOnlyMatch(question: string, list: readonly string[]): string | null {
  const tags = taggedClasses(question)
  const tagged = list.find((entry) => tags.includes(entry.toLowerCase()))
  if (tagged !== undefined) return tagged
  for (const entry of list) {
    const patterns = KIND_PATTERNS[entry]
    if (patterns === undefined ? question.toLowerCase().includes(entry.toLowerCase()) : patterns.some((p) => p.test(question))) return entry
  }
  return null
}

/** The story or PR a thread's launch subject names. */
export interface AskSubject {
  kind: 'story' | 'pr'
  repo: string
  number: number
}

const ASK_SUBJECT = /^(story|pr):([^#]+)#(\d+)$/

export function askSubjectOf(subject: string | null | undefined): AskSubject | null {
  // docketship#4101: an attempt thread's subject names its story, so its questions are the story's.
  const [, kind, repo, number] = ASK_SUBJECT.exec(storyOfSubject(subject ?? '')) ?? []
  return (kind === 'story' || kind === 'pr') && repo !== undefined && number !== undefined ? { kind, repo, number: Number(number) } : null
}

type CommentPolicy = Pick<RepoPolicy, 'risk' | 'autoMerge'> | undefined

/** docketship#4317: true when the repo's policy lets a thread comment on its own PR (the gate `reviewerNudge` comments under). */
export const firstCommentAllowed = (policy: CommentPolicy): boolean => policy?.risk === 'low' && policy.autoMerge === true

/** The subject whose open question the pass takes: every story, and a PR only where {@link firstCommentAllowed}. The pass applies the thread's recommended option, so on any other PR it would approve a comment the owner must see first. */
export function passSubjectOf(subject: string | null | undefined, policy: (repo: string) => CommentPolicy): AskSubject | null {
  const named = askSubjectOf(subject)
  return named === null || (named.kind === 'pr' && !firstCommentAllowed(policy(named.repo))) ? null : named
}

const MERGE_HOLD = /\bmerge[\s_-]*hold/i

/** Why a question stays with the owner, or null: its owner-only class, or on a PR thread a merge hold, where a recommended option would read as the owner's merge approval. */
export function keptWithOwner(question: string, list: readonly string[], kind: AskSubject['kind']): string | null {
  return ownerOnlyMatch(question, list) ?? (kind === 'pr' && MERGE_HOLD.test(question) ? 'merge hold' : null)
}

/** What one pass writes under the story's (or PR's) `## Guesses`. */
export interface GuessEntry {
  threadId: string
  askedAt: string
  question: string
  answer: string
  /** The alternative the pass turned down, with its reason. */
  rejected: string
}

const markerOf = (threadId: string, askedAt: string): string => `<!-- answer-pass ${threadId} ${askedAt} -->`

/** True when the body already holds the pass's entry for this question, so a hub restart or a repeat report does not answer it twice. */
export const answerDone = (body: string, threadId: string, askedAt: string): boolean => body.includes(markerOf(threadId, askedAt))

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** The body with the entry added at the end of its `## Guesses` section, or a new section at the end when it has none. */
export function appendGuess(body: string, entry: GuessEntry): string {
  const lines = [
    `- Answer pass, ${entry.askedAt}: ${oneLine(entry.question)} ${markerOf(entry.threadId, entry.askedAt)}`,
    `  - Answered: ${oneLine(entry.answer)}`,
    `  - Rejected: ${oneLine(entry.rejected)}`,
    `  - Undo: ${ownerName()} replies in the thread with a different answer.`,
  ].join('\n')
  const heading = /^## Guesses[ \t]*$/m.exec(body)
  if (heading === null) return `${body.replace(/\s*$/, '')}\n\n## Guesses\n${lines}\n`
  const after = heading.index + heading[0].length
  const next = /^## /m.exec(body.slice(after))
  const end = next === null ? body.length : after + next.index
  const section = body.slice(after, end).replace(/\s*$/, '')
  return `${body.slice(0, after)}${section}\n${lines}\n${next === null ? '' : '\n'}${body.slice(end)}`
}

/** What the model returns for one question. `owner-only` is the model's own claim that the question belongs on the owner's list; it is never used to answer. */
export type AnswerDecision =
  | { kind: 'answer'; text: string; rejected: string }
  | { kind: 'decline'; reason: string }
  | { kind: 'owner-only'; category: string }

/** The facts one pass reads. */
export interface AnswerContext {
  threadId: string
  question: string
  askedAt: string
  repo: string
  /** The story's number, or the PR's when `isPr`. */
  story: number
  isPr?: boolean
  /** The repo's owner-only list, so the model can name a kind from it. */
  ownerOnly: readonly string[]
  issueBody: string
  issueState: string
  prs: ReadonlyArray<{ number: number; title: string; state: string; mergedAt?: string | null; headRefName?: string }>
}

/** The brief the model reads. The list of owner-only kinds goes in so the model can name one; the hub also checks the question itself before the model runs. */
export function answerPrompt(ctx: AnswerContext): string {
  const prs = ctx.prs.length === 0 ? '(none)' : ctx.prs.map((p) => `- #${p.number} ${p.state}${p.mergedAt ? ` (merged ${p.mergedAt})` : ''}: ${p.title}`).join('\n')
  return [
    `A Claude thread working ${ctx.isPr === true ? 'pull request' : 'story'} ${ctx.repo}#${ctx.story} asked this question and nobody is watching it:`,
    '',
    ctx.question,
    '',
    'Answer it only from the facts below. Reply with one JSON object and nothing else:',
    '- {"decision":"answer","answer":"<the answer the thread should act on>","rejected":"<the alternative you turned down, and why>"}',
    '- {"decision":"decline","reason":"<what you could not settle from the facts>"} when the issue, the PRs and the repo do not settle it.',
    `- {"decision":"owner-only","category":"<kind>"} when the question falls under one of: ${ctx.ownerOnly.join(', ')}.`,
    'Never approve a story spec. Never guess a fact the sources do not hold.',
    '',
    `Issue state: ${ctx.issueState}`,
    '',
    'Issue body:',
    ctx.issueBody,
    '',
    'Pull requests that name the story:',
    prs,
  ].join('\n')
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** Reads the model's reply. A reply it cannot read, or an answer with no text or no rejected alternative, is a decline: the question goes to the owner unchanged. */
export function parseAnswer(raw: string): AnswerDecision {
  const body = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)?.[1] ?? raw
  let parsed: unknown
  try {
    parsed = JSON.parse(body.trim())
  } catch {
    return { kind: 'decline', reason: 'the reply was not JSON' }
  }
  if (typeof parsed !== 'object' || parsed === null) return { kind: 'decline', reason: 'the reply was not an object' }
  const o = parsed as Record<string, unknown>
  if (o.decision === 'owner-only') return { kind: 'owner-only', category: text(o.category) || 'unspecified' }
  if (o.decision === 'answer') {
    const answer = text(o.answer)
    const rejected = text(o.rejected)
    if (answer === '' || rejected === '') return { kind: 'decline', reason: 'the answer named no text or no rejected alternative' }
    return { kind: 'answer', text: answer, rejected }
  }
  if (o.decision === 'decline') return { kind: 'decline', reason: text(o.reason) || 'no reason given' }
  return { kind: 'decline', reason: 'the reply named no known decision' }
}

/** docketship#3834: the marker a thread puts at the end of the label of the option it recommends (the `Questions to James` rule of the brief). */
const RECOMMENDED = /\s*\(Recommended\)\s*$/i

/**
 * docketship#3834: the answer for a question outside the owner-only list, taken from the options the thread marked. Each question needs one option whose label ends with `(Recommended)`;
 * the answer is that label without the marker. A request with several questions answers each on its own line, `<question>: <label>`. Null when the request carries no options,
 * or when any question has no marked option (the thread broke the brief).
 */
export function recommendedAnswer(questions: readonly OpenQuestion[] | undefined): string | null {
  if (questions === undefined || questions.length === 0) return null
  const labels: string[] = []
  for (const q of questions) {
    const marked = q.options.find((o) => RECOMMENDED.test(o.label))
    if (marked === undefined) return null
    const label = marked.label.replace(RECOMMENDED, '').trim()
    if (label === '') return null
    labels.push(label)
  }
  const [only] = labels
  return questions.length === 1 && only !== undefined ? only : questions.map((q, i) => `${q.question.trim()}: ${labels[i]}`).join('\n')
}
