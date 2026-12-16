// docketship#184: a Needs You card shows What it changes, Risk and After this. TypeSafe (https://docs.typesafe.ai/llms.txt) answers choices, not prose, so each field is a candidate sentence the code built and a Choice picked;
// the Risk level and reversibility are the Choice's answers and its reason is the code's sentence. A field whose answer is missing, outside the candidates or below the thresholds stays unset. Pure.
import type { CardRisk, InsightRead, RecommendationRead } from './model.js'

export type { InsightRead } from './model.js'

/** What the insight questions fill on a card. Each field is absent when the read did not back it. */
export interface CardInsight {
  changes?: string
  risk?: CardRisk
  after?: string
}

interface ChoiceQuestion {
  type: 'choice'
  instructions: string
  criteria: Record<string, string>
}

/** The same thresholds as the option pick (`recommendation-pick.ts`): an answer counts at this probability for its choice and this confidence. */
const MIN_PROBABILITY = 0.5
const MIN_CONFIDENCE = 0.5

const RISK_LEVELS = ['low', 'some', 'high'] as const
const REVERSIBLE = ['reversible', 'not-reversible'] as const

/** `3 files, +80 −2`: the diff size of a PR, as the card prints it. */
export function diffStat(diff: { files: number; added: number; removed: number }): string {
  return `${diff.files} file${diff.files === 1 ? '' : 's'}, +${diff.added} −${diff.removed}`
}

/** The lines the insight questions add to the request's state: the story, its epic and the diff size. */
export function insightState(insight: InsightRead): string[] {
  return [
    insight.story === undefined || insight.story === '' ? '' : `The story:\n${insight.story}`,
    insight.epic === undefined || insight.epic === '' ? '' : `The epic's outcome:\n${insight.epic}`,
    insight.diff === undefined ? '' : `The diff: ${diffStat(insight.diff)}`,
  ].filter((p) => p !== '')
}

const candidates = (prefix: string, sentences: readonly string[]): Record<string, string> => Object.fromEntries(sentences.map((s, i) => [`${prefix}${i}`, s]))

/** The insight's questions for a read, keyed `risk`, `reversible`, `changes` and `after`; a question with no candidates is left out. */
export function insightQuestions(read: RecommendationRead): Record<string, ChoiceQuestion> {
  const insight = read.insight
  if (insight === undefined) return {}
  const questions: Record<string, ChoiceQuestion> = {
    risk: {
      type: 'choice',
      instructions: 'How risky is it for the owner to take the action this card recommends? Read the thread, the pull request, the story and the diff size.',
      criteria: {
        low: 'low: it touches little, nothing in production or money or secrets, and a mistake costs minutes.',
        some: 'some: it touches shared behavior or many files, and a mistake costs hours to fix.',
        high: 'high: it touches production, secrets, money or data, or a mistake is hard to find.',
      },
    },
    reversible: {
      type: 'choice',
      instructions: 'Can the owner undo the action this card recommends with a revert or a re-run, and no lasting effect outside the repo?',
      criteria: { reversible: 'reversible: a revert or re-run undoes it.', 'not-reversible': 'not reversible: it sends, deletes, publishes or spends something that stays.' },
    },
  }
  if (insight.changes.length > 0) questions.changes = { type: 'choice', instructions: 'Which sentence says best what this change does?', criteria: candidates('c', insight.changes) }
  if (insight.after.length > 0) questions.after = { type: 'choice', instructions: 'Which sentence says best what happens next after the owner acts on this card?', criteria: candidates('a', insight.after) }
  return questions
}

type Answer = { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> }

/** The choice an answer names, when it is one of `allowed` and passes both thresholds. */
function confident(answer: Answer | undefined, allowed: readonly string[]): string | undefined {
  if (answer === undefined || typeof answer.choice !== 'string' || !allowed.includes(answer.choice)) return undefined
  const probability = Number(answer.probabilities?.[answer.choice])
  return Number.isFinite(probability) && probability >= MIN_PROBABILITY && typeof answer.confidence === 'number' && answer.confidence >= MIN_CONFIDENCE ? answer.choice : undefined
}

