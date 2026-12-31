// Every needs-you row carries a decision for the owner (the owner, 2026-11-11: a row named after a hub state, such as "closing stories closed: close or reopen", is a bug).
// Pure: the row's state and its presentation become a plain question, why it is the owner's, the options with what each does, and Claude's pick when the facts settle it.
import { blockerOfHold, isUnlistedBlocker, UNLISTED_BLOCKER } from './blocker-hold.js'
import { isBriefCurrent, isBriefSuperseded, type Brief } from './brief.js'
import { diffStat, insightReadOf } from './card-insight.js'
import { checkCounts, readyChecks } from './checks.js'
import { reportsPassedVerification } from './epic-verified.js'
import { matchesHoldGlob } from './facts.js'
import { runCard, type RunRead } from './run-step.js'
import { classifyFixNote, redDecision } from './red-card.js'
import type { ActionOp, CheckTiers, Checks, Decision, DecisionFacts, Presentation, PrSnapshot, RecommendationRead, RowState, StoryAsk, StoryProgress } from './model.js'
import { ownerName } from './owner.js'
import { OWNER_ONLY_DEFAULT, ownerOnlyMatch } from './answer-pass.js'
import { legacyStatedRecommendation } from './legacy-recommendation.js'
import { claudeRecommendsLine } from './recommendation-line.js'
import { parseParkedQuestion, type ParkedQuestion } from './parked-options.js'
import { payloadRecommendationText } from './recommendation-payload.js'
import { plainRefusal, refusalOfHold } from './merge-refusal.js'
import { breaksOf, oneSentence, plainQuestion, recommendationFromRest, splitParagraphs, whyFromRest } from './card-text.js'
import { draftQuestion, isImperativeClause, questionProblems } from './question-lint.js'
import { unwrapMarkerLine } from './prose-normalize.js'
import { secondPersonText } from './card-lint.js'
import { messageSteps, type MessageSteps } from './message-steps.js'
import { mergedQuestion, runWaitOf, waitGate, type PrNumbers } from './run-wait.js'

/** What each button does, in the owner's words. Ops not listed here are links or row housekeeping and are not offered as choices. */
const OUTCOME: Partial<Record<ActionOp, { label: string; outcome: string }>> = {
  reply: { label: 'Reply', outcome: 'send the thread your answer; it carries on' },
  settle: { label: 'Settle thread', outcome: 'mark the thread settled; the story and any PR stay as they are' },
  resume: { label: 'Resume', outcome: 'the thread picks up where it stopped' },
  'start-new': { label: 'Start new', outcome: 'a fresh thread takes the story from the top' },
  retry: { label: 'Retry', outcome: 'try the start again' },
  dismiss: { label: 'Dismiss', outcome: 'clear the failure without starting anything' },
  restore: { label: 'Restore', outcome: 'rebuild the worktree from its branch' },
  'rerun-checks': { label: 'Re-run checks', outcome: 'the hub re-runs the failing checks at the PR head' },
  'close-pr': { label: 'Close PR', outcome: 'the PR closes unmerged, and its change does not land' },
  close: { label: 'Close', outcome: 'close the issue' },
  approve: { label: 'Approve', outcome: 'mark it approved so automation can build it' },
  verify: { label: 'Verify', outcome: 'a thread checks the epic delivered its outcome, then reports' },
  review: { label: 'Start review', outcome: 'a thread reviews the PR and reports back' },
  'mark-reviewed': { label: 'Mark reviewed', outcome: 'record your review so the PR can merge' },
  merge: { label: 'Merge', outcome: 'merge the PR now' },
  activate: { label: 'Activate', outcome: 'the epic goes live and its stories can start' },
  answer: { label: 'Answer in T3', outcome: 'opens a thread in T3 that asks you each open question, one at a time; you answer there' },
  // docketship#208: every op a needs-you row lists has a label and a world-level outcome, so no card shows Close as its only button.
  start: { label: 'Start', outcome: 'start a new agent run on this story' },
  bind: { label: 'Reconnect thread', outcome: 're-attach the disconnected agent thread so work continues' },
  retire: { label: 'Retire thread', outcome: 'drop the lost thread record so a fresh run can start' },
  'accept-item': { label: 'Accept', outcome: 'record your sign-off on the issue so it can close' },
  'file-follow-up': { label: 'File follow-up story', outcome: 'open a new GitHub story for the remaining items' },
  reopen: { label: 'Reopen', outcome: 'reopen the issue on GitHub' },
  'resolve-conflict': { label: 'Resolve conflict', outcome: 'start an agent run to rebase the branch and resolve merge conflicts' },
  'thread-on-this': { label: 'Open thread', outcome: 'open a T3 thread on this item' },
}

/** docketship#208: a thread that ended `WAITING ON OWNER: grant docketship#96 a new launch budget (Claude cannot grant spend)`. Only the owner grants spend, and the story's Answer press grants the window. */
export const asksBudgetGrant = (text: string): boolean => /\bgrant\b[^.?]*\bbudget\b/i.test(text) && !/\b(?:do not|don't|never|cannot|can't)\s+grant\b[^.?]*\bbudget\b/i.test(text)

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Leading labels a thread or the hub put on a question: `Owner-only:`, `Asking:`, `WAITING ON JAMES:` and the owner's name. The card names the owner already, so the question starts at the ask. */
function clean(text: string): string {
  const name = ownerName()
  const owner = [name, name.split(/\s+/)[0] ?? name].filter((n, i, all) => n !== '' && all.indexOf(n) === i).map(escapeRe).join('|')
  const label = new RegExp(`^(?:[A-Za-z]+-only|Asking|Asked|WAITING ON [A-Za-z]+|${owner}|James|You)\\s*:\\s*`, 'i')
  // docketship#224: a label a thread wrapped in markdown (`**WAITING ON OWNER:** x`, a whole-line backtick) is read bare, and only when a label follows, so `**Parked:**` keeps its form.
  const bare = (t: string): string => {
    const nl = t.indexOf('\n')
    const unwrapped = unwrapMarkerLine(nl < 0 ? t : t.slice(0, nl))
    return label.test(unwrapped) ? `${unwrapped}${nl < 0 ? '' : t.slice(nl)}` : t
  }
  let out = text.trim()
  for (let next = bare(out).replace(label, '').trim(); next !== out; next = bare(out).replace(label, '').trim()) out = next
  return out
}

/** A class tag such as `spend` says what kind of decision it is, not what to decide: at most three words and no question mark. */
const isBareTag = (text: string): boolean => !text.includes('?') && text.split(/\s+/).length <= 3

/** Hold reasons read `touches infra/**`; the question names the paths once, joined with "and". A blocker hold reads "the open blocker o/r#9". Negated globs (`infra/[!t]*`) read in plain words (`infra/* (except t*)`). */
const plainHoldPath = (p: string): string => p.replace(/\/\[!([^\]]+)\]\*/g, '/* (except $1*)')
const heldList = (holds: readonly string[]): string => {
  const paths = holds.map((h) => { const ref = blockerOfHold(h); return ref === null ? plainHoldPath(h.replace(/^touches\s+/i, '')) : isUnlistedBlocker(ref) ? ref : `the open blocker ${ref}` })
  return paths.length === 0 ? 'a held path' : paths.length === 1 ? paths[0]! : `${paths.slice(0, -1).join(', ')} and ${paths.at(-1)}`
}

/** docketship#4616: what the hub read about a story whose last build thread ended as finished: why it did not close the story itself (null: nothing holds it) and the story's Done-when lines. */
interface DoneClaimInput { hold: string | null; doneWhen: StoryAsk['doneWhen'] }

/** docketship#4616: a thread's finished ending ticks no Done-when line, so the card states the unticked lines and the hold, and claims nothing about the Done-when. */
function doneClaimedFrame(claim: DoneClaimInput | undefined): Frame {
  const lines = claim?.doneWhen ?? []
  const unticked = lines.filter((line) => line.unticked === true)
  const held = claim === undefined || claim.hold === null ? '' : ` The hub did not close the story itself: ${claim.hold}.`
  if (unticked.length === 0) return { question: 'Close the story now that its last build thread ended as finished?', why: `A thread's finished ending does not show that the Done-when holds.${held}` }
  return {
    question: `Close the story with ${unticked.length < lines.length ? `${unticked.length} of its ${lines.length} Done-when lines` : lines.length === 1 ? 'its 1 Done-when line' : `all ${lines.length} of its Done-when lines`} still unticked?`,
    why: `Its last build thread ended as finished, and that ending ticks no Done-when line. The lines still unticked are listed under Done when.${held}`,
    story: { outcome: '', doneWhen: unticked },
  }
}

/** What `framing` returns: the question, why it is the owner's, the pick, and the one fact behind the pick when the hub has one. */
interface Frame { question: string; /** The unaccepted `owner:` items an epic card offers to accept, one option each. */ acceptItems?: readonly string[]; /** docketship#4067: set when `question` is the thread's own words, so the hub can ask TypeSafe for a plainer one. */ threadAsk?: string; /** docketship#3838: the unanswered owner inputs an approve card lists. */ inputs?: Array<{ text: string; command?: string }>; /** docketship#3792: a budget park, whose Answer button grants a new budget window. */ budget?: true; why: string; pick?: ActionOp; fallback?: ActionOp; /** The reason after the pick's label in the card's recommendation. */ reason?: string; /** What the story does and its Done-when lines, for an Approve card. */ story?: StoryAsk; /** A recommendation that names no option button (the card has no pick). */ recommendation?: string; /** docketship#3656: the thread's own options and default, read from a parked bullet that lists `(a)`, `(b)`. */ parked?: { questions: NonNullable<Decision['questions']>; recommendation: string | null } }

/** Plain words for each owner-only class (`OWNER_ONLY_DEFAULT`, src/core/answer-pass.ts), so a bare tag reads as a decision. */
export const CLASS_WORDS: Readonly<Record<string, string>> = {
  secret: 'a credential or secret',
  'service-restart': 'restarting a production service',
  'network-outage': 'a network outage on a machine',
  'physical-action': 'a step only you can take in person',
  spend: 'spending money',
  'production-merge': 'a release to production',
  'epic-closure': 'closing an epic',
  'owner-done-when': 'a check reserved for you',
  'pr-review': 'a PR labelled for your review',
  irreversible: 'a step that cannot be undone',
  architecture: 'a major architecture change',
  executive: 'a product or business decision',
  'mech-eng': 'a change that affects the mechanical engineering',
  partner: 'contacting an outside partner',
}

/** The hub's stand-ins for a missing question (`answerDetail`, src/core/facts.ts) and a thread's bare approval ask, normalized. */
export const NO_QUESTION = new Set(['', 'needs-decision label', 'needs-decision', 'needs decision', 'needs input', 'open question'])
export const APPROVAL = new Set(['approve', 'approval', 'approve spec', 'spec approval', 'spec-approval', 'approve the spec', 'approve story'])

