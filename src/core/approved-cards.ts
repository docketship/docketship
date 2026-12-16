// docketship#4067: the owner-approved text of a needs-you card. On 2026-11-24 the owner approved a rewrite of every card (`tests/fixtures/needs-sheet-2026-11-24.json`): its head, question, why, chips, steps,
// recommendation and options. Where a card of that sheet names a row (`refs`), the sheet's words are the card's words, and the rules of `decision.ts` and the TypeSafe rewrite do not apply. A card names
// one or more rows: the first row it matches carries the card, and every other row it matches leaves needs-you with a pointer to it. A `gone` card names rows whose cause cleared: they leave. Pure.
import type { Decision, Presentation, Row, RowState } from './model.js'
import { secondPersonDecision } from './card-lint.js'
import { refOf } from './needs-served.js'

export interface ApprovedCard {
  group: 'sign' | 'hand' | 'decide' | 'merge' | 'red' | 'gone'
  /** The head band's color class: `ask`, `red`, `ok` or empty (blocked). */
  tone: string
  /** The head's left side, `SIGN-OFF · #2080 + PR #2109`. */
  head: string
  /** The head's right side, `prediction · asked 11-20`. */
  meta: string
  question: string
  why?: string
  chips?: Array<{ text: string; kind: string }>
  steps?: string[]
  recommendation?: string
  /** The option labels; the first is Claude's pick. */
  options: string[]
  /** The rows the card is about, by repo name without its owner, number and whether the number is a PR's. */
  refs: Array<{ repo: string; number: number; pr: boolean }>
}

/** `state` is optional: a row served without it is never read as stale. */
type CardRow = Pick<Row, 'key' | 'repo' | 'presentation'> & { state?: RowState }

const KEY = /^(story|epic|pr):.+#(\d+)$/
const repoName = (repo: string): string => repo.slice(repo.lastIndexOf('/') + 1).toLowerCase()

/** A row's place among card refs: its repo name and number (`app#12`), and whether the row is a PR row; null for a key no card can name. */
interface RowSlot { slot: string; pr: boolean }
function slotOf(row: CardRow): RowSlot | null {
  const m = KEY.exec(row.key)
  return m === null ? null : { slot: `${repoName(row.repo)}#${Number(m[2])}`, pr: m[1] === 'pr' }
}

/** Whether `ref` of `card` names a row at `slot`: a PR row needs a PR ref unless the card is `gone`, whose refs name no kind. */
const names = (card: ApprovedCard, ref: ApprovedCard['refs'][number], slot: RowSlot): boolean => card.group === 'gone' || ref.pr === slot.pr

/** The labels an option may carry as a row action, in the card's words. Any other label sends itself to the thread as text. */
const LABEL_OPS: Readonly<Record<string, string>> = {
  fix: 'fix',
  'run a fix by hand': 'fix',
  'close pr': 'close-pr',
  merge: 'merge',
  'start review': 'review',
  're-run checks': 'rerun-checks',
  'start new': 'start-new',
  close: 'close',
  approve: 'approve',
}

/** What the card shows beyond question and why. */
interface ApprovedView {
  head: string
  meta: string
  tone: string
  chips: Array<{ text: string; kind: string }>
  steps: string[]
  recommendation?: string
  /** Each option: its label as the card words it, and the row action it presses when the row offers one. */
  options: Array<{ label: string; op?: string }>
}

