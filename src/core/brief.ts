// docketship#3189: the brief a thread writes when it parks, so a needs-you card can carry what the owner must decide without opening the thread.
// Pure: a comment body in, a parsed brief out. The marker `<!-- docketship:brief {"head":"<sha>"} -->` opens the comment, like the status comment's marker.
// docketship#3244: a `<!-- docketship:questions [...] -->` comment inside the brief carries the Options in AskUserQuestion's `questions` shape.
import { z } from 'zod'
import { OPTION_OPS } from './option-binding.js'
import { parseOwnerRun, runLabelOf, type OwnerRun } from './owner-run.js'

export const BRIEF_PARTS = ['what', 'why', 'evidence', 'recommendation', 'options'] as const

export interface BriefParts {
  /** One plain sentence on what the change or question is. */
  what: string
  /** Which rule or hold makes it the owner's. */
  why: string
  /** CI at the head SHA, the test count line, what was checked by hand. */
  evidence: string
  /** The option Claude picks and the one fact behind it. */
  recommendation: string
  /** Each button and what happens after it. */
  options: string
}

/** AskUserQuestion's `questions` array: up to four questions, each with 2 to 4 options and a header of 12 characters or fewer. */
export const QuestionsSchema = z
  .array(
    z.object({
      question: z.string().min(1),
      header: z.string().min(1).max(12),
      multiSelect: z.boolean(),
      options: z.array(z.object({ label: z.string().min(1), description: z.string().min(1), /** docketship#3461: the picker verb pressing this option runs; absent or `reply` sends the label to the thread. */ op: z.enum(OPTION_OPS).optional() })).min(2).max(4),
    }),
  )
  .min(1)
  .max(4)
export type BriefQuestions = z.infer<typeof QuestionsSchema>

export interface Brief {
  /** The PR head sha the brief was written at; null for an issue brief, which never goes stale. */
  head: string | null
  /** When the brief comment was written (its last edit, else its creation); absent when the read carried no time, and then no later activity expires the brief. */
  at?: string
  parts: BriefParts
  /** The Options as AskUserQuestion's `questions`, from the brief's `docketship:questions` comment; absent when the comment is missing or fails the schema. */
  questions?: BriefQuestions
  /** The owner, 2026-11-13: the commands the brief asks the owner to run (its `- Run:` part or a fenced shell block); absent when it names none. */
  ownerRun?: OwnerRun
}

const MARKER_RE = /^\s*<!--\s*docketship:brief\s+([\s\S]*?)\s*-->/
const QUESTIONS_RE = /<!--\s*docketship:questions\s+([\s\S]*?)\s*-->/
const LABELS: ReadonlyArray<{ key: keyof BriefParts; label: string }> = [
  { key: 'what', label: 'What' },
  { key: 'why', label: 'Why owner' },
  { key: 'evidence', label: 'Evidence' },
  { key: 'recommendation', label: 'Recommendation' },
  { key: 'options', label: 'Options' },
]
/** The label briefs wrote before docketship#3293 renamed it `Why owner` was `Why` plus the owner's first name; the parser still reads it, so a brief already posted on an issue keeps its card. */
const LABEL_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?(What|Why owner|Why James|Evidence|Recommendation|Options)(?::\*\*|\*\*:|:)\s*(.*)$/i

/** The five parts of a `## For the owner` block (or the older `## For James`), or null when it has no `What`. A part continues over the lines after its label until the next label. */
export function parseOwnerBrief(block: string): BriefParts | null {
  const found: Partial<Record<keyof BriefParts, string[]>> = {}
  let current: keyof BriefParts | null = null
  let fence: string | null = null
  for (const line of block.replace(new RegExp(QUESTIONS_RE.source, 'g'), '').split('\n')) {
    // A fenced block (the Run part's commands) is not prose: it never joins a part's text.
    const fenceLine = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      if (fenceLine !== null && line.trim().startsWith(fence)) fence = null
      continue
    }
    if (fenceLine !== null) { fence = fenceLine[1]!; continue }
    // The Run part ends the part before it and keeps its own lines (`When:`, `Where:`...) out of every part.
    if (runLabelOf(line) !== null) { current = null; continue }
    const match = LABEL_LINE.exec(line)
    const label = match?.[1]?.toLowerCase()
    const entry = label === undefined ? undefined : LABELS.find((l) => l.label.toLowerCase() === (label === 'why james' ? 'why owner' : label))
    if (match !== null && entry !== undefined) {
      current = entry.key
      found[current] = [match[2] ?? '']
    } else if (current !== null && line.trim() !== '' && !/^#{1,6}\s/.test(line)) {
      found[current]?.push(line.trim())
    }
  }
  const text = (key: keyof BriefParts): string => (found[key] ?? []).join(' ').replace(/\s+/g, ' ').trim()
  const what = text('what')
  if (what === '') return null
  return { what, why: text('why'), evidence: text('evidence'), recommendation: text('recommendation'), options: text('options') }
}