/** docketship#3656: a parked bullet with lettered options asks its one question, keeps the context as the why, lists each option as a choice (the thread's default first, marked) and carries the default as the recommendation. */
function parkedFrame(parked: ParkedQuestion, whenNoContext: (summary: string) => string): Frame {
  // The owner, 2026-11-18: the description is what the label leaves out, so a card never prints the label twice.
  const rest = (o: ParkedQuestion['options'][number]): string => {
    const tail = o.text.startsWith(o.label) ? o.text.slice(o.label.length).replace(/^[\s,;:]+/, '').replace(/^\((.*)\)$/, '$1').replace(/^so /, '') : o.text
    return tail === '' ? '' : tail.charAt(0).toUpperCase() + tail.slice(1)
  }
  const choice = (o: ParkedQuestion['options'][number]): { label: string; description: string } => ({ label: o.label, description: rest(o) })
  const first = parked.options.find((o) => o.letter === parked.recommended)
  const choices = first === undefined ? parked.options.map(choice) : [{ ...choice(first), label: `${first.label} (Recommended)` }, ...parked.options.filter((o) => o !== first).map(choice)]
  // The owner, 2026-11-18: the why is the thread's context alone; the card's buttons say what they do.
  const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? '' : '.')
  // docketship#3780: what the thread does when nobody answers is context the owner reads before choosing.
  const summary = `${parked.options.length} options and ${first === undefined ? 'named no default' : `named ${first.label} as its default`}`
  const why = [parked.context === '' ? whenNoContext(summary) : parked.context, ...(parked.fallback === null ? [] : [`If nobody answers: ${parked.fallback}${/[.!?]$/.test(parked.fallback) ? '' : '.'}`])].join(' ')
  const recommendation = first === undefined ? parked.stated : `${first.label}. ${parked.reason === null ? 'The thread named this option as its default.' : sentence(parked.reason)}`
  return { question: parked.question, why, pick: 'answer', parked: { questions: [{ question: splitTag(parked.question).question, header: 'Decision', multiSelect: false, options: choices }], recommendation } }
}

/** The card's question for a story marked as needing the owner's answer. A vague ask (no question, a bare approval, a class tag) becomes a sentence built from the story's facts. */
/** src/budget/story-budget.ts `describeHit`: `docketship stopped spending on this story: its hour budget ran out (165.7 of 72 hours)`. */
/** The `spend.` lead is the tag of the budget park's `## Parked` bullet (`budgetQuestion`), which `clean` leaves behind. */
const BUDGET_PARK = /^(?:spend\.\s+)?docketship stopped spending on this story: its (\w+) budget ran out \(([^)]*)\)/i
/** The question `answerFrame` writes for a budget park; the dedupe folds these per repo. */
export const isBudgetQuestion = (question: string): boolean => /^Grant .* a new budget window\? Its \w+ budget ran out\b/.test(question)

/** docketship#3795: the fact that makes an answer card the owner's: the owner-only class its question falls under, else the label that parked it. */
function ownerClassWhy(ask: string, name: string): string {
  const cls = ownerOnlyMatch(ask, OWNER_ONLY_DEFAULT)
  return cls === null ? `${name} carries the needs-decision flag and its question falls under no owner-only class.` : `The question falls under the owner-only class "${cls}" (${CLASS_WORDS[cls] ?? cls}), which only ${ownerName()} decides.`
}

function answerFrame(detail: string, p: Presentation, title: string | undefined): Frame {
  const ask = clean(detail)
  const name = title === undefined ? 'this story' : `"${title}"`
  const norm = ask.toLowerCase().replace(/[.?!:\s]+$/, '').trim()
  if (NO_QUESTION.has(norm)) {
    return {
      question: `${title === undefined ? 'This story' : name} is flagged for your decision, but its thread wrote no question. Let Claude decide and carry on?`,
      why: 'The flag holds the story until someone answers. Only a product call, a major architecture or engineering change, or a step only you can take needs you.',
      pick: 'answer',
      reason: 'No question was written, so nothing here needs you; answer "Decide it yourself, log the choice, and carry on."',
    }
  }
  if (APPROVAL.has(norm)) {
    return {
      question: `Approve the spec for ${name} so automation can build it?`,
      why: `Approving marks ${name} approved; automation then builds it. Nothing runs until you approve.`,
      pick: 'approve',
      fallback: 'answer',
      reason: 'The thread asked only for spec approval and named no objection to the spec.',
    }
  }
  const budget = BUDGET_PARK.exec(ask.replace(/^\*\*Parked:\*\*\s*/, ''))
  if (budget !== null) {
    return {
      question: `Grant ${name} a new budget window? Its ${budget[1]} budget ran out (${budget[2]}).`,
      why: `${name} stopped because its ${budget[1]} budget ran out (${budget[2]}). Granting a new window lets a thread carry on; it spends again until the next limit.`,
      budget: true,
    }
  }
  const parked = parseParkedQuestion(ask)
  if (parked !== null) return parkedFrame(parked, (summary) => `${name} parked this question with ${summary}.`)
  if (title === undefined) return { question: ask, threadAsk: ask, why: ownerClassWhy(ask, 'This story'), pick: 'answer' }
  // A bare class tag (`Owner-only: spend`) names a kind of decision, so the question names the story it is about and the why says what each button does.
  return {
    question: isBareTag(ask) ? `Answer needed on ${name}: ${CLASS_WORDS[norm] ?? ask}` : ask,
    ...(isBareTag(ask) ? {} : { threadAsk: ask }),
    why: ownerClassWhy(ask, name),
    pick: 'answer',
  }
}

/**
 * The owner, 2026-11-18: the hub never invents a pick. A recommendation the thread wrote wins; else the hub's pick with the fact behind it (the frame's reason);
 * else null, and the card shows no recommendation.
 */
function cardRecommendation(frame: Frame, options: Decision['options'], pick: ActionOp | undefined): string | null {
  if (frame.parked?.recommendation != null) return frame.parked.recommendation
  if (frame.recommendation !== undefined) return frame.recommendation
  const stated = legacyStatedRecommendation(frame.question)
  if (stated !== null) return stated
  const chosen = options.find((o) => o.op === pick)
  return chosen !== undefined && frame.reason !== undefined ? `${chosen.label}. ${frame.reason}` : null
}

type RedWhy = Extract<RowState['facts'], { kind: 'red' }>['why'][number]

/** docketship#4291: each red reason in words, so no reason code reaches a card: `is` follows "The PR", and `step` tells the thread what to do about it. */
const RED_WORDS: Record<RedWhy, { is: string; step: string }> = {
  checks: { is: 'has red checks', step: 'Fix the red checks.' },
  'stale-status': { is: 'has a status check stuck pending', step: 'Get the stuck status check to report.' },
  conflict: { is: 'has a merge conflict', step: 'Rebase it on the base branch, resolve the conflicts so both sides keep their behavior, and push with --force-with-lease.' },
  'changes-requested': { is: 'has a review asking for changes', step: 'Make the changes the review asks for.' },
  'queue-ejected': { is: 'was removed from the merge queue', step: 'Fix what got it removed from the merge queue.' },
  'batch-failed': { is: 'failed the batch run', step: 'Fix what failed the batch run: its checks passed alone, and failed once merged with the PRs ahead of it in the batch.' },
}

/** Every red reason of a PR in words, with the failing checks named after the checks reason. */
const redWords = (why: readonly RedWhy[], failing: ReadonlyArray<{ name: string }> = []): string =>
  why.map((w) => `${RED_WORDS[w].is}${w === 'checks' && failing.length > 0 ? ` (${failing.map((f) => f.name).join(', ')})` : ''}`).join(' and ')

/** The reply that sends a held-red PR's thread back; its label names the checks or the conflict when that is the only reason. */
function heldRedReply(why: readonly RedWhy[]): Decision['options'][number] {
  const only = why.length === 1 ? why[0] : undefined
  const label = only === 'checks' ? 'Fix the checks, then ask again' : only === 'conflict' ? 'Resolve the conflict, then ask again' : 'Fix the PR, then ask again'
  return { op: 'reply', label, outcome: 'the thread clears what blocks the merge and asks for the merge again once the PR can merge', text: `The PR ${redWords(why)}. ${why.map((w) => RED_WORDS[w].step).join(' ')} Push, wait for the checks to pass, then ask ${ownerName()} to merge again.` }
}

/** The holds that name a path; a `merge refused:` hold is the hub's own record of a refused merge, which the card words apart. */
const pathHolds = (holds: readonly string[]): string[] => holds.filter((h) => refusalOfHold(h) === null)

const WORKFLOW_DIR = /^\.github\/workflows\//

/**
 * docketship#4067: the question and why of a held PR. With the PR's number the card asks `Merge #N?`; a held workflow file reads "a merge-hold workflow file". A refusal GitHub gave is
 * worded by its plain cause: the runner's error never reaches the card.
 */
