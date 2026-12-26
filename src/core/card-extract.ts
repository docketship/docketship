// docketship#225: a needs-you card built from unstructured thread prose (no `(a)/(b)` choices, no brief) goes to Claude Haiku once. Haiku reads the message and returns a typed card:
// a task (one step the owner does outside the thread) or a choice (2 to 4 options, one marked when a fact backs it). This module builds the Messages API request, reads the reply and lays
// the card over the row behind the card contract and the card lint. It makes no call. Pure.
// A reply that breaks the contract or the lint changes nothing: `withCardExtract` returns the row it was given.
import { z } from 'zod'
import { isPick } from './brief-options.js'
import { cardContractProblems, cardRecommendation } from './card-contract.js'
import { cardLintProblems, secondPersonDecision, secondPersonText } from './card-lint.js'
import { REASON_MODEL } from './card-reason.js'
import { legacySecondPerson } from './legacy-second-person.js'
import { DONE_LABEL } from './decision.js'
import type { Action, Decision, Row } from './model.js'
import { OPTION_OPS } from './option-binding.js'
import { currentOwner, type Owner } from './owner.js'
import type { PageRow } from './page-rows-types.js'
import { questionProblems } from './question-lint.js'

/** The longest a thread message runs in the request, cut at the end. */
const TEXT_MAX = 4000

/** Row ops that carry free text or a parameter, so a choice never binds to them. */
const FREE_TEXT_OPS: ReadonlySet<string> = new Set(['reply', 'answer', 'answer-with-text', 'thread-on-this', 'bind', 'accept-item', 'file-follow-up', 'open', 'open-pr', 'open-issue', 'discuss'])
/** The ops that carry the text of a press to the thread; a task card's Done button needs one. */
const TEXT_OPS = ['reply', 'answer-with-text'] as const
/** The verbs a choice may bind to (`OPTION_OPS` without the transport ops). */
const BINDABLE: ReadonlySet<string> = new Set(OPTION_OPS)
/** A choice label that names the blank text box, not an answer. */
const BARE_LABEL = /^(?:reply|answer(?: in t3)?|open thread|send)$/i
const MAX_CHOICES = 4
const DRAFTED = 'drafted from the thread and PR'

const SYSTEM_PROMPT = [
  'You turn an automation message into a card a person reads on a phone.',
  'Write plain English. Put a concrete subject first and give one fact per sentence. Use no em-dashes.',
  'Address the reader as "you". Never write the reader\'s name or "the owner".',
  'Use none of these tracker words: owner:, Done-when, ## Parked, ## Won\'t, settle, needs-decision, merge_hold, or a raw 40-character commit hash.',
  'Set kind to "task" when the message asks the reader to do one step outside the thread (a console, command line, dashboard or approval step). Set kind to "choice" when the reader picks between two or more paths or answers a question.',
  'For a choice, give 2 to 4 choices. Each choice has a short label, a one-sentence description of what happens when the reader picks it, and an op.',
  'Set op to one of the allowed ops only when pressing that exact row action carries out the choice. Otherwise set op to an empty string, and the choice text goes to the thread. Never output a bare "Reply", "Answer", "Open thread" or "Send" choice.',
  'recommendedChoice is the 0-based index of the choice that a fact in the message backs, or -1 when no fact backs a pick. reason is one or two sentences that name that fact.',
  'For a task, set choices to an empty array, recommendedChoice to -1 and reason to an empty string.',
  'question is the headline: for a choice it asks the reader the decision; for a task it names the step. why is one or two sentences on why this is the reader\'s. after is one sentence on what changes once the reader acts.',
  'In these messages, "item X holds" or "Done-when holds" means that check passed and is satisfied; never read "holds" as "is on hold" or paused. State only facts present in the message.',
  'Every kind "task" card must tell the reader HOW to do the step. Fill steps with 1 to 6 ordered, concrete actions that name the exact endpoints, account IDs, URLs, paths, flags or secret names from the message, and fill commands with the exact shell commands the reader runs. Fill where with the machine, directory, AWS account, profile, region, endpoint or URL where the reader acts, and pasteBack with the command output, URL or secret name the thread needs back (an empty string when saying it is done is enough).',
  'On a kind "choice" card, whenever the recommended choice (or, when recommendedChoice is -1, the first hands-on choice) asks the reader to act outside this card (open a bastion, SSM host, VPC or security-group path, create a database login or token, deliver a secret through the secret card, run a shell command, restart a service on their machine, or check a browser or device), clicking the choice button alone does not perform that work: fill where, steps (1 to 6 concrete actions naming the exact accounts, endpoints, regions, branches, paths or secret names), commands (any shell commands from the message for the reader, or an empty array when none), and pasteBack. Set where, steps, commands and pasteBack to empty only when every step happens automatically after the reader clicks the choice button. In pasteBack name only what the reader sends back (or an empty string when saying Done is enough); never write "do not paste secret values" inside pasteBack.',
  'Put a secret value in no field: tell the reader to send it through the secret card. List in commands only commands the reader should run, never diagnostic commands the thread already ran as evidence. Start commands with an absolute `cd <path>` when the message names a directory so the block runs from any terminal. Never invent a flag, hostname, account or path that is not in the message; use an empty string or an empty array instead.',
  'Reply as JSON with the fields kind, question, why, choices, recommendedChoice, reason, after, where, steps, commands and pasteBack.',
].join('\n')