/** The raw JSON inside a block's `docketship:questions` comment, or null when the block has none. */
function questionsJsonOf(block: string): string | null {
  return QUESTIONS_RE.exec(block)?.[1] ?? null
}

/** The block's questions: `ok` with the array, `absent` with no comment, or `invalid` with why the comment fails (not JSON, or the schema's first issue). */
type QuestionsRead = { kind: 'ok'; questions: BriefQuestions } | { kind: 'absent' } | { kind: 'invalid'; reason: string }
export function readQuestions(block: string): QuestionsRead {
  const json = questionsJsonOf(block)
  if (json === null) return { kind: 'absent' }
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return { kind: 'invalid', reason: 'the comment is not JSON' }
  }
  const parsed = QuestionsSchema.safeParse(value)
  if (parsed.success) return { kind: 'ok', questions: parsed.data }
  const issue = parsed.error.issues[0]
  return { kind: 'invalid', reason: `${issue?.path.join('.') || 'questions'}: ${issue?.message ?? 'fails the schema'}` }
}

/** The `<!-- docketship:questions [...] -->` comment for an array; a `-->` inside the JSON is escaped so it cannot close the comment. */
export function questionsCommentText(questions: BriefQuestions): string {
  return `<!-- docketship:questions ${JSON.stringify(questions).replace(/-->/g, '--\\u003e')} -->`
}

/** The comment body for a brief: the hidden marker, then the thread's `## For the owner` block. */
export function briefCommentText(head: string | null, block: string): string {
  const json = JSON.stringify(head === null ? {} : { head }).replace(/-->/g, '--\\u003e')
  return `<!-- docketship:brief ${json} -->\n${block.trim()}`
}

/** The brief in a comment body, or null when the comment is not a brief comment. The marker must open the comment, so a quoted copy in a reply does not count. */
export function parseBriefComment(comment: string): Brief | null {
  const match = MARKER_RE.exec(comment)
  if (match === null) return null
  let head: string | null = null
  try {
    const json: unknown = JSON.parse(match[1] ?? '{}')
    const value = typeof json === 'object' && json !== null ? (json as { head?: unknown }).head : undefined
    head = typeof value === 'string' && value !== '' ? value : null
  } catch {
    return null
  }
  const body = comment.slice(match[0].length)
  const parts = parseOwnerBrief(body)
  if (parts === null) return null
  const questions = readQuestions(body)
  const ownerRun = parseOwnerRun(body)
  return { head, parts, ...(questions.kind === 'ok' ? { questions: questions.questions } : {}), ...(ownerRun === null ? {} : { ownerRun }) }
}

/** The newest brief among the comments, in posting order. */
export function newestBrief(comments: readonly string[]): Brief | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const brief = parseBriefComment(comments[i] ?? '')
    if (brief !== null) return brief
  }
  return null
}

/**
 * The later activity that expires a brief: the owner answered it (`ownerAnsweredAt`), or the thread ran again (`endingRunAt`) or the hub launched one (`hubLaunchedAt`) and the ask is no longer the brief's (`asksForBrief`).
 * A brief with no `at` never expires this way.
 */
export interface BriefActivity {
  endingRunAt?: string | null
  hubLaunchedAt?: string | null
  ownerAnsweredAt?: string | null
  /** docketship#2744: the entries of the story body's `## Answered` section (`IssueFacts.answered`). A brief whose questions all sit in them is answered, at whatever time it was written. */
  answeredEntries?: readonly string[]
}