function heldFrame(holds: readonly string[], pr: PrDecisionInput | undefined): Frame {
  const paths = pathHolds(holds).filter((h) => blockerOfHold(h) === null)
  const blockers = holds.flatMap((h) => blockerOfHold(h) ?? [])
  const blockerRefs = blockers.length < 2 ? blockers.join('') : `${blockers.slice(0, -1).join(', ')} and ${blockers.at(-1)}`
  const blocked = blockers.length === 0 ? '' : `${blockerRefs} still block${blockers.length === 1 ? 's' : ''} its story`
  const refusals = holds.flatMap((h) => { const r = refusalOfHold(h); return r === null ? [] : [plainRefusal(r)] })
  const lead = pr?.number === undefined ? 'Review this PR and let it merge?' : `Merge #${pr.number}?`
  const heldFiles = pr === undefined ? [] : pr.files.filter((file) => pr.holdPaths.some((glob) => matchesHoldGlob(file, glob)))
  const workflows = heldFiles.length > 0 && heldFiles.every((f) => WORKFLOW_DIR.test(f))
  const clause = paths.length === 0 ? '' : workflows && pr?.number !== undefined ? `It edits a merge-hold workflow file${heldFiles.length === 1 ? '' : 's'}` : `It touches ${heldList(paths)}`
  const refused = refusals.length === 0 ? '' : `GitHub refused the merge because ${refusals.join(' and ')}`
  const joined = `${[clause, blocked, refused].filter((t) => t !== '').join(', and ')}.`
  const sentence = joined.startsWith(UNLISTED_BLOCKER) ? `A${joined.slice(1)}` : joined
  const owner = ownerName()
  const heldWhy = workflows && pr?.number !== undefined ? `${heldFiles.map((f) => `\`${f}\``).join(', ')} ${heldFiles.length === 1 ? 'is' : 'are'} on the merge-hold list, so this PR waits for ${owner}.` : `A merge hold on ${heldList(paths)} stops it from merging itself, so it waits for your look.`
  const refusedWhy = refusals.length === 0 ? '' : `The hub tried to merge it and GitHub refused because ${refusals.join(' and ')}.`
  const blockedWhy = blockers.length === 0 ? '' : `The hub does not merge it by itself before ${blockerRefs} close${blockers.length === 1 ? 's' : ''}.`
  return { question: `${lead} ${sentence}`, why: [paths.length === 0 ? '' : heldWhy, blockedWhy, refusedWhy].filter((t) => t !== '').join(' ') }
}

/** The failure a failed start's label names, for its card. */
const failureOf = (p: Presentation): string => oneSentence(plainFailure(p.label.replace(/^Start failed:\s*/, '')))

/** docketship#235: the question of a failed start. A start that failed twice carries the nested label `Retried once, stuck again (Start failed: a; b): retry or drop`; its causes read once, in plain words. */
function failedStartQuestion(p: Presentation): string {
  const twice = /^Retried once, stuck again \((.+)\): retry or drop$/i.exec(p.label)
  if (twice === null) return `The start failed (${failureOf(p)}): try again?`
  const parts = twice[1]!.replace(/^Start failed:\s*/i, '').split(/;\s*/).map((t) => plainFailure(t).trim()).filter((t) => t !== '')
  const seen = new Set<string>()
  const reasons = parts.filter((t) => {
    const key = t.replace(/\bnew /g, '').toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return `The start failed twice (${reasons.length === 0 ? failureOf(p) : reasons.join('; ')}): try again?`
}

/** The launch codes a failed start's label can carry, written for a reader: the raw `not-listed` code and the bridge's own words for an internal fault (including nested `Retried once, stuck again (Start failed: ...)` strings). */
function plainFailure(text: string): string {
  return text
    .replace(/\bnot-listed\b/g, 'T3 did not list the new thread in time')
    .replace(/\bthe bridge hit a bug(?:\s+in step ([\w-]+))?/gi, (_m, step?: string) => (step === undefined ? 'an internal launch step failed' : `an internal launch step (${step}) failed`))
}

/** The trailing parenthetical of a `WAITING ON OWNER: <step> (<why>)` ending that says why Claude cannot run the step itself. */
const WAIT_REASON = /\s+\(([^()]{8,})\)\.?$/
const CANNOT_RUN = /\b(?:Claude|agent|only (?:you|the owner)|no access|cannot|can['’]t|may not|does not own|read-only|requires your|needs your|unset|403|daemon)\b/i

/** Splits the step a thread waits on from the reason it gives for why the owner must take it. A parenthetical that is not a reason stays in the step. */
function splitWaitingStep(raw: string): { step: string; rationale: string | null } {
  const m = WAIT_REASON.exec(raw)
  if (m === null || !CANNOT_RUN.test(m[1]!)) return { step: raw, rationale: null }
  return { step: raw.slice(0, m.index).trim(), rationale: m[1]!.trim() }
}

/** docketship#5555: the why of a thread waiting on the owner over a blocked marker: the reason the marker states. Null when no marker holds the story. */
function markerReason(facts: RowState['facts']): string | null {
  if (facts.kind !== 'held' || facts.why.code !== 'marker' || facts.why.text.trim() === '') return null
  return `${facts.why.text.trim().replace(/[.\s]+$/, '')}. The thread stopped until ${ownerName()} does this step.`
}

/** The card of an epic whose verify thread passed while `owner:` Done-when items wait: the owner accepts each one, and docketship closes the epic on its next pass. */
function acceptItemsFrame(items: readonly string[]): Frame {
  // ownerDoneWhenItems can leave the next bullet's `-` on an item's text; the card shows the item without it, and the option still sends the raw text its marker keys.
  const shown = items.map((item) => item.replace(/\s*\n-\s*$/, '').replace(/\s+/g, ' ').trim())
  const question = shown.length === 1
    ? `Accept this item so docketship can close the epic? "${shown[0]}"`
    : `Accept these ${shown.length} items so docketship can close the epic? ${shown.map((item, i) => `${i + 1}. "${item}"`).join(' ')}`
  return { question, why: 'The verify thread checked every Done-when item against develop and posted its evidence on the epic. Each item here is one only you can confirm, so the epic stays open until you accept it.', acceptItems: items }
}

function framing(state: RowState, p: Presentation, fixNote: string | null | undefined, nudgeCapSpent?: number, title?: string, pr?: PrDecisionInput, doneClaim?: DoneClaimInput, ownerItems?: readonly string[]): Frame {
  // docketship#211: a story whose parallel attempts finished asks the owner to compare them and keep one.
  const compared = /^Compare (\d+) attempts/i.exec(p.label)
  if (compared !== null) return { question: `Compare the ${compared[1]} finished attempts and pick which one to keep?`, why: p.label.includes('overdue') ? 'All parallel attempts finished more than three days ago; open the story to compare their diffs and keep the winner.' : 'The parallel attempts finished; open the story to compare their diffs and keep the winner.' }
  if (state.kind === 'busy') {
    const work = state.work
    // docketship#211: a live question outranks the story facts under it (a parked headline, an approval) and the card asks what the thread asks now; a held PR keeps its hold as the why.
    if (work.kind === 'asking' && work.question.trim() !== '') {
      const ask = clean(work.question)
      return { question: ask, threadAsk: ask, why: state.facts.kind === 'needs-review' ? heldFrame(state.facts.holds, pr).why : 'The thread asked this and waits until you answer it.' }
    }
    if (work.kind === 'failed') return { question: failedStartQuestion(p), why: 'Automation could not launch the thread, so the story sits still until someone retries or clears it.', pick: 'retry', reason: 'Automation could not launch the thread, so the story has not started; Try again repeats the launch.' }
    // docketship#110: a stalled thread's label (`Stalled: quiet`) is a state name, so the card asks what the owner can do about it.
    if (work.kind === 'stalled') return { question: work.why === 'no-first-reply' ? 'The thread never replied after it started. Check on it?' : 'The thread has gone quiet. Check on it?', why: 'The hub marked the thread stalled: its run shows no recent activity.' }
    if (work.kind === 'ended') {
      const ending = work.ending
      switch (ending.kind) {
        case 'claims-done': return { question: 'The thread says the work is done. Accept it?', why: 'It ended saying its Done-when holds. Check what it did, then settle it, or reply with what is still missing.' }
        case 'question': {
          // docketship#3780: a thread that ended on a bullet with options gets the same card as a parked one: one question, the options as choices, its recommendation.
          const why = 'The thread stopped to ask you this and waits until you reply.'
          const parked = parseParkedQuestion(clean(ending.text))
          return parked === null ? { question: clean(ending.text), threadAsk: clean(ending.text), why } : parkedFrame(parked, () => why)
        }
        case 'question-cancelled': return { question: 'The thread asked you something and the question was cancelled. Let it carry on?', why: 'It is paused on a question nobody answered.', pick: 'resume', reason: 'The thread asked a question and it was cancelled with no answer; Resume lets it carry on.' }
        case 'waiting-on':
          // The owner, 2026-11-12: a thread that ended asking the owner to merge a red PR asks for a step that cannot happen yet; the card names what blocks the merge and offers to send it back.
          // docketship#3466: the hub's rebase replies are spent, so the question says the conflict is still open and what the cap was.
          if (state.facts.kind === 'red' && nudgeCapSpent !== undefined && state.facts.why.includes('conflict')) return { question: `The PR still conflicts with its base after the thread used its ${nudgeCapSpent} nudges. Send it back to rebase?`, why: `It ended with: ${endedWith(clean(ending.text ?? p.label))} The hub sends no more rebase replies after ${nudgeCapSpent} nudges, so the step is yours.`, pick: 'reply', reason: `The PR conflicts with its base and the hub spent its ${nudgeCapSpent} rebase nudges.` }
          if (state.facts.kind === 'red') return { question: `The thread asks you to merge, but the PR ${redWords(state.facts.why)}. Send the thread back to unblock the merge?`, why: `It ended with: ${endedWith(clean(ending.text ?? p.label))} The PR ${redWords(state.facts.why)}, so a merge cannot happen and the step is not yours yet.`, pick: 'reply', reason: `The PR ${redWords(state.facts.why, state.facts.failing)}, so a merge cannot happen yet.` }
          // acme/widgets#1577: a held PR waits on the owner's review, which only Mark reviewed records. The card offers it without a pick: whether to mark it is the owner's call.
          // An epic whose verify thread passed and that still has an unaccepted `owner:` item: the owner accepts each item from the card, and docketship closes the epic.
          if (reportsPassedVerification(ending.text ?? '') && ownerItems !== undefined && ownerItems.length > 0) return acceptItemsFrame(ownerItems)
          {
            const { step, rationale } = splitWaitingStep(clean(p.label))
            const base = state.facts.kind === 'needs-review' ? `A merge hold on ${heldList(pathHolds(state.facts.holds))} makes this step yours, and the thread stopped until it is done.` : markerReason(state.facts)
            const reason = rationale === null ? null : `${capital(rationale.replace(/[.\s]+$/, ''))}.`
            const why = rationale === null ? base ?? "The thread's last run ended waiting on you for the step its message names." : [reason, base ?? 'The thread paused until you complete this step.'].join(' ')
            return { question: step, threadAsk: step, ...(asksBudgetGrant(ending.text ?? '') ? { budget: true as const } : {}), why }
          }
        case 'silent':
        case 'missing': return { question: 'The thread stopped without saying why. Start it again?', why: 'It ended with no result and no question, so nothing moves until a new run starts.', pick: 'start-new', reason: 'The thread ended with no result and no question; Start new begins a fresh run on the story.' }
        case 'worktree-missing': return { question: 'The thread’s checkout is gone. Rebuild it or start over?', why: 'The thread cannot carry on without its worktree.', pick: 'restore', reason: 'The thread\u2019s checkout is gone; Restore rebuilds it.' }
        case 'errored': return { question: `${oneSentence(p.label)}. Try again?`, why: 'The run ended on an error before it finished.', pick: 'start-new', reason: 'The run ended on an error before it finished; Start new runs the story again.' }
        default: break
      }
    }
  }
  const facts = state.facts
  switch (facts.kind) {
    case 'closing-closed': {
      const closed = facts.closed ?? []
      const named = closed.map((c) => `${c.ref.slice(c.ref.lastIndexOf('#'))} closed${c.reason === null ? '' : ` as ${c.reason.toLowerCase().replace('_', ' ')}`}${c.at === null ? '' : ` on ${c.at.slice(0, 10)}`}`).join('; ')
      const stories = closed.length === 1 ? closed[0]!.ref.slice(closed[0]!.ref.lastIndexOf('#')) : 'its stories'
      return {
        question: `Is this PR still needed? ${named === '' ? 'Every story it closes is already closed' : `Story ${named}`}, while the PR stayed open.`,
        why: `If develop already has this change, close the PR. If it does not, reopen ${stories} and rebase the PR so it lands. Open the PR to compare it with develop.`,
        pick: 'thread-on-this',
        reason: `${named === '' ? 'Every story it closes is already closed' : `Story ${named}`}; a thread checks whether develop already has this change, closes the PR if it does, and otherwise rebases it.`,
      }
    }
    case 'red':
      if (state.kind !== 'busy') {
        const red = redDecision(p, fixNote, facts.failing)
        return red.pick === undefined ? red : { ...red, reason: `The PR ${redWords(facts.why, facts.failing)}; a Fix thread reads what blocks the PR and works on it.` }
      }
      break
    case 'needs-review': return heldFrame(facts.holds, pr)
    // docketship#424: a gate reviewer commented after the status marker was written and nobody answered; the hold stays until the owner or the woken thread lifts it.
    case 'held':
      if (facts.why.code !== 'marker' || facts.why.reply === undefined) break
      return { question: `@${facts.why.reply.by} replied on this held story. Read the reply and decide whether it answers what the hold waits on?`, why: 'A gate reviewer commented after the status marker was written, and no later comment answers it. The hub did not lift the hold.' }
    case 'needs-owner':
      switch (facts.need) {
        case 'approve':
          if (facts.inputs !== undefined) {
            const name = title === undefined ? 'This story' : `"${title}"`
            return { question: `${name} needs ${facts.inputs.length === 1 ? 'one input' : `${facts.inputs.length} inputs`} only you can supply. Supply them so automation can build it.`, why: 'The story starts only after each owner input has an answer, so the build never stops to ask for one.', inputs: facts.inputs.map(({ text, command }) => ({ text, ...(command === undefined ? {} : { command }) })) }
          }
          return storyApproveFrame(facts.story, title)
        case 'activate': return { question: 'Activate this proposed epic?', why: 'A thread proposed it; its stories wait until you make it live.' }
        case 'answer': return answerFrame(facts.detail, p, title)
        case 'review': return { question: `Review this story: ${clean(facts.detail)}`, why: 'Its record asks for your review before it moves.' }
        case 'define': return { question: 'Write this story’s Done-when?', why: `It cannot start without one (${facts.detail}).` }
        case 'repro': return { question: 'Post a failing test for this defect?', why: 'A defect starts only once a failing test shows the bug.' }
        case 'verify': return verifyDecision(facts.detail)
        case 'done-claimed': return doneClaimedFrame(doneClaim)
        case 'verify-failed': return verifyFailedFrame(facts, p, pr)
        case 'stopped': return { question: 'This story is marked active, but no thread is working on it. Start one?', why: 'Nothing moves on it until a thread runs.', pick: 'start', reason: 'The story is marked active and no thread is working on it; Start begins one.' }
        default: break
      }
      break
    // docketship#110: a merge-ready PR with no thread ask names the PR and its title; the row label (`Ready to merge`) is a state name, not a question.
    case 'mergeable': {
      const name = pr?.number === undefined ? 'this PR' : `PR #${pr.number}`
      const heading = title === undefined ? '' : title.replace(/[.?!:;,\s]+$/, '').trim()
      return { question: heading === '' ? `Merge ${name} now?` : `Merge ${name}: ${heading}?`, why: 'Its checks have passed and no merge hold stops it, so the merge is the owner\u2019s step.' }
    }
    // docketship#211: a closed story with owner sign-off items still open asks the owner to accept each one.
    case 'closed': {
      if (!('reviewItems' in facts) || facts.reviewItems.length === 0) break
      const items = facts.reviewItems.map((r) => r.text.replace(/\s*\n-\s*$/, '').replace(/\s+/g, ' ').trim())
      return { question: items.length === 1 ? `Accept this remaining owner check on the closed story? "${items[0]}"` : `Accept these ${items.length} remaining owner checks on the closed story?`, why: 'The story closed while owner sign-off items were still open. Accept each item you have verified, or reopen the story.' }
    }
    // docketship#211: a PR the merge lane holds for a post-release verify that never ran; only the owner's Merge releases it.
    case 'auto': {
      if (facts.verifyUnreleased !== true) break
      return {
        question: pr?.number === undefined ? 'Merge this PR before its post-release verification has run?' : `Merge PR #${pr.number} before its post-release verification has run?`,
        why: 'Checks passed, and a hold keeps this PR from auto-merging because an earlier post-release verification has not run yet.',
        pick: 'merge',
        reason: 'Checks passed at the PR head; Merge lands it once you are ready to run verification.',
      }
    }
    // docketship#3657: a red env row (a branch head whose checks fail) asks for a Fix thread; it fell to the generic frame below, which offered no button.
    case 'env-red': {
      const sha = facts.sha.slice(0, 7)
      return {
        question: `${facts.branch} is red at ${sha}. Start a Fix thread?`,
        why: `The newest commit on ${facts.branch} fails its checks. A Fix thread reads the failing checks and works on a fix branch from that commit.`,
        pick: 'fix',
        reason: `${facts.branch} fails its checks at ${sha}; a Fix thread reads the failing checks and the last five merged PRs.`,
      }
    }
    default: break
  }
  // docketship#4317: a thread holding an open question tool call over facts no case above frames (a red PR) asks its own question; the card's buttons are that call's options.
  if (state.kind === 'busy' && state.work.kind === 'asking') {
    const ask = clean(state.work.question)
    return { question: ask, threadAsk: ask, why: 'The thread asked this and waits until you answer it.' }
  }
  const label = clean(p.label)
  return { question: label.endsWith('?') ? label : `Review this item (${label})?`, why: 'Automation paused because this state requires your decision before continuing.' }
}

