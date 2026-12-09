// reqts/picker-sim.md "Invariants": checks over one tick's rows and cards. Each violation names the story key, the tick and a short trace of what the story's threads did.
import { OWNER_ONLY_DEFAULT, ownerOnlyMatch } from '../../src/core/answer-pass.js'
import { cardContractProblems } from '../../src/core/card-contract.js'
import type { Decision, Row } from '../../src/core/model.js'
import { AUTOSTART_REPO, MAX_THREADS, type Card, type LaunchLogEntry, type TickView, type World } from './world.js'

export type InvariantCode = 'one-pick' | 'owner-only' | 'owner-only-live' | 'stuck' | 'duplicate-launch' | 'duplicate-question'

export interface Violation {
  code: InvariantCode
  key: string
  tick: number
  detail: string
  /** The behaviors the story's threads ran so far, in order. */
  trace: string
}

/** Ticks a story may sit with no card, no running thread and no pending launch. */
const STUCK_AFTER_TICKS = 6
/** Ticks a card may show before the owner-only rule applies to it: a thread that just parked is settled and picked up within a few ticks. */
const CARD_GRACE_TICKS = 4

const lastWord = (key: string): number => Number(key.slice(key.lastIndexOf('#') + 1))

/** The label an option's recommendation names first, when the recommendation starts with one. */
function namedOption(d: Decision, text: string): Decision['options'][number] | undefined {
  const lead = text.trim().split(/\.\s/)[0]?.toLowerCase() ?? ''
  return d.options.find((o) => lead === o.label.toLowerCase())
}

/**
 * A card marks one pick or says once that it has none (tests/unit/page/needs-one-pick-live.test.tsx, at the Decision level): the `pick` op must be one of the card's options,
 * the recommendation text must not lead with a different option, and no question may carry two `(Recommended)` choices.
 */
export function pickProblems(d: Decision): string[] {
  const problems: string[] = []
  if (d.task !== undefined) return problems
  const text = d.brief !== undefined && d.brief.recommendation !== '' ? d.brief.recommendation : d.recommendation ?? ''
  const asked = (d.questions?.length ?? 0) > 0
  if (d.pick !== undefined && !asked && !d.options.some((o) => o.op === d.pick)) problems.push(`pick ${d.pick} is not among the options ${d.options.map((o) => o.op).join(',')}`)
  const named = namedOption(d, text)
  if (d.pick !== undefined && named !== undefined && named.op !== d.pick) problems.push(`pick ${d.pick} but the recommendation leads with ${named.op}`)
  for (const q of d.questions ?? []) {
    const marked = q.options.filter((o) => /\(Recommended\)/i.test(o.label)).length
    if (marked > 1) problems.push(`question "${q.question.slice(0, 40)}" marks ${marked} choices`)
  }
  if (d.options.length === 0 && !asked && d.task === undefined) problems.push('the card offers no option and no question')
  return problems
}

export interface InvariantState {
  /** Ticks each story has been idle with nothing moving it. */
  idle: Map<string, number>
}

export const newInvariantState = (): InvariantState => ({ idle: new Map() })

/** A card that carries Claude's recommendation and says the thread parked the question twice. */
const escalated = (d: Decision): boolean => /parked this question twice/.test(d.why) && ((d.recommendation ?? '').trim() !== '' || (d.brief?.recommendation ?? '').trim() !== '')

function checkCard(card: Card, tick: number, out: Violation[], trace: string, slotsFull: boolean): void {
  const row = card.row
  for (const problem of [...pickProblems(card.decision), ...cardContractProblems(card.decision, row.presentation.actions).filter((t) => /not offered/.test(t))]) out.push({ code: 'one-pick', key: card.key, tick, detail: problem, trace })
  const answer = row.presentation.need === 'answer' || (row.state.kind === 'busy' && row.state.work.kind === 'asking')
  if (!answer || card.repo !== AUTOSTART_REPO || tick - card.since < CARD_GRACE_TICKS) return
  // The card's headline has lost its class tag (`finishDecision`); the tag is on the decision.
  if (ownerOnlyMatch(card.decision.tag === undefined ? card.question : `${card.decision.tag}. ${card.question}`, OWNER_ONLY_DEFAULT) !== null) return
  const live = row.state.kind === 'busy'
  // reqts/parked-answer-pass.md "Parked again": a question the Answer launch handed back reaches the owner once, with Claude's recommendation and a why line that says the thread parked it twice.
  if (!live && escalated(card.decision)) return
  // The answer launches wait for a thread slot like any other automatic launch: while busy story rows fill `maxThreads` an idle card is queued, not skipped.
  if (!live && slotsFull) return
  out.push({ code: live ? 'owner-only-live' : 'owner-only', key: card.key, tick, detail: `an engineering question has reached the owner: ${card.question.slice(0, 90)}`, trace })
}

