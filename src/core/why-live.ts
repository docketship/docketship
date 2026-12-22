// docketship#3486: the home's "Why isn't it live?" card. Pure: no I/O. The page builds one `WhyItem` per open story (and the PR it waits on) from the hub's rows and order reads;
// `whyLive` walks each epic's `blockedBy` edges to the first item that waits on nothing, and turns that item's facts into a six-step track, one blocker sentence and one button.
import type { ActionOp } from './model.js'

/** The six steps of the track, left to right. */
const WHY_STEPS = ['story', 'build', 'PR', 'CI', 'merge', 'live'] as const
type WhyStep = (typeof WHY_STEPS)[number]
type TrackState = 'done' | 'now' | 'bad' | 'wait' | 'todo'

/** The reason a hold carries when only the `on-hold` label holds it; a stamped sentence leaves it out, since the stamp already says it. */
export const ON_HOLD_LABEL_REASON = 'on-hold label'

/** What the hub holds about the item that is stuck, waiting, or moving. `idle` is an item with no thread, PR or hold: it never leads a line. */
export type WhyFacts =
  | { kind: 'idle' }
  /** A red PR: the failing checks with the first line of each one's output (the done-when comment carries its item and output), and its conflict. `conflict.base` is null while the row names no base. */
  | { kind: 'red'; checks: Array<{ name: string; line: string | null }>; conflict: { base: string | null } | null }
  /** A merge the hub stopped retrying at `sha`; `sha` and `tries` are null while the hub keeps neither (#3477). */
  | { kind: 'merge-refused'; sha: string | null; tries: number | null; reason: string }
  /** A hold; `by` and `at` are null while the hub keeps neither. */
  | { kind: 'held'; by: string | null; at: string | null; reason: string }
  /** `need` is the row's needs-owner need; absent (a thread that asks) reads as `answer`. */
  | { kind: 'question'; text: string; need?: string }
  /** A PR the owner has to review: the holds that keep it from merging. */
  | { kind: 'review'; holds: string[] }
  | { kind: 'moving'; step: WhyStep; text: string }

export interface WhyItem {
  /** `owner/repo#N`. */
  ref: string
  title: string
  /** Open blockers of this item, as refs. */
  blockedBy: string[]
  /** The ref of the open PR this item is waiting on or has in the hub row's own case, or null (#5261: a press sends it back as a row key). */
  pr: string | null
  facts: WhyFacts
}

export interface WhyEpic {
  ref: string
  name: string
  /** The epic's open stories in priority order. */
  stories: string[]
}

type WhyTone = 'stuck' | 'you' | 'moving'

/** docketship#5083: why a stuck epic is stalled, one cause per epic, read from the PR's facts: a failing check (`ci-red`), a conflict with its base, a blocker the first story waits on, or a hold (the hub stopped its merge, or a hold label). */
export type StalledCause = 'ci-red' | 'conflict' | 'waiting' | 'held' | 'review'

export interface WhyLine {
  epic: { ref: string; name: string }
  /** The epic's first unfinished story. */
  ref: string
  title: string
  /** `PR #3482` when the first story has its own PR and waits on nothing. */
  pr: string | null
  /** `waits on #3448 → PR #3462`, or null when the first story waits on nothing. */
  chain: string | null
  sentence: string
  /** The row keys the button can press on, best first: the PR row of the item that is stuck, then its story row. */
  targets: string[]
  /** The line's first choice; the button the page shows when it has not read the rows. */
  button: { op: ActionOp; label: string } | null
  /** Every op that fits the line, best first. The Stalled panel's own steps are in `src/core/kickstart.ts`. */
  choices?: WhyChoice[]
  /** docketship#5024: the buttons a stuck line shows beside its own, Discuss and Second look, each pressed on the first target row that offers its op. Absent: none. */
  extras?: WhyExtra[]
  tone: WhyTone
  track: TrackState[]
  /** docketship#5083: the one cause of a stalled line (`causeOf`); null for a line that needs the owner or is moving. */
  cause: StalledCause | null
}

/** One op that fits a line. `text`: `sentence` sends the blocker sentence with the press; `input` asks the owner for the text first. */
interface WhyChoice {
  op: ActionOp
  label: string
  text?: 'sentence' | 'input'
}

/** docketship#5024: Discuss opens a live T3 thread on the blocker; Second look sends the blocker's thread a recheck brief and starts no conversation. */
interface WhyExtra {
  op: ActionOp
  label: 'Discuss' | 'Second look'
}

const DISCUSS: WhyExtra = { op: 'discuss', label: 'Discuss' }
const SECOND_LOOK: WhyExtra = { op: 'reply', label: 'Second look' }

const TONE_ORDER: readonly WhyTone[] = ['stuck', 'you', 'moving']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