/** docketship#211: the card of a story or PR whose verify command failed or never ran. The command is named; its raw output tail stays on the row. */
function verifyFailedFrame(facts: Extract<RowState['facts'], { kind: 'needs-owner' }>, p: Presentation, pr: PrDecisionInput | undefined): Frame {
  const onPr = pr !== undefined || p.actions.some((a) => a.op === 'close-pr')
  const detail = oneSentence(clean(facts.detail).split('\n')[0] ?? '')
  const ran = facts.verify === undefined ? null : facts.verify.why === 'failed' ? `The verify command \`${facts.verify.cmd}\` failed` : `The verify command \`${facts.verify.cmd}\` did not run`
  if (onPr) return { question: pr?.number === undefined ? 'This PR failed its verification check. Inspect the failure or close the PR?' : `PR #${pr.number} failed its verification check. Inspect the failure or close the PR?`, why: `Verification failed before merge${ran === null ? `: ${detail}` : `: ${ran.charAt(0).toLowerCase()}${ran.slice(1)}`}.` }
  return { question: 'The story verification check failed. Inspect the failure or close the story?', why: ran === null ? `Verification did not pass: ${detail}.` : `${ran}.` }
}

/**
 * docketship#4841: the card of a failed start whose relaunch a merge hold stops. It names the hold and states no pick: whether to start a Fix on a held PR is the owner's call.
 * A Fix note that names another blocker (the launch cap, the closing story) is quoted, since a lifted hold alone would not start that relaunch.
 */
function heldRelaunchFrame(failure: string, holds: string, fixNote: string | null | undefined): Frame {
  const only = classifyFixNote(fixNote).kind === 'merge-held'
  const waits = only || fixNote === null || fixNote === undefined
    ? ', so the escalated Fix relaunches only once the hold lifts.'
    : `. The Fix note also reads "${fixNote}", so lifting the hold alone does not start the relaunch.`
  return {
    question: `A merge hold stops the relaunch of the escalated Fix, whose start failed (${failure}). Retry it by hand, or dismiss the failure?`,
    why: `The merge hold (${holds}) keeps this PR for ${ownerName()}${waits}`,
  }
}

/** The approve card of a story with no unanswered owner input. With the story's Done-when read, Claude picks Approve when automation has checks to run, and recommends recording the lines on the issue when every line is the owner's. */
function storyApproveFrame(story: StoryAsk | undefined, title: string | undefined): Frame {
  const base: Frame = title === undefined
    ? { question: 'Approve this story so automation can build it?', why: 'Its repo starts only approved stories.' }
    : { question: `Approve "${title}" so automation can build it?`, why: 'Approving starts it: automation builds it, because its repo starts only approved stories. Nothing runs until you approve.' }
  if (story === undefined) return base
  const build = story.doneWhen.filter((i) => i.kind === 'build')
  const owner = story.doneWhen.filter((i) => i.kind === 'owner')
  const tags = (items: StoryAsk['doneWhen']): string => [...new Set(items.map((i) => i.tag))].join(', ')
  const lines = (n: number): string => `${n} Done-when line${n === 1 ? '' : 's'}`
  if (build.length === 0 && owner.length > 0) {
    return {
      question: 'Approve a story with no build work?',
      why: 'Every Done-when line is one only you can close, so approving starts a thread with nothing to build.',
      story,
      recommendation: `Open issue and record the ${lines(owner.length)} (${tags(owner)}) there, because approving would start a thread with nothing to build`,
    }
  }
  if (build.length === 0) return { ...base, story }
  const checks = `${build.length} check${build.length === 1 ? '' : 's'} automation can run (${tags(build)})`
  if (owner.length === 0) return { ...base, story, pick: 'approve', reason: `Its Done-when has ${checks} and no step reserved for you.` }
  return {
    ...base,
    story,
    why: `${base.why} ${lines(owner.length)} (${tags(owner)}) ${owner.length === 1 ? 'stays' : 'stay'} yours to record on the issue; automation builds the rest.`,
    pick: 'approve',
    reason: `Its Done-when has ${checks}; the other ${owner.length} ${owner.length === 1 ? 'line stays' : 'lines stay'} yours.`,
  }
}

/** An epic whose stories are all closed. `detail` is `3 stories closed: #2849, #2850, #2851` (`closedStoriesDetail`), or the older `all stories closed`. */
function verifyDecision(detail: string): { question: string; why: string; pick: 'verify'; reason: string } {
  const m = /^(\d+) stor(?:y|ies) closed(?:: (.+))?$/.exec(detail)
  const reason = 'Every story of the epic is closed; Verify checks that the epic delivered its outcome.'
  const why = 'You own epic closure; Verify starts a thread that checks the epic delivered its outcome before closing it.'
  if (m === null) return { question: 'Close this epic? All of its stories are closed.', why, pick: 'verify', reason }
  const n = Number(m[1])
  return { question: n === 1 ? 'Close this epic? Its one story is closed.' : `Close this epic? All ${n} of its stories are closed.`, why: m[2] === undefined ? why : `Closed: ${m[2]}. ${why}`, pick: 'verify', reason }
}

/** docketship#3189: what `decisionFor` reads about a held PR beyond its row state. */
export interface PrDecisionInput {
  /** The PR's number, so a held-PR card asks `Merge #N?`; absent on an input built without a snapshot. */
  number?: number
  /** The branch the PR merges into. */
  base?: string
  headSha: string | null
  checks: Checks
  files: string[]
  filesTruncated: boolean
  /** The repo's `merge_hold.hold_paths` globs. */
  holdPaths: string[]
  createdAt: string
  closes: string[]
  fileStats?: Array<{ path: string; additions: number; deletions: number }>
  /** docketship#54: the first paragraph of the PR body. */
  summary?: string
  /** docketship#54: the head's required checks, counted. */
  checkCounts?: NonNullable<DecisionFacts['checks']>
  /** docketship#54: a promotion PR's commit headlines. */
  releasePrs?: string[]
}

/** docketship#3189: the brief and the PR facts a card carries. `brief` null or absent: the thread wrote none. */
export interface DecisionContext {
  brief?: Brief | null
  /** Start of the newest run of the thread that ended; a brief written before it is from an earlier ending and expires. */
  endingRunAt?: string | null
  /** docketship#5555: newest launch autostart pressed on the row; like `endingRunAt`, it expires a brief only when the row now asks for something else. */
  hubLaunchedAt?: string | null
  /** Newest accepted owner answer on the row (a launch or a Reply message after the brief); a brief written before it was answered and expires. */
  ownerAnsweredAt?: string | null
  /** docketship#2744: the story body's `## Answered` entries; a brief whose questions all sit there is answered and expires. */
  answeredEntries?: readonly string[]
  /** docketship#3257: the thread's Run step and the state of the PR it waits on. */
  run?: RunRead | null
  /** The numbers of the story's closing-list PRs by state; a brief Run step that waits on one of them is held, opened or closed by it (`run-wait.ts`). */
  afterMerge?: PrNumbers
  pr?: PrDecisionInput
  /** docketship#3214: a red PR row's Fix note, which says why its Fix is not running. */
  fixNote?: string | null
  /** docketship#4841: the merge holds that stop a red PR row's escalated Fix relaunch (`touches db/**`); set whatever blocker the Fix note names. */
  heldRelaunch?: string
  /** docketship#3466: the nudge cap the PR row's thread spent; set only on a row the hub can no longer send back to rebase. */
  nudgeCapSpent?: number
  /** The row's own title (an issue's or a PR's), so a thin card can say what it is about. */
  title?: string
  /** docketship#4067: the failing check's workflow changed on the base branch after the check ran (`changedAt`, ISO), so a re-run reads the new checker. */
  staleChecker?: { check: string; changedAt: string }
  /** docketship#4067: lines the card's History section shows, newest first: a merge refusal whose cause cleared, a retry the hub made on its own. */
  history?: readonly string[]
  /** reqts/parked-answer-pass.md: the story got the `parked-answer` Answer launch and its question is parked again, so the card says the thread parked it twice. */
  parkedAnswered?: boolean
  /** docketship#4616: set on a story row that reads `done-claimed`. */
  doneClaim?: DoneClaimInput
  /** The texts of the issue's unaccepted `owner:` Done-when items; an epic whose verify thread passed offers to accept each. */
  ownerItems?: readonly string[]
  /** docketship#26: the story's Done-when progress and linked PR state; set on a story row that has either. */
  progress?: StoryProgress
  /** True when the row represents an epic issue (epics carry no PR of their own, so Risk suppresses "No PR yet"). */
  epic?: boolean
  /** docketship#55 / #182: what the model read takes in when the thread and its brief wrote no recommendation: the story, its epic and the PR. */
  draft?: DraftSources
}

/** docketship#55 / #182: the facts the model read takes in beside the thread's last message. Every field is optional. */
interface DraftSources {
  storyTitle?: string
  storyOutcome?: string
  epicTitle?: string
  prTitle?: string
  prBody?: string
}