function checkStuck(rows: readonly Row[], cards: readonly Card[], world: World, tick: number, state: InvariantState, out: Violation[]): void {
  const carded = new Set(cards.map((c) => c.key))
  // The hub counts every busy story row (a thread running, asking, or ended and waiting on the owner) against `maxThreads`.
  const slotsFull = rows.filter((r) => r.kind === 'story' && r.state.kind === 'busy').length >= MAX_THREADS
  for (const row of rows) {
    if (row.kind !== 'story') continue
    const n = lastWord(row.key)
    const open = world.issue(n).state === 'open'
    const section = row.presentation.section
    // The owner starts a ready story of a repo outside autostart from the Ready list, and an autostart repo's ready story waits while busy story rows fill `maxThreads`.
    const waiting = section === 'ready' && (row.repo !== AUTOSTART_REPO || slotsFull)
    const attended = !open || carded.has(row.key) || section === 'running' || section === 'needs-you' || section === 'done' || waiting
    if (attended) {
      state.idle.delete(row.key)
      continue
    }
    const ticks = (state.idle.get(row.key) ?? 0) + 1
    state.idle.set(row.key, ticks)
    if (ticks === STUCK_AFTER_TICKS + 1) out.push({ code: 'stuck', key: row.key, tick, detail: `section ${section}, ${row.state.kind}/${row.state.facts.kind}, no card, no thread, no launch for ${STUCK_AFTER_TICKS} ticks`, trace: traceOf(world, n) })
  }
}

/** Cards that ask the same question about one story (a story row and the row of the PR that closes it), or that name an issue in the same words on different stories. */
export function duplicateGroups(cards: readonly Card[], storyOf: (key: string) => number | null): Card[][] {
  const byQuestion = new Map<string, Card[]>()
  for (const c of cards) {
    const text = c.decision.question.trim().toLowerCase()
    byQuestion.set(text, [...(byQuestion.get(text) ?? []), c])
  }
  const out: Card[][] = []
  for (const [text, group] of byQuestion) {
    if (group.length < 2) continue
    if (/#\d+|\bstory \d+\b/i.test(text)) {
      out.push(group)
      continue
    }
    const byStory = new Map<number, Card[]>()
    for (const c of group) {
      const n = storyOf(c.key)
      if (n !== null) byStory.set(n, [...(byStory.get(n) ?? []), c])
    }
    for (const same of byStory.values()) if (same.length > 1) out.push(same)
  }
  return out
}

function checkDuplicates(cards: readonly Card[], tick: number, out: Violation[], world: World): void {
  for (const group of duplicateGroups(cards, world.storyOf)) {
    out.push({ code: 'duplicate-question', key: group.map((c) => c.key).join(' + '), tick, detail: `${group.length} cards ask: ${group[0]!.decision.question.slice(0, 80)}`, trace: group.map((c) => traceOf(world, world.storyOf(c.key) ?? 0)).join(' | ') })
  }
}

const RE_ASKING_OPS = new Set(['answer-with-text', 'thread-on-this'])
function checkLaunches(log: readonly LaunchLogEntry[], out: Violation[], world: World): void {
  const counts = new Map<string, number>()
  for (const e of log) {
    if (!RE_ASKING_OPS.has(e.op)) continue
    const id = `${e.key}|${e.op}|${e.rule}|${e.fingerprint}`
    counts.set(id, (counts.get(id) ?? 0) + 1)
    if (counts.get(id) === 2) out.push({ code: 'duplicate-launch', key: e.key, tick: e.tick, detail: `a second ${e.rule} ${e.op} launch for the same question (fingerprint ${e.fingerprint})`, trace: traceOf(world, lastWord(e.key)) })
  }
}

const traceOf = (world: World, n: number): string => (world.history.get(n) ?? []).join(' > ') || 'no thread yet'

/** Every invariant over one tick. */
export function checkTick(view: TickView, world: World, state: InvariantState): Violation[] {
  const out: Violation[] = []
  const slotsFull = view.rows.filter((r) => r.kind === 'story' && r.state.kind === 'busy').length >= MAX_THREADS
  for (const card of view.cards) checkCard(card, view.tick, out, traceOf(world, card.story), slotsFull)
  checkStuck(view.rows, view.cards, world, view.tick, state, out)
  checkDuplicates(view.cards, view.tick, out, world)
  checkLaunches(world.launchLog, out, world)
  return out
}