const repoOf = (ref: string): string => ref.slice(0, ref.lastIndexOf('#'))
const numberOf = (ref: string): string => ref.slice(ref.lastIndexOf('#'))
/** `#3448` in the epic's own repo; `owner/repo#3448` in another. Repos compare case-blind, since an order's refs are lowercased and a row's key keeps the repo's case. */
const shortRef = (ref: string, home: string): string => (repoOf(ref).toLowerCase() === home.toLowerCase() ? numberOf(ref) : ref)

function dayMonth(iso: string): string | null {
  const t = new Date(iso)
  return Number.isNaN(t.getTime()) ? null : `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}`
}

function firstSentence(text: string): string {
  const t = text.trim()
  const m = /^[^.!?]*[.!?]/.exec(t)
  return m === null ? t : m[0]
}

/** The first sentence of a need's text, capitalised, with an end mark. */
function sentenceOf(text: string): string {
  const t = firstSentence(text).trim()
  const cap = t.charAt(0).toUpperCase() + t.slice(1)
  return /[.!?]$/.test(cap) ? cap : `${cap}.`
}

const EPIC_NAME_CAP = 40
const TYPE_PREFIX = /^[a-z]+(?:\([^)]*\))?!?:\s+/

/** A story title without its `type(scope):` prefix. */
export function plainTitle(title: string): string {
  const rest = title.replace(TYPE_PREFIX, '')
  return rest === '' ? title : rest
}

function shortName(name: string): string {
  const bare = name.replace(/^\s*epic\s*:\s*/i, '').trim()
  return bare.length > EPIC_NAME_CAP ? `${bare.slice(0, EPIC_NAME_CAP - 1).trimEnd()}\u2026` : bare
}

function track(at: number, mark: TrackState): TrackState[] {
  return WHY_STEPS.map((_, i) => (i < at ? 'done' : i === at ? mark : 'todo'))
}

interface Reading {
  extras?: WhyExtra[]
  sentence: string
  button: WhyLine['button']
  choices: WhyChoice[]
  tone: WhyTone
  track: TrackState[]
}

const NEW_THREAD: WhyChoice = { op: 'thread-on-this', label: 'Start a thread', text: 'sentence' }
const RETRY: WhyChoice = { op: 'retry', label: 'Retry thread' }
const HOLD_TEXT_CAP = 100
const REPLY_TYPED: WhyChoice = { op: 'reply', label: 'Reply to thread', text: 'input' }

function reading(sentence: string, choices: WhyChoice[], tone: WhyTone, steps: TrackState[]): Reading {
  const first = choices[0]
  // docketship#5024: a stuck line (red PR, refused merge) also offers Discuss and Second look.
  return { sentence, button: first === undefined ? null : { op: first.op, label: first.label }, choices, ...(tone === 'stuck' ? { extras: [DISCUSS, SECOND_LOOK] } : {}), tone, track: steps }
}