/** The `PrDecisionInput` of a PR snapshot under a repo's hold paths. */
export function prDecisionInput(pr: Pick<PrSnapshot, 'number' | 'headSha' | 'checks' | 'checkContexts' | 'files' | 'filesTruncated' | 'createdAt' | 'closes' | 'fileStats'> & Partial<Pick<PrSnapshot, 'baseRef' | 'body' | 'releasePrs'>>, holdPaths: readonly string[], tiers?: CheckTiers): PrDecisionInput {
  const counts = checkCounts(pr, tiers)
  const summary = summaryOf(pr.body)
  return {
    number: pr.number, headSha: pr.headSha, checks: readyChecks(pr, tiers), files: pr.files, filesTruncated: pr.filesTruncated, holdPaths: [...holdPaths], createdAt: pr.createdAt, closes: pr.closes,
    ...(pr.fileStats === undefined ? {} : { fileStats: pr.fileStats }),
    ...(pr.baseRef === undefined || pr.baseRef === '' ? {} : { base: pr.baseRef }),
    ...(summary === null ? {} : { summary }),
    ...(counts === null ? {} : { checkCounts: counts }),
    ...(pr.releasePrs === undefined || pr.releasePrs.length === 0 ? {} : { releasePrs: pr.releasePrs }),
  }
}

const SUMMARY_MAX = 280

/** docketship#54: the first paragraph of a PR body, with HTML comments (docketship markers) removed and long text cut at a word. Null when the body has no paragraph. */
function summaryOf(body: string | undefined): string | null {
  const paragraph = (body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\n\s*\n/).map((p) => p.trim()).find((p) => p !== '' && !/^#{1,6}\s/.test(p))
  if (paragraph === undefined) return null
  const flat = paragraph.replace(/\s*\n\s*/g, ' ')
  return flat.length <= SUMMARY_MAX ? flat : `${flat.slice(0, SUMMARY_MAX).replace(/\s+\S*$/, '')}\u2026`
}

/** docketship#220: a glob as prose: a negated bracket (`[!t]*`) stands for any name, so the card shows `*`. */
const plainGlob = (g: string): string => g.replace(/\[![^\]]+\]\*?/g, '*')

/** docketship#220: a quoted ending closed with its own `.`, `?` or `!`; a bare one gets a full stop, so `Merge this PR?` never reads `Merge this PR?.`. */
const endedWith = (text: string): string => (/[.?!]$/.test(text) ? text : `${text}.`)

/** docketship#54: why a merge hold is a hold, from the repo policy key behind it, in words a reader knows (no config key, no glob bracket). A rule the hub has no words for reads as the rule itself. */
function holdReason(rule: string): string {
  if (rule === 'needs-review label') return 'The PR carries the needs-review label, which asks for a human look before it merges.'
  const path = /^touches (.+)$/.exec(rule)
  if (path !== null) return `The repo policy holds pull requests that change files matching ${plainGlob(path[1]!)}, and this PR changes one.`
  const pattern = /^hold: (.+)$/.exec(rule)
  if (pattern !== null) return `The repo policy's merge-hold pattern ${plainGlob(pattern[1]!)} matches the PR's title, body or branch.`
  const label = /^story label (.+)$/.exec(rule)
  if (label !== null) return `The PR closes a story labelled ${label[1]}, which is on the repo policy's merge-hold list.`
  const gate = /^awaiting (.+) approval$/.exec(rule)
  if (gate !== null) return `An approvals gate in the repo policy waits for ${gate[1]} to approve.`
  const risk = /^risk (some|high)$/.exec(rule)
  if (risk !== null) return `The repo policy sets risk to ${risk[1]}, so no PR in it merges without you.`
  const promotion = /^develop -> (.+)$/.exec(rule)
  if (promotion !== null) return `The repo policy names ${promotion[1]} as its promotion branch, and a release to it always waits for you.`
  if (rule === 'no CI') return 'The repo policy expects checks after a PR opens, and this PR has none.'
  if (rule === 'file list truncated') return 'GitHub listed only part of the changed files, so the hub cannot show that no held path is touched.'
  return rule
}

const short = (sha: string | null): string => (sha === null ? 'the head' : sha.slice(0, 7))

function factsOf(pr: PrDecisionInput, holds: readonly string[] = []): DecisionFacts {
  const rules = pathHolds(holds).filter((h) => blockerOfHold(h) === null)
  const stats = new Map((pr.fileStats ?? []).map((s) => [s.path, s]))
  const counted = pr.fileStats !== undefined
  const heldFiles = pr.files.filter((file) => pr.holdPaths.some((glob) => matchesHoldGlob(file, glob))).map((path) => ({ path, added: stats.get(path)?.additions ?? null, removed: stats.get(path)?.deletions ?? null }))
  const sum = (pick: (s: { additions: number; deletions: number }) => number): number | null => (counted ? (pr.fileStats ?? []).reduce((n, s) => n + pick(s), 0) : null)
  return {
    ci: { state: pr.checks, sha: pr.headSha },
    heldFiles,
    size: { files: pr.files.length, added: sum((s) => s.additions), removed: sum((s) => s.deletions), truncated: pr.filesTruncated },
    createdAt: pr.createdAt,
    closes: pr.closes,
    ...(pr.summary === undefined ? {} : { summary: pr.summary }),
    ...(pr.checkCounts === undefined ? {} : { checks: pr.checkCounts }),
    ...(rules.length === 0 ? {} : { holds: rules.map((rule) => ({ rule, reason: holdReason(rule) })) }),
    ...(pr.releasePrs === undefined ? {} : { releases: pr.releasePrs }),
  }
}

const ciWords: Record<Checks, string> = { success: 'green', failure: 'red', pending: 'pending', none: 'not reported' }

/** The merge hold's three buttons (docketship#3189): Merge enabled only while CI is green at the head, Start review, Close PR. Settle is not one of them. */
function mergeHoldOptions(pr: PrDecisionInput | undefined): Decision['options'] {
  const disabled = pr !== undefined && pr.checks !== 'success' ? `CI is ${ciWords[pr.checks]} at ${short(pr.headSha)}` : undefined // tiered: prDecisionInput reads the checks through readyChecks
  return (['merge', 'review', 'close-pr'] as const).flatMap((op) => {
    const o = OUTCOME[op]
    return o === undefined ? [] : [{ op, ...o, ...(op === 'merge' && disabled !== undefined ? { disabled } : {}) }]
  })
}

/** The owner, 2026-11-12: a PR whose stories closed while it stayed open can still land: a thread reopens the stories, rebases, fixes the checks and takes it to merge. */
function rebaseOption(closed: ReadonlyArray<{ ref: string }>): Decision['options'][number] {
  const refs = closed.map((c) => c.ref.slice(c.ref.lastIndexOf('#')))
  const reopen = refs.length === 0 ? '' : `Reopen ${refs.join(', ')}. `
  return {
    op: 'thread-on-this',
    label: 'Rebase, fix and merge',
    outcome: 'a thread reopens the story, rebases the PR on develop, fixes failing checks and takes it to merge',
    text: `${reopen}Check whether develop already has this change; if it does, close the PR and say so. Otherwise rebase this PR on develop, fix any failing checks, and take it to merge (a merge hold still asks ${ownerName()}).`,
  }
}

/** docketship#3574: Claude's recommendation on a held PR no thread has briefed: its lead clause names the option, the rest gives the hub's facts. */
function noBriefRecommendation(pr: PrDecisionInput): string {
  const f = factsOf(pr)
  const lines = f.size.added === null || f.size.removed === null ? '' : ` +${f.size.added} \u2212${f.size.removed}`
  return `Start review. CI is ${ciWords[pr.checks]} at ${short(pr.headSha)} and the diff is ${f.size.files} file${f.size.files === 1 ? '' : 's'}${lines}; a thread reads the held files and writes the brief.`
}

/** docketship#54: the hold rules the hub reads as plain holds: a path, label, pattern, approval or risk rule, none of which a merge refusal, an open blocker, a missing CI or a truncated file list adds to. */
const isPlainHold = (hold: string): boolean => refusalOfHold(hold) === null && blockerOfHold(hold) === null && hold !== 'no CI' && hold !== 'file list truncated'

/**
 * docketship#54: the recommendation on a held PR no thread has briefed, when its check counts are known and every hold is a plain one. Merge when every counted check passes (the hold is the only
 * blocker); Fix the checks, naming the failing ones, when any fails. Null otherwise, and the card keeps the Start review recommendation.
 */
function heldRecommendation(pr: PrDecisionInput, holds: readonly string[]): { pick?: 'merge'; text: string } | null {
  const counts = pr.checkCounts
  if (counts === undefined || holds.length === 0 || !holds.every(isPlainHold)) return null
  const sha = short(pr.headSha)
  if (counts.failing > 0) {
    const names = counts.failingNames
    return { text: `Fix the checks. ${names.join(', ')} ${names.length === 1 ? 'fails' : 'fail'} at ${sha}; Merge stays off until ${names.length === 1 ? 'it passes' : 'they pass'}.` }
  }
  if (counts.pending > 0 || counts.passing === 0 || pr.checks !== 'success') return null
  const plural = holds.length > 1
  return { pick: 'merge', text: `Merge. ${counts.passing} of ${counts.passing} checks pass at ${sha} and the merge hold${plural ? 's' : ''} on ${heldList(holds)} ${plural ? 'are the only things' : 'is the only thing'} holding it.` }
}