const CHOICE_SCHEMA = {
  type: 'object',
  properties: { label: { type: 'string' }, description: { type: 'string' }, op: { type: 'string' } },
  required: ['label', 'description', 'op'],
  additionalProperties: false,
} as const

const SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['choice', 'task'] },
    question: { type: 'string' },
    why: { type: 'string' },
    choices: { type: 'array', items: CHOICE_SCHEMA },
    recommendedChoice: { type: 'integer' },
    reason: { type: 'string' },
    after: { type: 'string' },
    where: { type: 'string' },
    steps: { type: 'array', items: { type: 'string' } },
    commands: { type: 'array', items: { type: 'string' } },
    pasteBack: { type: 'string' },
  },
  required: ['kind', 'question', 'why', 'choices', 'recommendedChoice', 'reason', 'after', 'where', 'steps', 'commands', 'pasteBack'],
  additionalProperties: false,
} as const

/** The Messages API request for one extraction. Its wire shape matches `CardReasonRequest` except for the schema, so the same `createCardReasonCall` sends it. */
export interface CardExtractRequest {
  model: typeof REASON_MODEL
  max_tokens: 1024
  system: string
  messages: [{ role: 'user'; content: string }]
  output_config: { effort: 'low'; format: { type: 'json_schema'; schema: typeof SCHEMA } }
}

/** What Haiku read from one unstructured ask. `op` is `''` for a choice whose text goes to the thread; `recommendedChoice` is `-1` when no fact backs a pick. */
export interface CardExtract {
  kind: 'choice' | 'task'
  question: string
  why: string
  choices: Array<{ label: string; description: string; op: string }>
  recommendedChoice: number
  reason: string
  after: string
  /** docketship#279: where the reader acts (machine, directory, AWS account, endpoint or URL); `''` when none applies. */
  where: string
  /** docketship#279: the ordered how-to steps of the hands-on step; `[]` when none. */
  steps: string[]
  /** docketship#279: the exact shell commands the reader runs; `[]` when none. */
  commands: string[]
  /** docketship#279: what the thread needs back (output, URL or secret name); `''` when saying it is done is enough. */
  pasteBack: string
}

/** The unstructured ask of a card, with the row ops a choice may bind to. Two cards with the same target share one extraction. */
export interface ExtractTarget {
  rawAsk: string
  context: string
  title: string
  allowedOps: string[]
}

/** A sentence that tells the reader not to paste secrets (`Do not paste any secret values.`). */
const NO_PASTE_SECRETS = /\b(?:do not|don't|never) paste\b[^.?!]*\bsecret[^.?!]*[.?!]?/gi
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
const plain = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase()
const cut = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text)