/** Lower case, markdown marks dropped, whitespace collapsed: how a brief's question and a body entry are compared. */
const plain = (text: string): string => text.toLowerCase().replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim()

/**
 * docketship#2744: true when the brief carries questions and each one appears in an entry of the story body's `## Answered` section. The owner answers by editing the body, which leaves no launch or
 * thread message for `ownerAnsweredAt` to see. A brief with no questions has no text tied to an entry, so it never counts as answered here.
 */
function isBriefAnswered(brief: Brief, answeredEntries: readonly string[] | undefined): boolean {
  const questions = brief.questions ?? []
  if (questions.length === 0 || answeredEntries === undefined || answeredEntries.length === 0) return false
  const entries = answeredEntries.map(plain)
  return questions.every((q) => entries.some((entry) => entry.includes(plain(q.question))))
}

/** Words that say nothing about which step an ask names. */
const ASK_STOP = new Set(['this', 'that', 'with', 'from', 'have', 'will', 'been', 'were', 'they', 'them', 'then', 'than', 'what', 'when', 'where', 'which', 'your', 'into', 'only', 'does', 'claude', 'owner'])
const askWords = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []).filter((w) => !ASK_STOP.has(w)))
/** An ask with fewer words than this is not compared: two words match many briefs. */
const ASK_MIN_WORDS = 4
/** The share of the ask's words the brief must hold. On the cards live on 2026-12-07, a thread that had moved to another ask shared 0.11 and the same ask in new words shared 0.86. */
const ASK_MIN_SHARE = 0.6

/** docketship#5555: true when the ask names the step the brief is about, read from the share of the ask's words the brief's parts and questions hold. `ask` carries no owner-only tag. */
function asksForBrief(ask: string | null, brief: Brief): boolean {
  // docketship#284: an ask that names the brief itself (`post the brief comment`, a `## For the owner` block) asks for it, whatever words the brief holds.
  if (ask !== null && /\bbrief comment\b|## For the owner\b/i.test(ask)) return true
  const words = [...askWords(ask ?? '')]
  if (words.length < ASK_MIN_WORDS) return false
  const run = brief.ownerRun
  const held = askWords([...Object.values(brief.parts), ...(brief.questions ?? []).flatMap((q) => [q.question, ...q.options.flatMap((o) => [o.label, o.description])]), run?.where ?? '', run?.changes ?? '', run?.pasteBack ?? '', ...(run?.steps ?? []), ...(run?.commands ?? [])].join(' '))
  return words.filter((w) => held.has(w)).length / words.length >= ASK_MIN_SHARE
}

/**
 * True when the owner pressed or wrote after the brief was written, or the story body holds every question of the brief under `## Answered`. A later run or hub launch supersedes it too, unless `ask` (what the
 * thread or the story asks the owner now) is still the brief's: a staleness check, a `/goal` or a nudge ends on the same step, and the brief is the only text that explains it.
 */
export function isBriefSuperseded(brief: Brief, activity: BriefActivity, ask: string | null = null): boolean {
  if (isBriefAnswered(brief, activity.answeredEntries)) return true
  if (brief.at === undefined) return false
  const written = Date.parse(brief.at)
  if (Number.isNaN(written)) return false
  const after = (t: string | null | undefined): boolean => t !== undefined && t !== null && Date.parse(t) > written
  // docketship#284: a run that ended after the owner answered, and still asks for this brief, re-asks it; the answer no longer expires it.
  const answered = after(activity.ownerAnsweredAt)
  const reasked = answered && activity.endingRunAt != null && activity.ownerAnsweredAt != null && Date.parse(activity.endingRunAt) > Date.parse(activity.ownerAnsweredAt) && asksForBrief(ask, brief)
  return (answered && !reasked) || ((after(activity.endingRunAt) || after(activity.hubLaunchedAt)) && !asksForBrief(ask, brief))
}

/** A brief is current when it names no head, or its head is a prefix of the PR's head (or the reverse, for a short sha). */
export function isBriefCurrent(brief: Brief, headSha: string | null): boolean {
  if (brief.head === null) return true
  if (headSha === null) return false
  return headSha.startsWith(brief.head) || brief.head.startsWith(headSha)
}