/** docketship#3657: a red env row's one button, the Fix action, unless the hub disabled it. */
function envRedOptions(p: Presentation): Decision['options'] {
  return p.actions.some((a) => a.op === 'fix' && a.disabled === undefined)
    ? [{ op: 'fix', label: 'Fix', outcome: 'a thread reads the failing checks and fixes them on a branch from that commit' }]
    : []
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** docketship#4067: the frame of a red PR whose failing check ran before its workflow changed on the base branch. */
function staleCheckerFrame(stale: { check: string; changedAt: string }, number: number | undefined): Pick<Frame, 'question' | 'why' | 'pick' | 'reason'> {
  return {
    question: `${number === undefined ? 'This PR' : `#${number}`} fails \`${stale.check}\`. Re-run it on the new checker?`,
    why: `The ${stale.check} result predates a change to the checker on the base branch (${stale.changedAt.slice(5, 10)}), so the failure may not hold now.`,
    pick: 'rerun-checks',
    reason: `The ${stale.check} result predates a change to its workflow on the base branch; Re-run checks reads the new checker.`,
  }
}

/**
 * docketship#4067: a finished red-PR decision with the stale-checker frame laid over it: Re-run checks first and picked, the question and why naming the check. The hub applies it to a card after the
 * derive, since the base branch's workflow history is read live. A decision that already offers Re-run checks, or whose row has no such action, comes back as it was.
 */
export function withStaleChecker(d: Decision, stale: { check: string; changedAt: string }, number: number | undefined, offered: boolean): Decision {
  if (!offered || d.options.some((o) => o.op === 'rerun-checks')) return d
  const frame = staleCheckerFrame(stale, number)
  return finishDecision({ ...d, question: frame.question, why: frame.why, options: [{ op: 'rerun-checks', ...OUTCOME['rerun-checks']! }, ...d.options], pick: 'rerun-checks', recommendation: `Re-run checks. ${frame.reason}` }, 'fix')
}

/** The owner, 2026-11-18: a question that opens `HIGH: ` and/or `<class>.` carries the class as a tag; the headline starts at the ask. */
const TAGGED = new RegExp(`^(?:HIGH:\\s*)?(?:(${[...Object.keys(CLASS_WORDS), 'physics', 'spec-approval', 'customer-visible numbers'].map(escapeRe).join('|')})(?:\\.\\s+|\\s*\\n\\s*))?`, 'i')
/** docketship#3792: an ISO date and colon (`2026-11-14: `) that a thread put in front of its ask. */
const DATE_LEAD = /^\d{4}-\d{2}-\d{2}\s*:\s*/
function splitTag(question: string): { question: string; tag?: string } {
  // docketship#224: a thread stacks class tags (`spend. architecture. Which database ...`); every leading tag comes off and the first one names the card's class.
  let rest = question
  let tag: string | undefined
  let tagged = false
  for (let m = TAGGED.exec(rest); m !== null && m[0] !== '' && rest.length > m[0].length; m = TAGGED.exec(rest)) {
    tagged = true
    tag ??= m[1]?.toLowerCase()
    // The owner's name after a class tag (`Owner-only: irreversible. James: copy ...`) reaches here because `clean` ran before the tag was split off.
    rest = clean(rest.slice(m[0].length))
  }
  rest = rest.replace(DATE_LEAD, '')
  if (rest === question) return { question }
  return { question: capital(rest), ...(tagged && tag !== undefined ? { tag } : {}) }
}

/** Steps that start with an imperative addressed to the owner. */
const IMPERATIVE = /^(?:run|press|click|create|record|sign in|log in|finish)\b/i
/** docketship#3792: verbs that also open a question (`Merge the PR now, or wait?`), so they mark a step only when the text is not a question. */
const IMPERATIVE_STATEMENT = /^(?:apply|copy|merge|add)\b/i
/** docketship#211: more steps a thread waits on (`Restart the hub`, `Grant a launch window`, `Answer the question in #3428`). A step that names a secret keeps its Send-through-T3 card (`withDoneOption`), so it is no task. */
const WAITING_STEP = /^(?:restart|issue|grant|send|ask|open|check|confirm|post|publish|upload|delete|remove|update|set|enable|disable|rotate|revoke|answer(?!\s+needed\s+on\b))\b/i

/** The owner, 2026-11-18: a step only the owner can do is a task (a card with its own run, owner run or structured questions keeps that view). */
// A `Answer needed on "<story>"` frame wraps a story title, which may say "token" without asking the owner to do anything.
// A question that only mentions a token or a secret is not a step: the `secret` class matches design questions too (a fixture card about key formats did).
// `tagged` is the question before `splitTag` took its class tag off (reqts/answer-pass-reads-tag.md): a `physical-action.` tag makes the question a step though the text names none.
const isOwnerStep = (question: string, tagged: string): boolean => IMPERATIVE.test(question) || ((IMPERATIVE_STATEMENT.test(question) || ((WAITING_STEP.test(question) || isImperativeClause(question)) && !SECRET_STEP.test(question))) && !question.includes('?')) || ownerOnlyMatch(tagged, ['physical-action']) !== null

/** The question the row's thread or issue puts to the owner, without the machine comment after it; null when it asks none. */
function askedText(state: RowState): string | null {
  const work = state.kind === 'busy' ? state.work : null
  const text = work?.kind === 'asking' ? work.question
    : work?.kind === 'ended' && work.ending.kind === 'question' ? work.ending.text
      : state.facts.kind === 'needs-owner' && state.facts.need === 'answer' ? state.facts.detail : null
  return text === null ? null : (text.split('<!--')[0] ?? '').trim()
}

/** True when the row asks the owner to decide something, and not only to run a step (`Run this after the merge, or drop it?`). Such a question can be answered while the card's Run step still waits on a PR. */
export function asksChoice(state: RowState): boolean {
  const text = askedText(state)
  if (text === null) return false
  const { question } = splitTag(breaksOf(text))
  return question.includes('?') && !isOwnerStep(plainQuestion(question), text)
}

/** docketship#57: a thread's own question that fails the question lint (no verb, or three words or fewer) gets a question the hub drafts from the ending; the thread's words ride along for the Story fold. docketship#110: an owner step (`Press "Mark reviewed"`) is linted too, so a step of three words or fewer gets the step and the PR or story. */
function draftedAsk(frame: Frame, subject: string): { question: string; words: string; tag?: string } | null {
  if (frame.threadAsk === undefined) return null
  const split = splitTag(breaksOf(frame.threadAsk))
  const words = split.question.trim()
  const plain = plainQuestion(words)
  if (plain === '' || questionProblems(plain).length === 0) return null
  return { question: draftQuestion(plain, subject, CLASS_WORDS), words: capital(words), ...(split.tag === undefined ? {} : { tag: split.tag }) }
}

/** docketship#211: trims raw 40-char commit SHAs, doubled periods, and tracker markdown headings (`## Won't`, `## Parked`, `## For the owner`, `owner:` tags, `[!t]*`) from reader-facing prose. */
function readerProse(text: string, cleanFlags = true): string {
  const base = text
    .replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1')
    .replace(/`?##\s+Won['’]t`?\s+reserves\b/gi, 'scope rules reserve')
    .replace(/`?##\s+Won['’]t`?/gi, 'scope rules')
    .replace(/\bscope rules (reserves|bars|forbids|keeps|requires)\b/gi, (_m, verb: string) => `scope rules ${verb.slice(0, -1)}`)
    .replace(/`?##\s+Parked`?/gi, 'open questions')
    .replace(/`?##\s+For (?:the owner|you)`?/gi, 'owner brief')
    .replace(/`owner:`\s*items\b/gi, 'owner sign-off items')
    .replace(/`owner:`\s*item\b/gi, 'owner sign-off item')
    .replace(/`owner:`/gi, 'owner-only')
    .replace(/`(?:cmd|test|journey):`\s*items\b/gi, 'automated check items')
    .replace(/`(?:cmd|test|journey):`\s*item\b/gi, 'automated check item')
    .replace(/`(?:cmd|test|journey):`/gi, 'automated check')
    .replace(/\bowner:\s+Done-when\b/gi, 'owner sign-off Done-when')
    .replace(/\/\[!([^\]]+)\]\*/g, '/* (except $1*)')
    .replace(/\.{2}(?!\.)/g, '.')
  return cleanFlags ? base.replace(/`?needs-decision`?/gi, 'decision-needed') : base
}

/** Splits the leading class tag off the question and marks an owner-only step as a task. Pure; `decisionFor` ends with it. */
export function finishDecision(d: Decision, need: string): Decision {
  // docketship#4067: a thread's later paragraphs (`\n\nWhy: ...`) are context, so they join the why; the question is the first paragraph, free of raw error text.
  const tagged = splitTag(breaksOf(d.question))
  const { rest } = splitParagraphs(tagged.question)
  const rawQuestion = plainQuestion(tagged.question).replace(/^\*{1,2}(?=\S)/, '')
  const question = secondPersonText(readerProse(rawQuestion, false))
  const tag = tagged.tag
  const task = need === 'answer' && d.run === undefined && d.ownerRun === undefined && (d.questions?.length ?? 0) === 0 && isOwnerStep(question, d.question)
  const context = whyFromRest(rest)
  // docketship#272: a `Claude recommends:` paragraph the thread wrote after its question is the card's recommendation when the decision has none.
  const written = d.recommendation ?? recommendationFromRest(rest) ?? undefined
  const why =secondPersonText(readerProse(context === '' ? d.why : `${context} ${d.why}`.trim()))
  const questions = d.questions?.map((q) => ({ ...q, question: secondPersonText(readerProse(q.question, false)), options: q.options.map((o) => ({ ...o, label: secondPersonText(readerProse(o.label, false)), description: secondPersonText(readerProse(o.description, false)) })) }))
  return {
    ...d,
    question,
    why,
    ...(questions === undefined ? {} : { questions }),
    ...(written === undefined ? {} : { recommendation: secondPersonText(readerProse(written)) }),
    ...(tag === undefined ? {} : { tag }),
    ...(task ? { task: { step: capital(question) } } : {}),
  }
}

/** docketship#186: a step that mints, issues or sends a secret or key (`Issue the dev probe invite and send its token`). A question that mentions a key without asking for one does not match. */
const SECRET_STEP = /\b(?:mint|issue|send|paste|generate|create|rotate|provide|supply)\b[^.?]*\b(?:secrets?|tokens?|keys?|credentials?|passwords?)\b/i

/** docketship#208, #211: a question that asks the owner to supply the secret itself (`Can you paste a Fly access token into this thread?`). A design question that only names a key (`Should we rotate the API key or leave it?`) does not match. */
const ASKS_OWNER_FOR_SECRET = /^(?:can|could|would|will)\s+(?:you|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b[^.?]*\b(?:paste|send|provide|supply|share|give|mint|issue|generate|create|rotate)\b[^.?]*\b(?:secrets?|tokens?|keys?|credentials?|passwords?)\b/i

/**
 * docketship#186: a card that asks the owner for a step outside docketship (a `task`, or a step that names a secret or key) offers "Done, continue the thread" before Settle.
 * Settle closes the ask without the step. Done sends the thread a reply that names the step and carries no value. A row that takes no reply text gets no Done option.
 */
function withDoneOption(d: Decision, p: Presentation): Decision {
  const open = p.need === 'answer' && d.run === undefined && d.ownerRun === undefined && (d.questions?.length ?? 0) === 0
  // docketship#208: a question mark alone does not rule a card out ("Can you paste a Fly access token into this thread?" asks the owner for a secret); a question that asks the owner to do the step does not either.
  const secretStep = open && (d.question.includes('?') ? ASKS_OWNER_FOR_SECRET.test(d.question) : SECRET_STEP.test(d.question) || SECRET_STEP.test(d.why))
  if (d.task === undefined && !secretStep) {
    if (open && d.pick === undefined && d.recommendation !== undefined && d.recommendationDrafted === undefined && p.actions.some((a) => a.op === 'reply' && a.disabled === undefined)) {
      const lead = (d.recommendation.split(/\.\s+|,\s+because\b/i)[0] ?? '').trim()
      if (lead.length >= 4 && lead.length <= 80 && !d.options.some((o) => isPick(o.label, lead))) {
        const action = capital(lead)
        return { ...d, pick: 'reply', options: [{ op: 'reply', label: action, outcome: 'send this decision to the thread so it carries on', text: action }, ...d.options] }
      }
    }
    return d
  }
  const op = (['reply', 'answer-with-text'] as const).find((o) => p.actions.some((a) => a.op === o && a.disabled === undefined))
  if (op === undefined || d.options.some((o) => o.label === DONE_LABEL)) return d
  const step = d.task?.step ?? capital(d.question)
  const done = { op, label: DONE_LABEL, outcome: 'tell the thread you did the step; it carries on', text: `Done: ${step}` }
  // docketship#186: the owner sends a secret from T3's private card, never through the thread transcript or the hub. The reply names the value and carries none.
  const send = secretStep || (d.task !== undefined && SECRET_STEP.test(d.task.step))
    ? [{ op, label: SEND_VIA_T3_LABEL, outcome: 'tell the thread which value you will send; it asks for it in T3\'s private card', text: `I will send this value through T3. Value: ${step}. Ask me for it with request_secret (delivery: "file" when a command reads it); do not wait for it in this thread.` }]
    : []
  return { ...d, ...(send.length > 0 && d.pick === undefined && d.recommendation !== undefined ? { pick: op } : {}), options: [...send, done, ...d.options] }
}
export const DONE_LABEL = 'Done, continue the thread'
export const SEND_VIA_T3_LABEL = 'Send it through T3'

/** docketship#5555: what the row asks the owner now, without its owner-only tag: the ended thread's question or wait, else an idle story's parked question. Null when it asks nothing in words. */
function askOf(state: RowState): string | null {
  const ending = state.kind === 'busy' && state.work.kind === 'ended' ? state.work.ending : null
  const text = ending !== null ? (ending.kind === 'waiting-on' || ending.kind === 'question' ? ending.text : null) : state.kind === 'idle' && state.facts.kind === 'needs-owner' && state.facts.need === 'answer' ? state.facts.detail : null
  return text === null || text === undefined ? null : splitTag(clean(text)).question
}

/**
 * docketship#55 (the owner, 2026-12-13, replacing the 2026-11-18 "the hub never invents a pick" rule), then docketship#182: when the thread and its brief wrote no recommendation, the hub writes no text of its own.
 * The card carries what a model reads (its question, why, options, the thread's last message and the PR body) and the hub lays the model's pick over it (`withRecommendationPick`); with no pick the card shows no recommendation line.
 * Null when the card has no option to name or no question to read.
 */
function recommendationReadOf(options: Decision['options'], question: string, why: string, threadContext: string | undefined, sources: DraftSources | undefined): RecommendationRead | null {
  const thread = threadContext?.trim() ?? ''
  const prBody = sources?.prBody?.trim() ?? ''
  if (options.length === 0 || question.trim() === '') return null
  const story = [sources?.storyTitle === undefined || sources.storyTitle === '' ? '' : `Story: ${sources.storyTitle}`, sources?.epicTitle === undefined || sources.epicTitle === '' ? '' : `Epic: ${sources.epicTitle}`, sources?.storyOutcome === undefined || sources.storyOutcome === '' ? '' : `Done when: ${sources.storyOutcome}`].filter((l) => l !== '').join('\n')
  return { question, why, options: options.map((o) => ({ op: o.op, label: o.label, outcome: o.outcome })), ...(thread === '' ? {} : { thread }), ...(prBody === '' ? {} : { prBody }), ...(story === '' ? {} : { story }) }
}

/** docketship#184: the diff size of a PR snapshot, or undefined when GitHub reported no per-file counts or listed only part of the files (a partial count would print a wrong size). */
function diffOf(pr: PrDecisionInput): { files: number; added: number; removed: number } | undefined {
  if (pr.fileStats === undefined || pr.fileStats.length === 0 || pr.filesTruncated) return undefined
  return { files: (pr.files ?? []).length, added: pr.fileStats.reduce((n, s) => n + s.additions, 0), removed: pr.fileStats.reduce((n, s) => n + s.deletions, 0) }
}

/** docketship#208: ops that require typed parameters (`bind`: threadId; `file-follow-up`: itemText + text; `accept-item`: expanded per item below) or drive the card's free-text box (`thread-on-this`, except where a card adds a prompted option such as `rebaseOption`). */
const PARAMETERIZED_OPTIONS: ReadonlySet<ActionOp> = new Set<ActionOp>(['bind', 'accept-item', 'file-follow-up', 'thread-on-this'])

/** docketship#233: the steps of two messages as one, each command, path and link once, the first message's first. Undefined when both hold none. */
function mergedSteps(first: MessageSteps | undefined, second: MessageSteps | null): MessageSteps | undefined {
  if (second === null) return first
  if (first === undefined) return second
  const once = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])]
  return { commands: once(first.commands, second.commands), paths: once(first.paths, second.paths), links: once(first.links, second.links) }
}