/** The text without em-dashes or en-dashes: a range such as `3\u20135` keeps a hyphen, any other dash becomes a comma. */
const noDash = (text: string): string => text.replace(/(\d)\u2013(\d)/g, '$1-$2').replace(/\s*[\u2014\u2013]\s*/g, ', ')
const clean = (text: string): string => noDash(text).trim()
/** The first `n` sentences of a model's text; the prompt asks for the limit and this holds it. */
const firstSentences = (text: string, n: number): string => text.split(/(?<=[.!?])\s+(?=[A-Z"(])/).slice(0, n).join(' ').trim()

/** The row ops that a press can carry out for a choice: the row's enabled actions without the free-text and parameterized ops. Sorted, so a target keys the same way each build. */
function allowedOpsOf(actions: readonly Action[]): string[] {
  return [...new Set(actions.filter((a) => a.disabled === undefined && !FREE_TEXT_OPS.has(a.op)).map((a) => a.op as string))].sort()
}

/** The blocks of a story's Done-when checks, one `tag: text` line each; empty when the card carries none. */
const storyChecksOf = (d: Decision): string => (d.progress?.doneWhen ?? d.story?.doneWhen ?? []).map((item) => `${item.tag}: ${item.text}`).join('\n')

/** docketship#279: the issue's own note about the step: the `## Parked` text the row carries and each parked question the text does not already hold. */
function parkedNoteOf(row: Pick<Row, 'state'> & { questions?: readonly string[] }): string {
  const detail = row.state.facts.kind === 'needs-owner' && 'detail' in row.state.facts ? row.state.facts.detail.trim() : ''
  const extra = (row.questions ?? []).map((q) => q.trim()).filter((q) => q !== '' && !detail.includes(q))
  const note = [detail, ...extra].filter((t) => t !== '').join('\n')
  return note === '' ? '' : `Parked issue note (use when it describes the same step or ask as the message):\n${note}`
}

/**
 * The target of a card that needs extraction, or undefined. That is a needs-you card whose decision came from a thread ask or a parked question in prose
 * (`threadAsk` or `threadQuestion`), or a task step the hub read (`task`), and has no structured choices, brief, run, lesson, deploy wait or approved form to read instead.
 * docketship#279: a task card is a target too, so Haiku can write the how-to of its step. The context holds the thread's own text, the parked issue note and the story's checks.
 */
export function extractTargetOf(row: Pick<Row, 'state' | 'title' | 'presentation'> & { questions?: readonly string[]; why?: string | null }): ExtractTarget | undefined {
  const d = row.presentation.decision
  if (row.presentation.section !== 'needs-you' || d === undefined) return undefined
  // docketship#284: a by-hand card of the 2026-11-24 sheet is a target too; `withApprovedCards` cleared its task, and the extract's card replaces the sheet's.
  const byHand = d.approved?.head.startsWith('BY HAND') === true
  if ((d.approved !== undefined && !byHand) || d.lesson !== undefined || d.deployWait !== undefined || d.run !== undefined || d.ownerRun !== undefined || d.brief !== undefined) return undefined
  if (d.threadAsk === undefined && d.threadQuestion === undefined && d.task === undefined && !byHand) return undefined
  if (d.questions !== undefined && d.questions.length > 0) return undefined
  const ending = row.state.kind === 'busy' && row.state.work.kind === 'ended' ? row.state.work.ending : undefined
  // docketship#233: the card line drops a trailing rationale parenthetical (`(Claude cannot act as a new user)`); the wait's own text keeps it, and Haiku needs it.
  const waitText = d.threadQuestion === undefined && ending?.kind === 'waiting-on' && ending.text.trim() !== '' ? ending.text.trim() : undefined
  const rawAsk = d.threadQuestion ?? waitText ?? d.threadAsk ?? d.task?.step ?? (d.approved !== undefined ? d.question : '')
  if (rawAsk.trim() === '') return undefined
  const blocks = [ending?.kind === 'waiting-on' ? (ending.context ?? '').trim() : '', parkedNoteOf(row), storyChecksOf(d) === '' ? '' : `Story checks:\n${storyChecksOf(d)}`].filter((b) => b !== '')
  const context = [...new Set(blocks)].join('\n\n')
  return { rawAsk, context, title: row.title, allowedOps: allowedOpsOf(row.presentation.actions) }
}

/** The cache key of a target. docketship#284: `v` names the prompt version, so a reply cached for an older prompt is not reused. */
export const extractKey = (target: ExtractTarget): string => JSON.stringify({ v: 2, rawAsk: target.rawAsk, context: target.context, title: target.title, allowedOps: target.allowedOps })

/** The Messages API request for one target: the ask, the rest of the message, the card's title and the ops a choice may bind to. */
export function extractRequest(target: ExtractTarget, owner?: Owner): CardExtractRequest {
  const you = (text: string): string => cut(legacySecondPerson(text, owner))
  const parts = [
    `The message:\n${you(target.rawAsk)}`,
    target.context.trim() === '' ? '' : `More of the message:\n${you(target.context)}`,
    target.title.trim() === '' ? '' : `The card is titled:\n${you(target.title)}`,
    target.allowedOps.length === 0 ? 'Allowed ops: none. Set every op to an empty string.' : `Allowed ops: ${target.allowedOps.join(', ')}`,
  ].filter((p) => p !== '')
  return {
    model: REASON_MODEL,
    max_tokens: 1024,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: parts.join('\n\n') }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
  }
}

const ReplySchema = z.object({
  kind: z.enum(['choice', 'task']),
  question: z.string(),
  why: z.string(),
  choices: z.array(z.object({ label: z.string(), description: z.string(), op: z.string() })),
  recommendedChoice: z.number().int(),
  reason: z.string(),
  after: z.string(),
  where: z.string().default(''),
  steps: z.array(z.string()).default([]),
  commands: z.array(z.string()).default([]),
  pasteBack: z.string().default(''),
})

/**
 * The typed card of a Messages API reply, with the owner's name written as "you" and every dash written as a comma. Throws (naming the cause) on a refusal, a cut-off reply,
 * a reply with no text block, text that is not JSON, a field of the wrong type, or an empty question.
 */
export function readCardExtract(message: unknown, owner?: Owner): CardExtract {
  const m = message as { stop_reason?: unknown; content?: unknown } | null
  if (m?.stop_reason === 'refusal') throw new Error('Claude refused the card extract (stop_reason refusal)')
  if (m?.stop_reason === 'max_tokens') throw new Error('Claude cut the card extract off (stop_reason max_tokens)')
  if (m?.stop_reason !== 'end_turn') throw new Error(`Claude ended the card extract with stop_reason ${String(m?.stop_reason)}`)
  const block = Array.isArray(m.content) ? (m.content as Array<{ type?: unknown; text?: unknown }>).find((b) => b.type === 'text') : undefined
  if (block === undefined || typeof block.text !== 'string') throw new Error('Claude answered with no text block')
  const parsed = ReplySchema.safeParse(JSON.parse(block.text))
  if (!parsed.success) throw new Error(`Claude answered with an invalid card: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  const tidy = (text: string): string => legacySecondPerson(clean(text), owner).trim()
  const got = parsed.data
  if (tidy(got.question) === '') throw new Error('Claude answered with no question')
  return {
    kind: got.kind,
    question: tidy(got.question),
    why: tidy(got.why),
    choices: got.choices.map((c) => ({ label: tidy(c.label), description: tidy(c.description), op: c.op.trim() })),
    recommendedChoice: got.recommendedChoice,
    reason: tidy(got.reason),
    after: tidy(got.after),
    where: tidy(got.where),
    steps: got.steps.map(tidy),
    commands: got.commands,
    pasteBack: tidy(got.pasteBack),
  }
}

type Questions = NonNullable<Decision['questions']>

/** docketship#233: the button `withDoneOption` made from a recommendation that names no option: a Reply that echoes the recommendation's lead back to the thread. */
const isSynthesizedEcho = (o: Decision['options'][number]): boolean => o.op === 'reply' && o.outcome === 'send this decision to the thread so it carries on'

/** The decision without the approved form, the pick, recommendation, the model read and the synthesized echo button: a task card and a card of choices show no earlier pick, and the extract's card replaces a sheet card. */
function withoutPick(d: Decision): Decision {
  const { approved: _approved, pick: _pick, recommendation: _recommendation, recommendationDrafted: _drafted, recommendationRead: _read, ...kept } = d
  return { ...kept, options: kept.options.filter((o) => !isSynthesizedEcho(o)) }
}

/**
 * docketship#279: the how-to of a hands-on step as an owner run: the commands to copy and the numbered steps, with where the reader acts and what the thread needs back.
 * Undefined when the extract holds neither a command nor a step. Prose is written to "you"; commands stay as the model wrote them, trimmed.
 */
function ownerRunOf(extract: CardExtract): Decision['ownerRun'] | undefined {
  const commands = extract.commands.map((c) => c.trim()).filter((c) => c !== '')
  const steps = extract.steps.map((s) => secondPersonText(clean(s))).filter((s) => s !== '')
  if (commands.length === 0 && steps.length === 0) return undefined
  const where = clean(extract.where) === '' ? null : secondPersonText(clean(extract.where))
  // docketship#284: the model sometimes closes the paste-back with `Do not paste any secret values.`; that caveat is no part of what the thread needs back, and its secret word would turn the line into a secret request.
  const sent = clean(extract.pasteBack.replace(NO_PASTE_SECRETS, ' ')).replace(/\s+/g, ' ').replace(/\.+$/, '').trim()
  const pasteBack = sent === '' ? null : secondPersonText(sent)
  return { commands, ...(steps.length > 0 ? { steps } : {}), where, when: null, changes: null, pasteBack }
}

/**
 * A task card: one step the reader does outside the thread. With no how-to it has a Done button that tells the thread; with the how-to (docketship#279) the owner run's own
 * `I did this`, `Send result` or `Send output` button is the one completion control, so the card keeps no Done button. A card that already has a task and gains no how-to is left as it was.
 * Undefined when the row has no way to carry Done or the step is too short.
 */
function taskCandidate(base: Decision, actions: readonly Action[], extract: CardExtract): Decision | undefined {
  const op = TEXT_OPS.find((o) => actions.some((a) => a.op === o && a.disabled === undefined))
  if (op === undefined) return undefined
  const step = capital(secondPersonText(clean(extract.question)).replace(/^Do:\s*/i, '').replace(/[.?!:;,\s]+$/, '').trim())
  if (step.length < 4) return undefined
  const ownerRun = ownerRunOf(extract)
  if (base.task !== undefined && ownerRun === undefined) return undefined
  const done = { op, label: DONE_LABEL, outcome: 'tell the thread you did the step; it carries on', text: `Done: ${step}` }
  const after = firstSentences(clean(extract.after), 1)
  const bare = withoutPick(base)
  // A recommendation the thread wrote stays on a card that was a task or gains a how-to; on a prose card that only becomes a task with a Done button it names an outside step and is dropped (docketship#233).
  const authored = base.recommendation !== undefined && base.recommendationDrafted === undefined && (base.task !== undefined || ownerRun !== undefined)
  const reason = clean(extract.reason)
  // Otherwise the model's reason drafts one, and a blank reason leaves the card with none.
  const recommendation = authored ? { recommendation: base.recommendation! } : reason === '' ? {} : { recommendation: firstSentences(reason, 2), recommendationDrafted: DRAFTED }
  const kept = bare.options.filter((o) => o.label !== DONE_LABEL)
  return {
    ...bare,
    ...recommendation,
    question: `${step}?`,
    why: clean(extract.why) || base.why,
    task: { step },
    options: ownerRun === undefined ? [done, ...kept] : kept,
    ...(ownerRun === undefined ? {} : { ownerRun }),
    ...(after === '' ? {} : { after }),
  }
}

/** The headline the model wrote when it asks the reader something the lint accepts and the thread's own ask has not already said; else the card's own. */
function headlineOf(base: Decision, q: string): string {
  const asks = q.endsWith('?') && questionProblems(q).length === 0 && plain(q) !== plain(base.threadAsk ?? '') && plain(q) !== plain(base.question)
  return asks ? q : base.question
}

/** A card of 2 to 4 choices, one marked (Recommended) when a fact backs it. With fewer than two usable choices the card keeps its options and takes only the better headline and why. */
function choiceCandidate(base: Decision, actions: readonly Action[], extract: CardExtract): Decision | undefined {
  // docketship#292: a model's `cryptography.?` reads as one question mark after the period is dropped.
  const q = clean(extract.question).replace(/[.!:;,\s]+\?+$/, '?')
  const question = headlineOf(base, q)
  const offered = new Set(allowedOpsOf(actions))
  const seen = new Set<string>()
  const valid = extract.choices.flatMap((c, index) => {
    const label = clean(c.label)
    if (label === '' || BARE_LABEL.test(label) || seen.has(label.toLowerCase())) return []
    seen.add(label.toLowerCase())
    const op = c.op.trim()
    return [{ index, label, description: clean(c.description), ...(offered.has(op) && BINDABLE.has(op) ? { op } : {}) }]
  }).slice(0, MAX_CHOICES)
  const acceptsText = actions.some((a) => (a.op === 'reply' || a.op === 'answer-with-text') && a.disabled === undefined)
  const why = clean(extract.why) || base.why
  const reason = clean(extract.reason)
  if (valid.length < 2 || !(acceptsText || valid.every((c) => c.op !== undefined))) {
    return question === base.question && why === base.why ? undefined : { ...base, question, why }
  }
  const authored = cardRecommendation(base)
  // docketship#233: the thread's own recommendation stands only when its lead names one of the extracted choices; a lead that names an outside step (`confirm item 6 by walking the tutorial once`) is dropped with the button made from it.
  const authoredPick = authored !== null && authored.drafted === undefined && authored.fromChoice !== true ? valid.find((c) => isPick(c.label, authored.lead)) : undefined
  const kept = authoredPick !== undefined
  const marked = kept ? authoredPick : valid.find((c) => c.index === extract.recommendedChoice && reason !== '')
  const options = valid.map((c) => ({ label: c === marked ? `${c.label} (Recommended)` : c.label, description: c.description, ...(c.op === undefined ? {} : { op: c.op }) }))
  const questions: Questions = [{ question: q, header: 'Decision', multiSelect: false, options }]
  const after = firstSentences(clean(extract.after), 1)
  const drafted = !kept && marked !== undefined ? { recommendation: `${marked.label.replace(/[.\s]+$/, '')}. ${firstSentences(reason, 2)}`, recommendationDrafted: DRAFTED } : {}
  const { recommendationRead: _read, ...held } = base
  // docketship#235: the Done button of a secret-step question would sit under the 2 to 4 choices; a card of choices keeps no Done.
  const { pick: heldPick, ...heldRest } = { ...held, options: held.options.filter((o) => !isSynthesizedEcho(o) && o.label !== DONE_LABEL) }
  const rest = kept ? { ...heldRest, ...(authoredPick.op !== undefined && authoredPick.op === heldPick ? { pick: heldPick } : {}) } : (({ options, ...r }) => ({ ...r, options: options.filter((o) => o.label !== DONE_LABEL) }))(withoutPick(base))
  // docketship#284: a card of choices carries no task and no approved form, whichever branch built `rest`.
  const { task: _task, approved: _approved, ...choiceRest } = rest as typeof rest & Pick<Decision, 'task' | 'approved'>
  // docketship#279: the recommended choice may be a hands-on step; its how-to heads DO THIS and the other choices follow under OR, INSTEAD.
  // docketship#284: with no recommended choice (`recommendedChoice` -1) the how-to of the first hands-on choice stays on the card.
  const ownerRun = ownerRunOf(extract)
  return { ...choiceRest, question, why, questions, ...drafted, ...(ownerRun === undefined ? {} : { ownerRun }), ...(after === '' ? {} : { after }) }
}

/** The ways a candidate breaks the card contract or the card lint. The lint reads the structured choices too, since it reads only `options` by itself. */
function problemsOf(d: Decision, actions: readonly Action[], hasThread: boolean): string[] {
  const choiceText = (d.questions ?? []).flatMap((q) => [{ label: q.question, outcome: '' }, ...q.options.map((o) => ({ label: o.label, outcome: o.description }))])
  // docketship#279: the owner run's prose (where, paste-back, steps) is read like a choice; its commands are shell code, so the lint skips them.
  const runText = [d.ownerRun?.where, d.ownerRun?.pasteBack, ...(d.ownerRun?.steps ?? [])].filter((t): t is string => typeof t === 'string' && t !== '').map((label) => ({ label, outcome: '' }))
  const shadow: Decision = { ...d, options: [...d.options, ...[...choiceText, ...runText].map((t) => ({ op: 'reply' as const, ...t }))] }
  return [...cardContractProblems(d, actions), ...cardLintProblems(shadow, { ownerNames: [currentOwner().name], hasThread })]
}

/**
 * The row with Haiku's typed card laid over its decision: a task card, or a card of 2 to 4 choices with a drafted recommendation. A choice binds to a row op only when the row offers it;
 * any other op is dropped and the choice sends its text to the thread. The card is written as "you" and checked against the card contract and lint:
 * a card that breaks either one is not shown, and the row comes back as it was.
 */
export function withCardExtract(row: PageRow, extract: CardExtract): PageRow {
  const base = row.presentation.decision
  if (base === undefined || row.presentation.section !== 'needs-you') return row
  const actions = row.presentation.actions
  const candidate = extract.kind === 'task' ? taskCandidate(base, actions, extract) : choiceCandidate(base, actions, extract)
  if (candidate === undefined) return row
  const decision = secondPersonDecision(candidate)
  const hasThread = row.threadUrl != null || row.state.kind === 'busy' || row.presentation.need === 'answer'
  if (problemsOf(decision, actions, hasThread).length > 0) return row
  return { ...row, presentation: { ...row.presentation, decision } }
}