/** docketship#220: a tracker section name in a card's text, written as the plain words a reader knows. */
const plainTracker = (text: string): string => text
  .replace(/`?## Parked`?/g, 'open questions')
  .replace(/`?## Won['\u2019]t`?/g, 'scope rules')
  .replace(/(?:(?<=story['\u2019]s\s)|(?<=epic['\u2019]s\s))Won['\u2019]t\b/g, 'scope rules')

function viewOf(card: ApprovedCard, offered: ReadonlySet<string>): ApprovedView {
  return {
    head: card.head,
    meta: card.meta,
    tone: card.tone,
    chips: card.chips ?? [],
    steps: (card.steps ?? []).map(plainTracker),
    ...(card.recommendation === undefined ? {} : { recommendation: plainTracker(card.recommendation) }),
    // The row action keys on the label the sheet wrote; only the label shown is cleaned.
    options: card.options.map((label) => {
      const op = LABEL_OPS[label.toLowerCase()]
      const shown = plainTracker(label)
      return op !== undefined && offered.has(op) ? { label: shown, op } : { label: shown }
    }),
  }
}

function leave(p: Presentation, label: string, section: 'waiting' | 'done', cleared?: Presentation['cleared']): Presentation {
  const { need: _need, decision: _decision, primary: _primary, ...rest } = p
  return { ...rest, section, label, ...(cleared === undefined ? {} : { cleared }) }
}

/** The strip's cause for a `gone` card, read from its sentence: a closed issue, a retried run, or the card's own sentence. */
function clearedOf(card: ApprovedCard, key: string): NonNullable<Presentation['cleared']> {
  if (/\bclosed\b/i.test(card.question)) return { kind: 'closed', ref: refOf(key), text: 'the issues closed on GitHub' }
  if (/\bretried\b/i.test(card.question)) return { kind: 'retried', ref: refOf(key), text: 'the hub retried the runs that stopped in the API outage' }
  return { kind: 'other', ref: refOf(key), text: card.question }
}

/** docketship#284: the end of 2026-11-24, the day of the owner-approved sheet. A thread that ended after it wrote words the sheet never saw. */
const APPROVED_SHEET_CUTOFF_MS = Date.parse('2026-11-25T00:00:00Z')

/**
 * docketship#210, #284: whether the row the card was written for has moved past it. The row has since gained a brief, a run or an owner run of its own; a "Do: <step>" or by-hand card sits on an idle row (no
 * thread waits on the step); a thread is asking on the row, or ended its run after the 2026-11-24 sheet; or a card that claims a merge conflict sits on a red row whose reasons name no conflict.
 * A row with no state is never stale on its state; its decision's own brief or run still counts.
 */
function outlived(card: ApprovedCard, carrier: CardRow | undefined): boolean {
  if (carrier === undefined || card.group === 'gone') return false
  const live = carrier.presentation.decision
  if (live?.brief !== undefined || live?.run !== undefined || live?.ownerRun !== undefined) return true
  const state = carrier.state
  if (state === undefined) return false
  if ((card.group === 'hand' || card.question.startsWith('Do: ')) && state.kind === 'idle') return true
  if (state.kind === 'busy' && (state.work.kind === 'asking' || (state.work.kind === 'ended' && state.work.endedAt !== undefined && Date.parse(state.work.endedAt) >= APPROVED_SHEET_CUTOFF_MS))) return true
  return /\bmerge conflict\b/i.test(card.question) && state.facts.kind === 'red' && !state.facts.why.includes('conflict')
}

/** The rows with the approved cards laid over them. A row no card names is returned as it was. */
export function withApprovedCards<T extends CardRow>(rows: readonly T[], cards: readonly ApprovedCard[]): T[] {
  if (cards.length === 0) return [...rows]
  // docketship#4628: each row's key is parsed once and indexed by slot, so a card looks up the rows its refs name instead of matching every row, and a row's card is found the same way.
  const bySlot = new Map<string, Array<{ i: number; at: RowSlot }>>()
  rows.forEach((row, i) => {
    const at = slotOf(row)
    if (at === null) return
    const list = bySlot.get(at.slot)
    if (list === undefined) bySlot.set(at.slot, [{ i, at }])
    else list.push({ i, at })
  })
  // The carrier is the row named by the card's earliest ref, the first such row in row order. A row's card is the first card in card order that names it.
  const carrier = new Map<ApprovedCard, number>()
  const cardOf = new Map<number, ApprovedCard>()
  for (const card of cards) {
    for (const ref of card.refs) {
      for (const { i, at } of bySlot.get(`${ref.repo}#${ref.number}`) ?? []) {
        if (!names(card, ref, at)) continue
        if (!carrier.has(card)) carrier.set(card, i)
        if (!cardOf.has(i)) cardOf.set(i, card)
      }
    }
  }
  return rows.map((row, i) => {
    if (row.presentation.section !== 'needs-you') return row
    const card = cardOf.get(i)
    if (card === undefined) return row
    // The carrier's state decides for the whole card: a stale card folds no row and clears none, so every row it names keeps its live card.
    if (outlived(card, rows[carrier.get(card)!])) return row
    if (card.group === 'gone') return { ...row, presentation: leave(row.presentation, card.question, 'done', clearedOf(card, row.key)) }
    if (carrier.get(card) !== i) return { ...row, presentation: leave(row.presentation, `On the card for ${card.head.split(' · ')[1] ?? card.head}`, 'waiting') }
    const d = row.presentation.decision
    if (d === undefined) return row
    const offered = new Set(row.presentation.actions.filter((a) => a.disabled === undefined).map((a) => a.op))
    // docketship#284: the card's own steps are the how-to, so the live task the row carried is dropped.
    const { task: _task, ...kept } = d
    const next: Decision = secondPersonDecision({ ...kept, question: plainTracker(card.question), why: plainTracker(card.why ?? ''), approved: viewOf(card, offered) })
    return { ...row, presentation: { ...row.presentation, decision: next } }
  })
}