export function decisionFor(state: RowState, p: Presentation, context: DecisionContext = {}): Decision {
  const red = state.facts.kind === 'red' && state.kind !== 'busy'
  const raw = context.heldRelaunch !== undefined && state.kind === 'busy' && state.work.kind === 'failed'
    ? heldRelaunchFrame(failureOf(p), context.heldRelaunch, context.fixNote)
    : framing(state, p, context.fixNote, context.nudgeCapSpent, context.title, context.pr, context.doneClaim, context.ownerItems)
  // docketship#211: the card speaks to its owner as "you", so the frame is written that way before anything reads it.
  const frame: Frame = { ...raw, question: secondPersonText(raw.question), why: secondPersonText(raw.why), ...(raw.reason === undefined ? {} : { reason: secondPersonText(raw.reason) }), ...(raw.recommendation === undefined ? {} : { recommendation: secondPersonText(raw.recommendation) }) }
  const pr = context.pr
  const mergeHold = state.facts.kind === 'needs-review' && p.actions.some((a) => a.op === 'merge')
  const options: Decision['options'] = red && state.facts.kind === 'red' ? redDecision(p, context.fixNote, state.facts.failing).options : mergeHold ? mergeHoldOptions(pr) : state.facts.kind === 'env-red' ? envRedOptions(p) : p.actions.flatMap((a) => { const o = OUTCOME[a.op]; return o === undefined || a.disabled !== undefined || PARAMETERIZED_OPTIONS.has(a.op) ? [] : [{ op: a.op, ...o }] })
  // An epic card that asks to accept its owner items puts one Accept per item before the other options, when the row offers accept-item.
  if (frame.acceptItems !== undefined && p.actions.some((a) => a.op === 'accept-item' && a.disabled === undefined)) {
    const items = frame.acceptItems
    options.unshift(...items.map((text, i) => ({ op: 'accept-item' as const, label: items.length === 1 ? 'Accept' : `Accept item ${i + 1}`, outcome: 'post your acceptance on the epic; docketship closes it on its next pass', text })))
  }
  // A closed story with items still to accept: one Accept per item, each sending that item's text.
  if (state.facts.kind === 'closed' && 'reviewItems' in state.facts && p.actions.some((a) => a.op === 'accept-item' && a.disabled === undefined)) {
    const items = state.facts.reviewItems
    options.unshift(...items.map((item, i) => ({ op: 'accept-item' as const, ...OUTCOME['accept-item']!, label: items.length === 1 ? 'Accept' : `Accept item ${i + 1}`, text: item.text })))
  }
  // A merge ask's Settle ends the thread only; say so, so the owner does not read it as accepting or merging the PR.
  if (pr !== undefined) for (const o of options) if (o.op === 'settle') o.outcome = 'mark the thread settled; the PR stays open and is not merged'
  if (frame.budget === true) for (const o of options) if (o.op === 'answer') { o.label = 'Grant a new budget and start a thread'; o.outcome = 'the story gets a new budget window and a thread starts on it' }
  if (state.facts.kind === 'closing-closed' && p.actions.some((a) => a.op === 'thread-on-this' && a.disabled === undefined)) {
    // The rebase option is this card's Open thread: it carries its own label and text, so the generic one goes.
    const generic = options.findIndex((o) => o.op === 'thread-on-this')
    if (generic >= 0) options.splice(generic, 1)
    options.push(rebaseOption(state.facts.closed ?? []))
  }
  if (state.facts.kind === 'red' && state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' && p.actions.some((a) => a.op === 'reply')) {
    // docketship#3456: a conflicting PR whose thread asked the owner is sent back to rebase by the hub (`rebaseText`), so no card and no `Rebase and rerun CI` option reaches the owner.
    if (context.nudgeCapSpent !== undefined && state.facts.why.includes('conflict')) options.unshift({ op: 'reply', label: 'Rebase, then ask again', outcome: 'the thread rebases the PR on its base, resolves the conflicts, pushes and asks for the merge again', text: 'The PR conflicts with its base. Rebase it on the base branch, resolve the conflicts so both sides keep their behavior, push with --force-with-lease, then ask ' + ownerName() + ' to merge again.' })
    else options.unshift(heldRedReply(state.facts.why))
  }
  // docketship#4067: a red PR whose failing check ran before its workflow changed on the base branch asks for a re-run first.
  const stale = context.staleChecker !== undefined && state.facts.kind === 'red' && p.actions.some((a) => a.op === 'rerun-checks' && a.disabled === undefined) ? context.staleChecker : undefined
  if (stale !== undefined) {
    options.unshift({ op: 'rerun-checks', ...OUTCOME['rerun-checks']! })
    Object.assign(frame, staleCheckerFrame(stale, pr?.number))
  }
  // A PR card shows its brief only while the brief was written at the PR's current head; an issue card's brief names no head.
  // Either card also drops its brief once the owner answered it, or the thread ran again and now asks for something else (docketship#5555).
  // acme/widgets#1577: a PR brief that asks for Mark reviewed is answered once the PR no longer needs review (the owner's mark at this head cleared the hold).
  // Kept, its pick no longer binds a row verb, so each press sent the label to the thread, which ended "done" again, and the card came back.
  const reviewAnswered = pr !== undefined && state.facts.kind !== 'needs-review' && (context.brief?.questions ?? []).some((q) => q.options.some((o) => o.op === 'mark-reviewed'))
  const current = context.brief !== undefined && context.brief !== null && !reviewAnswered && (pr === undefined || isBriefCurrent(context.brief, pr.headSha)) && !isBriefSuperseded(context.brief, context, askOf(state)) ? context.brief : null
  // The owner, 2026-11-18 (reqts/no-invented-pick.md): the hub states a pick only with the fact behind it: the frame's reason, a parked default,
  // a recommendation the thread stated, or a Recommendation its brief carries. Without one the card has no pick and no recommendation.
  const briefRec = current !== null && current.parts.recommendation.trim() !== ''
  // docketship#55: the recommendation the thread wrote into its waiting message (`Recommendation:` line) backs the card like a stated one, and shows its own text with no drafted label.
  const endingWait = state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'waiting-on' ? state.work.ending : undefined
  // docketship#199: a `Claude recommends:` line in the thread's ending text (a wait, a question, a parked bullet or an open ask) is its written recommendation, read by no model.
  const ending = state.kind === 'busy' && state.work.kind === 'ended' ? state.work.ending : undefined
  const lineSources = [endingWait?.text, endingWait?.context, ending?.kind === 'question' ? ending.text : undefined, state.kind === 'busy' && state.work.kind === 'asking' ? state.work.question : undefined, state.kind === 'idle' && state.facts.kind === 'needs-owner' ? state.facts.detail : undefined, frame.threadAsk]
  // REGEX-244: a `docketship:questions` payload in the same text states the pick as a typed option, and wins over any prose line.
  const payloadRec = lineSources.reduce<string | null>((found, text) => found ?? (text === undefined ? null : payloadRecommendationText(text)), null)
  const lineRec = payloadRec ?? (endingWait?.claudeLine === true ? endingWait.recommendation?.trim() || null : null) ?? lineSources.reduce<string | null>((found, text) => found ?? (text === undefined ? null : claudeRecommendsLine(text)), null)
  const threadRec = lineRec ?? endingWait?.recommendation?.trim() ?? ''
  const backed = stale !== undefined || frame.reason !== undefined || frame.parked?.recommendation != null || legacyStatedRecommendation(frame.question) !== null || briefRec || threadRec !== ''
  const framePick = backed ? [frame.pick, frame.fallback].find((op) => op !== undefined && options.some((o) => o.op === op)) : undefined
  // docketship#3625: with no brief questions, the options of the thread's own open AskUserQuestion are the card's buttons.
  const asked = state.kind === 'busy' && state.work.kind === 'asking' ? state.work.questions : undefined
  const questions = current?.questions ?? asked ?? frame.parked?.questions
  const heldPr = state.facts.kind === 'needs-review' && pr !== undefined
  // docketship#3574: a held PR with no current brief still shows a recommendation, built from the hub's own facts: no thread has read the held files, so Start review is the pick.
  const noBriefPick = current === null && heldPr && options.some((o) => o.op === 'review')
  const counted = noBriefPick && pr !== undefined && state.facts.kind === 'needs-review' ? heldRecommendation(pr, state.facts.holds) : null
  // A Merge the card offers disabled is not recommended; the Start review recommendation stands.
  const heldRec = counted?.pick === 'merge' && !options.some((o) => o.op === 'merge' && o.disabled === undefined) ? null : counted
  const pick = framePick ?? (noBriefPick ? (heldRec === null ? 'review' : heldRec.pick) : undefined)
  const fallbackRec = noBriefPick || briefRec ? null : frame.parked?.recommendation != null ? frame.parked.recommendation : threadRec !== '' ? threadRec : cardRecommendation(frame, options, pick)
  // docketship#55 / #182: no recommendation from the thread, its brief or a fact: the card carries a model read and shows a recommendation only if the model picks one. It sets no pick, so it presses nothing.
  const written = noBriefPick || briefRec || fallbackRec !== null
  // docketship#184: a PR card's What it changes carries the diff stat of its snapshot with no model read; the same read as the recommendation's adds the model's sentence, Risk and After this.
  const diff = pr === undefined ? undefined : diffOf(pr)
  const brief = current === null ? null : fallbackRec === null ? current.parts : { ...current.parts, recommendation: fallbackRec }
  // docketship#24, #211: with no current brief, the commands, paths and links of the thread's last message show the owner the step its WAITING ON or parked question names.
  const questionSteps = current === null && state.kind === 'busy' && state.work.kind === 'ended' && state.work.ending.kind === 'question' ? (messageSteps(state.work.ending.text) ?? undefined) : undefined
  // docketship#284: a thread that is asking (an open AskUserQuestion) with no brief shows the steps of its question text too.
  const askingSteps = current === null && state.kind === 'busy' && state.work.kind === 'asking' ? (messageSteps(state.work.question) ?? undefined) : undefined
  const closingSteps = current === null && state.kind === 'busy' && state.work.kind === 'ended'
    ? (state.work.ending.kind === 'waiting-on' ? state.work.ending.steps : questionSteps)
    : askingSteps
  // docketship#233: an Accept card links the document or page its owner items cite, even when the closing message cited none.
  const baseLastMessage = current === null && state.kind === 'busy' && state.work.kind === 'ended' && frame.acceptItems !== undefined ? mergedSteps(closingSteps, messageSteps(frame.acceptItems.join('\n'))) : closingSteps
  // docketship#279: the issue's `## Parked` note carries the commands, repo paths and links of the step the thread waits on; they show before any model has read the card.
  const parkedSteps = current === null && state.facts.kind === 'needs-owner' && 'detail' in state.facts ? messageSteps(state.facts.detail) : null
  const lastMessage = mergedSteps(baseLastMessage, parkedSteps)
  // A brief Run step that waits on a PR merging: once PR N merged the card opens as `#N merged. Run this step now?`; closed unmerged, its gate line says the step cannot run.
  const wait = current?.ownerRun === undefined || (context.run !== undefined && context.run !== null) ? null : runWaitOf({ ownerRun: current.ownerRun }, context.afterMerge)
  const gate = wait === null ? null : waitGate(wait)
  const parkedTwice = context.parkedAnswered === true && state.kind === 'idle' && state.facts.kind === 'needs-owner' && state.facts.need === 'answer'
  const drafted = draftedAsk(frame, pr !== undefined ? `PR #${pr.number}` : context.title === undefined ? 'this story' : `"${context.title}"`)
  const decision = finishDecision({
    question: wait?.state === 'merged' ? mergedQuestion(wait.pr) : drafted?.question ?? frame.question,
    why: parkedTwice ? `${frame.why} The thread parked this question twice: the hub sent it back once, and it came back.` : frame.why,
    options,
    ...(pick === undefined ? {} : { pick }),
    ...(brief === null ? {} : { brief }),
    ...(lastMessage === undefined ? {} : { lastMessage }),
    ...(context.run === undefined || context.run === null ? {} : { run: runCard(context.run) }),
    ...(current?.ownerRun === undefined || (context.run !== undefined && context.run !== null) ? {} : { ownerRun: gate === null ? current.ownerRun : { ...current.ownerRun, gate } }),
    ...(questions === undefined ? {} : { questions }),
    ...(frame.inputs === undefined ? {} : { inputs: frame.inputs }),
    ...(frame.story === undefined ? {} : { story: frame.story }),
    ...(context.progress === undefined ? {} : { progress: context.progress }),
    ...(noBriefPick && pr !== undefined ? { recommendation: heldRec === null ? noBriefRecommendation(pr) : heldRec.text } : {}),
    ...(current === null && fallbackRec !== null ? { recommendation: fallbackRec } : {}),
    ...(diff === undefined ? {} : { changes: diffStat(diff) }),
    ...(current === null && heldPr ? { noBrief: `No brief for ${short(pr.headSha)}: Start review writes one` } : {}),
    ...(heldPr ? { facts: factsOf(pr, state.facts.kind === 'needs-review' ? state.facts.holds : []) } : {}),
    ...(context.history === undefined || context.history.length === 0 ? {} : { history: [...context.history] }),
    ...(drafted !== null || frame.threadAsk === undefined || splitTag(breaksOf(frame.threadAsk)).question.trim() === '' ? {} : { threadAsk: secondPersonText(readerProse(capital(splitTag(breaksOf(frame.threadAsk)).question.trim()), false)) }),
  }, p.need ?? '')
  // docketship#209: the read is built from the card's final choices: the buttons after `withDoneOption` added its own, or the one question's choices the card renders in their place.
  // docketship#279: a thread that ended waiting on the owner, with a parked note that says more than the card asks, shows the whole note as the thread's words.
  const parkedWords = drafted === null && ending?.kind === 'waiting-on' && state.facts.kind === 'needs-owner' && state.facts.need === 'answer' && state.facts.detail.trim() !== '' ? secondPersonText(readerProse(clean(state.facts.detail))) : ''
  const withWords = drafted !== null ? { ...decision, ...(drafted.tag === undefined ? {} : { tag: drafted.tag }), threadQuestion: drafted.words } : parkedWords !== '' && parkedWords.toLowerCase() !== decision.question.toLowerCase() ? { ...decision, threadQuestion: parkedWords } : decision
  const final = withDoneOption(withWords, p)
  const choices = finalChoices(final)
  const known = knownChoice(final, choices)
  // docketship#199: a card whose thread wrote the `Claude recommends:` line is `written`, so its read carries no options: TypeSafe picks nothing and Haiku writes nothing. The insight read (What it changes, Risk, After this) still runs.
  // docketship#209: an After this candidate names only the choice the card recommends; with none known it names every choice.
  const hasPr = pr !== undefined || (context.progress?.prs.length ?? 0) > 0
  const insight = insightReadOf({
    ...(endingWait?.context === undefined ? {} : { thread: endingWait.context }),
    ...(context.draft?.prBody === undefined ? {} : { prBody: context.draft.prBody }),
    ...(context.draft?.storyTitle === undefined ? {} : { storyTitle: context.draft.storyTitle }),
    ...(context.draft?.storyOutcome === undefined ? {} : { storyOutcome: context.draft.storyOutcome }),
    ...(context.draft?.epicTitle === undefined ? {} : { epicTitle: context.draft.epicTitle }),
    ...(diff === undefined ? {} : { diff }),
    ...(context.epic === true ? { epic: true } : {}),
    ...(hasPr ? { hasPr: true } : {}),
    options: known === undefined ? choices : [known],
    ...(pr === undefined ? {} : { closes: known !== undefined && known.action !== 'merge' ? [] : pr.closes ?? [], ci: pr.checks, heldFiles: (pr.files ?? []).filter((file) => (pr.holdPaths ?? []).some((glob) => matchesHoldGlob(file, glob))).length }),
  })
  // The read carries the question and why the card shows. A task card has no choice to recommend, a card that already recommends a choice needs no model pick, and a card of several questions has no one choice to name.
  // With no option to name, the insight questions still ride on a read with no options.
  const noPick = written || final.task !== undefined || frame.acceptItems !== undefined || known !== undefined || ((final.questions?.length ?? 0) > 0 && choices.every((c) => !c.fromQuestion))
  const optionRead = noPick ? null : recommendationReadOf(choices, final.question, final.why, endingWait?.context, context.draft)
  const read: RecommendationRead | null = insight === null ? optionRead : { ...(optionRead ?? { question: final.question, why: final.why, options: [], ...(endingWait?.context === undefined || endingWait.context.trim() === '' ? {} : { thread: endingWait.context.trim() }), ...(context.draft?.prBody === undefined || context.draft.prBody.trim() === '' ? {} : { prBody: context.draft.prBody.trim() }) }), insight }
  return read === null ? final : { ...final, recommendationRead: pr?.base === undefined ? read : { ...read, base: pr.base } }
}