function read(facts: Exclude<WhyFacts, { kind: 'idle' }>): Reading {
  switch (facts.kind) {
    case 'red': {
      const first = facts.checks[0]
      const more = facts.checks.length > 1 ? ` ${facts.checks.length - 1} more failing.` : ''
      const conflict = facts.conflict === null ? null : `onflicts with ${facts.conflict.base ?? 'its base'}.`
      const check = first === undefined ? null : `${first.name} red${first.line === null ? '' : `: ${first.line}`}.${more}`
      const sentence = check !== null && conflict !== null ? `${check} Also c${conflict}` : check ?? (conflict === null ? 'The PR is red.' : `C${conflict}`)
      const rebase = first === undefined && facts.conflict !== null
      // The owner, 2026-11-16: a red PR takes Fix when its row offers it, else a new thread, else a retry of the failed one. docketship#5024: Discuss and Second look sit beside it (`extras`).
      return reading(sentence, [{ op: 'fix', label: rebase ? 'Rebase' : 'Fix' }, NEW_THREAD, RETRY], 'stuck', track(3, 'bad'))
    }
    case 'merge-refused': {
      const tries = facts.tries === null ? '' : ` after ${facts.tries} ${facts.tries === 1 ? 'try' : 'tries'}`
      return reading(`The hub stopped retrying the merge${facts.sha === null ? '' : ` at ${facts.sha}`}${tries}: ${facts.reason}.`, [{ op: 'merge-now', label: 'Retry merge' }, { op: 'merge', label: 'Merge' }, NEW_THREAD], 'stuck', track(4, 'bad'))
    }
    case 'held': {
      const day = facts.at === null ? null : dayMonth(facts.at)
      // docketship#3494: a marker hold's own reason follows its stamp; the label hold has none to add.
      const reason = facts.reason.length > HOLD_TEXT_CAP ? `${facts.reason.slice(0, HOLD_TEXT_CAP - 1).trimEnd()}\u2026` : facts.reason
      const why = reason === ON_HOLD_LABEL_REASON || reason.trim() === '' ? '' : `: ${reason}`
      const sentence = facts.by === null && day === null ? `On hold: ${reason}.` : `On hold${facts.by === null ? '' : ` by ${facts.by}`}${day === null ? '' : ` since ${day}`}${why}.`
      return reading(sentence, [{ op: 'release', label: 'Release hold' }, { op: 'settle', label: 'Settle' }, REPLY_TYPED], 'you', track(0, 'wait'))
    }
    case 'question': {
      const need = facts.need ?? 'answer'
      if (need === 'stopped') return reading(sentenceOf(facts.text), [{ op: 'start-new', label: 'Start new' }, NEW_THREAD], 'you', track(0, 'wait'))
      if (need === 'define') return reading(sentenceOf(facts.text), [{ op: 'define', label: 'Define' }, REPLY_TYPED], 'you', track(0, 'wait'))
      // An approve-pending story offers Approve; a thread that asks while it runs offers only a reply, which carries the owner's typed answer.
      const sentence = need === 'answer' ? `Open question: ${firstSentence(facts.text)}` : sentenceOf(facts.text)
      return reading(sentence, [{ op: 'answer', label: 'Answer' }, { op: 'approve', label: 'Approve' }, { op: 'answer-with-text', label: 'Answer', text: 'input' }, { op: 'reply', label: 'Answer', text: 'input' }], 'you', track(0, 'wait'))
    }
    case 'review':
      return reading(`Waiting on your review: ${facts.holds[0] ?? 'no hold named'}.`, [{ op: 'review', label: 'Start review' }, REPLY_TYPED], 'you', track(2, 'wait'))
    case 'moving':
      return reading(facts.text, [], 'moving', track(WHY_STEPS.indexOf(facts.step), 'now'))
  }
}

/**
 * docketship#5083: the one cause of a stalled (tone `stuck`) epic, read from the facts of the item it waits on. A first story that waits on another item is `waiting`, whatever the blocker's PR shows;
 * else a red PR whose only failing check is `moscow-review` is `review`; any other red PR is `ci-red` when a check fails (a red PR with no named check too) and `conflict` when only a merge conflict is left, and a merge the hub stopped is `held`. Any other fact stalls nothing.
 */
export function causeOf(facts: WhyFacts, waits: boolean): StalledCause | null {
  if (facts.kind !== 'red' && facts.kind !== 'merge-refused') return null
  if (waits) return 'waiting'
  // A red PR whose only failing check is `moscow-review` waits on a review of its head. A rerun pushes an empty commit, which moves the head and makes any review stale again (live, 2026-12-22).
  if (facts.kind === 'red' && facts.conflict === null && facts.checks.length > 0 && facts.checks.every((check) => check.name.toLowerCase() === 'moscow-review')) return 'review'
  return facts.kind === 'merge-refused' ? 'held' : facts.checks.length === 0 && facts.conflict !== null ? 'conflict' : 'ci-red'
}

/** From the epic's first unfinished story, follow `blockedBy` to the first item that waits on no open item the page holds; a cycle stops at the first repeat. Returns the visited items in order. */
function walk(start: WhyItem, items: ReadonlyMap<string, WhyItem>): WhyItem[] {
  const path = [start]
  const seen = new Set([start.ref])
  for (let at = start; ; ) {
    const next = at.blockedBy.map((r) => items.get(r)).find((i): i is WhyItem => i !== undefined && !seen.has(i.ref))
    if (next === undefined) return path
    path.push(next)
    seen.add(next.ref)
    at = next
  }
}

/** One line per epic that has an unfinished story with a thread, a PR or a hold, worst first (stuck, needs you, moving), in epic order within a tone. */
export function whyLive(epics: readonly WhyEpic[], items: readonly WhyItem[]): WhyLine[] {
  const byRef = new Map(items.map((i) => [i.ref, i]))
  const lines: WhyLine[] = []
  const ended = new Set<string>()
  for (const epic of epics) {
    const first = epic.stories.map((r) => byRef.get(r)).find((i): i is WhyItem => i !== undefined)
    if (first === undefined) continue
    const path = walk(first, byRef)
    const end = path[path.length - 1] as WhyItem
    if (end.facts.kind === 'idle') continue
    // Two epics that end at one story show one line: the first epic's.
    if (ended.has(end.ref)) continue
    ended.add(end.ref)
    const home = repoOf(epic.ref)
    const hops = path.slice(1).map((i) => shortRef(i.ref, home))
    const prLabel = end.pr === null ? null : `PR ${shortRef(end.pr, home)}`
    const chain = path.length === 1 ? null : `waits on ${[...hops, ...(prLabel === null ? [] : [prLabel])].join(' → ')}`
    const reading = read(end.facts)
    lines.push({ epic: { ref: epic.ref, name: shortName(epic.name) }, ref: first.ref, title: plainTitle(first.title), pr: path.length === 1 ? prLabel : null, chain, targets: [...(end.pr === null ? [] : [`pr:${end.pr}`]), `story:${end.ref}`], ...reading, cause: reading.tone === 'stuck' ? causeOf(end.facts, chain !== null) : null })
  }
  return lines.map((line, index) => ({ line, index })).sort((a, b) => TONE_ORDER.indexOf(a.line.tone) - TONE_ORDER.indexOf(b.line.tone) || a.index - b.index).map(({ line }) => line)
}