/** The fields a response fills. A missing field stays unset; a response with no answers fills none. */
export function readInsight(json: unknown, read: RecommendationRead): CardInsight {
  const insight = read.insight
  const answers = (json as { answers?: Record<string, Answer | undefined> } | null)?.answers
  if (insight === undefined || answers === undefined || answers === null) return {}
  const out: CardInsight = {}
  const changes = confident(answers.changes, insight.changes.map((_, i) => `c${i}`))
  if (changes !== undefined) {
    const sentence = insight.changes[Number(changes.slice(1))]!.trim()
    out.changes = insight.diff === undefined ? sentence : `${sentence} ${diffStat(insight.diff)}.`
  }
  const level = confident(answers.risk, RISK_LEVELS)
  const reversible = confident(answers.reversible, REVERSIBLE)
  if (level !== undefined && reversible !== undefined) out.risk = { level: level as CardRisk['level'], reversible: reversible === 'reversible', reason: insight.reason }
  const after = confident(answers.after, insight.after.map((_, i) => `a${i}`))
  if (after !== undefined) out.after = insight.after[Number(after.slice(1))]!
  return out
}

/** What `insightReadOf` reads off a card. Every field is optional; a card with nothing to read gets no insight read. */
export interface InsightInputs {
  thread?: string
  prBody?: string
  storyTitle?: string
  storyOutcome?: string
  epicTitle?: string
  diff?: { files: number; added: number; removed: number }
  /** The card's options, so After this can name what each press does. */
  options: ReadonlyArray<{ label: string; outcome: string }>
  /** The stories the PR closes, as `story:owner/repo#N`. */
  closes?: readonly string[]
  /** The head's CI state and how many of its files sit on a hold path; both absent on a card with no PR. */
  ci?: string
  heldFiles?: number
  /** docketship#210: the card is an epic's, which never has a pull request of its own. */
  epic?: boolean
  /** docketship#210: the card's story already has a pull request, whose CI and diff this read did not get. */
  hasPr?: boolean
}

const SENTENCE_MAX = 240
const PER_SOURCE = 3

/** docketship#222: a short sentence that leans on one before it (`This fixes them.`) says nothing alone. */
const ANAPHORIC = /^(?:this|that|it|these|those)\s+\w+(?:\s+(?:it|them|that|this|these|those|both|all))?[.!?]?$/i

// docketship#235: a sentence a thread wrote about its own work (`I added ...`), a reply that nudges a headline (`The line below was cut ...`) and a bare closing line (`Closes #2405`) say nothing the card's owner reads as a change.
const CHATTER: readonly RegExp[] = [
  /^I\s+(?:added|checked|posted|updated|filed|ran|verified|wrote|shortened|moved|left|recorded)\b/i,
  /\bline(?:\s+below)?\s+(?:was\s+cut|shortened)\b/i,
  /^Here\s+(?:they|it)\s+(?:are|is)\b/i,
  /^(?:Closes|Fixes|Resolves|Refs|Part of)\s+#\d+[.!]?$/i,
]

/** The tracker's own words as plain English: a markdown link keeps its label, `## Parked` is "open questions", a `owner:` or `cmd:` tag names the kind of check. */
function plainWords(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, '$1')
    .replace(/`?(?:story['’]s|epic['’]s)\s+`?##\s*Won['’]t`?/gi, 'scope rules')
    .replace(/`?##\s*Won['’]t`?/gi, 'scope rules')
    .replace(/`?##\s*Parked`?/gi, 'open questions')
    .replace(/`owner:`\s*items\b/gi, 'owner sign-off items')
    .replace(/`owner:`\s*item\b/gi, 'owner sign-off item')
    .replace(/`owner:`/gi, 'owner-only')
    .replace(/`(?:cmd|test|journey):`\s*items\b/gi, 'automated check items')
    .replace(/`(?:cmd|test|journey):`\s*item\b/gi, 'automated check item')
    .replace(/`(?:cmd|test|journey):`/gi, 'automated check')
}