// docketship#209: the helpers below sit at the end of this file; their import sits with them.
import { isPick, RECOMMENDED } from './brief-options.js'

/** docketship#209: a choice the model read names. `op` keys it for the pick; `action` is the row verb it binds, when it binds one; `fromQuestion` marks a choice of the card's structured question. */
interface ReadChoice { op: ActionOp; label: string; outcome: string; action?: string; fromQuestion?: boolean; recommended?: boolean }

/**
 * docketship#209: the choices the owner sees on the finished card. One single-select question replaces the buttons, so its options are the choices (keyed `choice:<n>`, since the pick keys each by a distinct op).
 * Any other card shows its buttons, including the ones `withDoneOption` added. A card of several questions, or of a multi-select one, still lists its buttons here and `decisionFor` offers the model no pick over them.
 */
function finalChoices(d: Decision): ReadChoice[] {
  const [only] = d.questions ?? []
  if (d.questions?.length === 1 && only !== undefined && !only.multiSelect && only.options.length > 0) {
    // The synthetic op is not an ActionOp; `RecommendationRead` keys its options by one and the pick only compares the keys.
    return only.options.map((o, i) => ({ op: `choice:${i}` as ActionOp, label: o.label.replace(RECOMMENDED, ' ').trim(), outcome: o.description.replace(/[.\s]+$/, ''), fromQuestion: true, recommended: RECOMMENDED.test(o.label), ...(o.op === undefined ? {} : { action: o.op }) }))
  }
  return d.options.filter((o) => !isBareFreeText(o)).map((o) => ({ op: o.op, label: o.label, outcome: o.outcome, action: o.op }))
}

/** docketship#222: ops whose bare button is the card's blank text box (`rowButtons` drops it), not a choice with something to send. */
const FREE_TEXT_TRANSPORT: ReadonlySet<ActionOp> = new Set<ActionOp>(['reply', 'answer', 'answer-with-text', 'thread-on-this'])

/** A button with no text and its stock label: the blank box, which no model read can recommend. A prompted button (`text` set) or a custom label (`Send it through T3`) is a choice. */
function isBareFreeText(o: Decision['options'][number]): boolean {
  return o.text === undefined && FREE_TEXT_TRANSPORT.has(o.op) && o.label === OUTCOME[o.op]?.label
}

/**
 * docketship#209: the choice the finished card already recommends: its pick, a `(Recommended)` mark, or the choice its written recommendation leads with. Undefined when the card recommends none.
 * The pick binds to a button (`d.options`), the mark to a question choice, the lead to either.
 */
function knownChoice(d: Decision, choices: readonly ReadChoice[]): ReadChoice | undefined {
  const button = (o: Decision['options'][number]): ReadChoice => ({ op: o.op, label: o.label, outcome: o.outcome, action: o.op })
  const text = d.brief !== undefined && d.brief.recommendation !== '' ? d.brief.recommendation : d.recommendation ?? ''
  const lead = text.search(/\.\s/) < 0 ? text.replace(/\.$/, '') : text.slice(0, text.search(/\.\s/))
  const marked = choices.find((c) => c.recommended === true)
  // docketship#235: when one question's choices replace the buttons, the mark and the written lead name the choice before the pick does, and a hidden free-text button is no choice at all.
  const fromQuestion = choices.some((c) => c.fromQuestion === true)
  if (fromQuestion) {
    if (marked !== undefined) return marked
    const led = lead.trim() === '' ? undefined : choices.find((c) => isPick(c.label, lead))
    if (led !== undefined) return led
  }
  const picked = d.pick === undefined ? undefined : d.options.find((o) => o.op === d.pick)
  if (picked !== undefined) {
    const bound = choices.find((c) => c.action === d.pick)
    if (bound !== undefined) return bound
    if (!(fromQuestion && FREE_TEXT_TRANSPORT.has(picked.op))) return button(picked)
  }
  if (marked !== undefined) return marked
  if (lead.trim() === '') return undefined
  return choices.find((c) => isPick(c.label, lead)) ?? d.options.filter((o) => isPick(o.label, lead)).map(button)[0]
}