type ActionRow = { key: string; actions: ReadonlyArray<{ op: string; disabled?: string }> }

/** What a stuck line's extra does on the rows the page read: the press, or the reason it is grey. */
export type WhyExtraButton = { label: WhyExtra['label']; key: string; op: ActionOp; text: string } | { label: WhyExtra['label']; reason: string }

/** The blocker's own issue and PR, from the line's targets (`pr:<ref>` and `story:<ref>`). */
function blockerOf(line: WhyLine): { issue: string | null; pr: string | null } {
  const of = (prefix: string): string | null => line.targets.find((t) => t.startsWith(prefix))?.slice(prefix.length) ?? null
  return { issue: of('story:'), pr: of('pr:') }
}

/** What Discuss sends into the new thread's first message: the epic, the blocker's issue and PR, and the cause. */
function discussContext(line: WhyLine): string {
  const { issue, pr } = blockerOf(line)
  return [`Epic: ${line.epic.name} (${line.epic.ref}).`, issue === null ? null : `Issue: ${issue}.`, pr === null ? null : `PR: ${pr}.`, `Cause: ${line.sentence}`].filter((part): part is string => part !== null).join('\n')
}

/** The brief Second look sends to the blocker's thread: recheck the question as posed, answer with one WAITING ON OWNER line, hold no conversation. */
export function secondLookBrief(line: WhyLine): string {
  const { issue, pr } = blockerOf(line)
  return [
    'Second look. The owner does not trust the question below as posed and wants it rechecked. Hold no conversation: do the recheck and end your turn.',
    `Epic: ${line.epic.name} (${line.epic.ref}).`,
    issue === null ? null : `Issue: ${issue}.`,
    pr === null ? null : `PR: ${pr}.`,
    `Question as posed: ${line.sentence}`,
    'Recheck it against the issue, the PR and its checks as they are now. Then end your final message with exactly one of these lines, and nothing after it:',
    'WAITING ON OWNER: Second look, rephrased: <the question in one plain sentence, with your recommendation>',
    'WAITING ON OWNER: Second look, confirmed: <the question as posed stands>, since <one fact that you checked>',
  ].filter((part): part is string => part !== null).join('\n')
}

/** A row key as the owner reads it: `pr:acme/app#91` is `PR acme/app#91`, `story:acme/app#7` is `story acme/app#7`. */
export const rowName = (key: string): string => {
  const at = key.indexOf(':')
  if (at < 0) return key
  const kind = key.slice(0, at)
  return `${kind === 'pr' ? 'PR' : kind} ${key.slice(at + 1)}`
}

/** docketship#5024: each extra of a stuck line on the first target row that offers its op enabled, or grey with the reason (a disabled op's own tooltip, or what the rows offer instead). */
export function whyLiveExtras(line: WhyLine, rows: readonly ActionRow[]): WhyExtraButton[] {
  const targets = line.targets.flatMap((target) => rows.find((r) => r.key.toLowerCase() === target.toLowerCase()) ?? [])
  return (line.extras ?? []).map((extra): WhyExtraButton => {
    const row = targets.find((r) => r.actions.some((a) => a.op === extra.op && a.disabled === undefined))
    if (row !== undefined) return { label: extra.label, key: row.key, op: extra.op, text: extra.op === 'discuss' ? discussContext(line) : secondLookBrief(line) }
    const off = targets.flatMap((r) => r.actions.filter((a) => a.op === extra.op && a.disabled !== undefined))[0]
    if (off !== undefined) return { label: extra.label, reason: `${extra.label}: ${off.disabled}` }
    if (targets.length === 0) return { label: extra.label, reason: `The hub has no row for ${line.targets.map(rowName).join(' or ')}.` }
    return { label: extra.label, reason: `${extra.label} is not available on ${targets.map((r) => rowName(r.key)).join(' or ')} right now.` }
  })
}