/** The first sentences of a text, each cut at SENTENCE_MAX; fragments under 12 characters, bare anaphoric sentences and meta chatter are dropped. */
function sentencesOf(text: string | undefined): string[] {
  if (text === undefined) return []
  const paragraph = text.replace(/^#+\s.*$/gm, '').trim().split(/\n\s*\n/)[0] ?? ''
  return plainWords(paragraph).replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).map((t) => t.trim()).filter((t) => t.length >= 12 && !ANAPHORIC.test(t) && !CHATTER.some((re) => re.test(t))).slice(0, PER_SOURCE).map((t) => (t.length > SENTENCE_MAX ? `${t.slice(0, SENTENCE_MAX - 1).trimEnd()}…` : t))
}

// docketship#210: text a bot wrote about itself is not what a change does. A leading attribution line (`🤖 docketship · Sonnet 5.5`) and a leading YAML block (`---` fences, or a one-line `yaml id: "x"`) drop off before any sentence is read.
const BOT_HEADER = /^🤖\s*docketship[^\n]*(?:\n+|$)/
const FRONTMATTER = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n+|$)/
const YAML_ONE_LINE = /^yaml\s+id:\s*['"][^'"]+['"][^\n]*(?:\n+|$)/

/** The text without its leading bot attribution lines and YAML blocks; empty when nothing else is left. */
function proseOf(text: string | undefined): string {
  const strip = (t: string): string => t.replace(BOT_HEADER, '').replace(FRONTMATTER, '').replace(YAML_ONE_LINE, '').trim()
  let rest = text?.trim() ?? ''
  for (let next = strip(rest); next !== rest; next = strip(rest)) rest = next
  return rest
}

const issueNumber = (ref: string): string => ref.slice(ref.lastIndexOf('#'))

function riskReason(i: InsightInputs): string {
  // docketship#210: an epic has no PR to wait for, and a story with a linked PR has one; neither reads "No PR yet".
  if (i.ci === undefined) return i.epic === true || i.hasPr === true || (i.closes ?? []).length > 0 ? '' : 'No PR yet: the thread’s last message and the story are all there is to read.'
  const held = i.heldFiles ?? 0
  return [i.diff === undefined ? '' : diffStat(i.diff), held > 0 ? `${held} file${held === 1 ? '' : 's'} on a hold path` : 'no file on a hold path', `CI ${i.ci}`].filter((p) => p !== '').join('; ') + '.'
}

/** The insight read for a card: the sentences its changes can be, what comes after, and the Risk's reason. Null when the card has no text, story or diff to read. */
export function insightReadOf(i: InsightInputs): InsightRead | null {
  const story = proseOf(i.storyOutcome)
  const thread = proseOf(i.thread)
  const prBody = proseOf(i.prBody)
  if (story === '' && thread === '' && prBody === '' && i.diff === undefined) return null
  const changes = [...new Set([...sentencesOf(prBody), ...sentencesOf(thread), ...sentencesOf(story)])].slice(0, PER_SOURCE * 2)
  const closed = (i.closes ?? []).map(issueNumber)
  const after = [
    ...(closed.length === 0 ? [] : [`The PR merges and closes ${closed.join(', ')}.`]),
    ...i.options.filter((o) => o.outcome.trim() !== '').slice(0, 4).map((o) => `After ${o.label}: ${o.outcome}.`),
  ]
  const title = i.storyTitle?.trim() ?? ''
  return {
    ...(title === '' && story === '' ? {} : { story: [title, story].filter((p) => p !== '').join('. ') }),
    ...(i.epicTitle === undefined || i.epicTitle === '' ? {} : { epic: i.epicTitle }),
    ...(i.diff === undefined ? {} : { diff: i.diff }),
    changes,
    after,
    reason: riskReason(i),
  }
}

/** The decision with the insight laid over it. A field the insight leaves unset keeps what the decision already carries (a PR card's diff stat). */
export function withInsight<T extends CardInsight>(d: T, insight: CardInsight | undefined): T {
  if (insight === undefined) return d
  return {
    ...d,
    ...(insight.changes === undefined ? {} : { changes: insight.changes }),
    ...(insight.risk === undefined ? {} : { risk: insight.risk }),
    ...(insight.after === undefined ? {} : { after: insight.after }),
  }
}
