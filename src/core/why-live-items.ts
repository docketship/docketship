// docketship#3486: the input of `whyLive` (src/core/why-live.ts), built from what the page already reads: `GET /api/order/<repo>` for each epic, its stories and their `blockedBy`, and the hub's rows for
// each story's and PR's facts. Pure: no I/O. A row fact the hub does not carry yet (a marker hold's actor) reads as null, and the sentence leaves it out.
import { onlyBlockers } from './blocker-hold.js'
import { OWNER_WAIT, type Facts, type RowState } from './model.js'
import type { RepoOrder } from './story-order.js'
import type { StoryState } from './story-state.js'
import { CLASS_WORDS } from './decision.js'
import { ON_HOLD_LABEL_REASON, type WhyEpic, type WhyFacts, plainTitle, type WhyItem } from './why-live.js'

/** The slice of a hub row this reads. */
export interface WhyRow {
  key: string
  state: RowState
}

/** The slice of `GET /api/order/<repo>` this reads. */
export interface WhyOrder {
  order: RepoOrder
  epics: Record<string, { number: number; title: string }>
  stories: Record<string, { number: number; title: string; blockedBy: string[]; state: StoryState }>
}

/** An epic's short name: the words between `EPIC:` and the next colon; a title with no `EPIC:` prefix is the name. */
export function epicName(title: string): string {
  const m = /^EPIC:\s*([^:]+?)\s*(?::|$)/.exec(title)
  return m === null ? title : (m[1] as string)
}

/** The owner label (`Owner-only:`) and class tag (`irreversible.`) a need's detail may open with; only an answer need keeps them. */
const LABEL = /^(?:[A-Za-z]+-only|Asking|Asked|WAITING ON [A-Za-z]+)\s*:\s*/i
const TAG = new RegExp(`^(?:HIGH:\\s*)?(?:${[...Object.keys(CLASS_WORDS), 'physics', 'spec-approval'].join('|')})\\.\\s*`, 'i')
function plainNeed(detail: string): string {
  const t = detail.trim().replace(LABEL, '').replace(TAG, '').trim()
  return t === '' ? detail.trim() : t
}

const REFUSED = /^merge refused:\s*/i

/** What the facts of an open PR say about why it is not merged. */
function prWhy(facts: Facts): WhyFacts {
  switch (facts.kind) {
    case 'red': {
      const checks: Array<{ name: string; line: string | null }> = []
      // docketship#3488: the row names each failing check and its first output line; a row from before that field reads as one nameless `CI` check.
      if (facts.why.includes('checks')) checks.push(...(facts.failing !== undefined && facts.failing.length > 0 ? facts.failing : [{ name: 'CI', line: null }]))
      if (facts.why.includes('stale-status')) checks.push({ name: facts.staleStatus?.name ?? 'status', line: 'pending over an hour' })
      if (facts.why.includes('changes-requested')) checks.push({ name: 'review', line: 'changes requested' })
      if (facts.why.includes('queue-ejected')) checks.push({ name: 'merge queue', line: 'removed from the merge queue' })
      if (facts.why.includes('batch-failed')) checks.push({ name: 'merge batch', line: 'failed the batch run' })
      return { kind: 'red', checks, conflict: facts.why.includes('conflict') ? { base: facts.base ?? null } : null }
    }
    case 'needs-review': {
      const blockers = onlyBlockers(facts.holds)
      if (blockers !== null) return { kind: 'moving', step: 'merge', text: `The PR waits for ${blockers.join(' and ')} to close.` }
      const refusal = facts.holds.find((h) => REFUSED.test(h))
      // docketship#3490: the sha and tries the hub spent ride on the row's `refusal`; a row from before that field reads null.
      return refusal === undefined
        ? { kind: 'review', holds: facts.holds }
        : { kind: 'merge-refused', sha: facts.refusal === undefined ? null : facts.refusal.sha.slice(0, 7), tries: facts.refusal === undefined ? null : facts.refusal.tries, reason: refusal.replace(REFUSED, '') }
    }
    case 'checking':
      return { kind: 'moving', step: 'CI', text: 'Checks are running.' }
    case 'draft':
      return { kind: 'moving', step: 'PR', text: 'The PR is a draft.' }
    case 'auto':
      return { kind: 'moving', step: 'merge', text: 'The hub merges it by itself.' }
    case 'mergeable':
      return { kind: 'moving', step: 'merge', text: facts.queued === true ? 'The PR is in the merge queue.' : 'The PR is mergeable and waits on its merge.' }
    default:
      return { kind: 'idle' }
  }
}

/**
 * A red PR a thread is on reads as that thread's state, not as a stall: a working thread, or an ended one the hub nudges, is fixing it; a thread that asks or waits on the owner is the owner's question.
 * The busy row offers thread actions and no Retry CI or Fix, so the red facts alone made a stall card whose button the row refuses. Null when no thread can move the PR (none, stalled, failed, errored, worktree gone): the red facts stand.
 */
function prBusyWhy(state: RowState): WhyFacts | null {
  if (state.kind !== 'busy' || state.facts.kind !== 'red') return null
  const work = state.work
  switch (work.kind) {
    case 'working':
    case 'delegating':
    case 'starting':
      return { kind: 'moving', step: 'CI', text: 'A thread is working on the red PR.' }
    case 'asking':
      return { kind: 'question', text: work.question }
    case 'ended': {
      const ending = work.ending
      if (ending.kind === 'question') return { kind: 'question', text: ending.text }
      if (ending.kind === 'waiting-on') return ending.wait.kind === OWNER_WAIT ? { kind: 'question', text: ending.text } : { kind: 'moving', step: 'CI', text: `The thread waits: ${ending.text}` }
      if (ending.kind === 'silent' || ending.kind === 'claims-done') return { kind: 'moving', step: 'CI', text: 'A thread is on the red PR; the hub follows up on its ending.' }
      return null
    }
    default:
      return null
  }
}

/** A story's own facts, before its PR: a hold or an open question, a thread that works or asks. */
function storyWhy(state: RowState): WhyFacts {
  const facts = state.facts
  if (facts.kind === 'held') {
    const why = facts.why
    const reason = why.code === 'on-hold-label' ? ON_HOLD_LABEL_REASON : why.code === 'marker' || why.code === 'external' ? why.text : why.code === 'untrusted-author' ? 'untrusted author' : why.finding.text
    // docketship#3490, #3494: the actor and time of the on-hold label event or of the status comment that wrote the marker; another hold carries none.
    const stamp = why.code === 'on-hold-label' || why.code === 'marker' ? why : null
    return { kind: 'held', by: stamp?.by ?? null, at: stamp?.at ?? null, reason }
  }
  if (facts.kind === 'needs-owner') return { kind: 'question', need: facts.need, text: facts.need === 'answer' ? facts.detail : plainNeed(facts.detail) }
  if (state.kind === 'busy') {
    const work = state.work
    if (work.kind === 'asking') return { kind: 'question', text: work.question }
    return { kind: 'moving', step: 'build', text: 'A thread is building it.' }
  }
  return { kind: 'idle' }
}

/** The epics and items `whyLive` reads, for each repo's order and the hub's rows. A story with no row is idle; a lowercase ref matches a row key in any case; an item's PR ref keeps the row's case (#5261). */
export function whyLiveInput(orders: readonly WhyOrder[], rows: readonly WhyRow[]): { epics: WhyEpic[]; items: WhyItem[] } {
  const byKey = new Map(rows.map((row) => [row.key.toLowerCase(), row]))
  const epics: WhyEpic[] = []
  const items: WhyItem[] = []
  for (const o of orders) {
    for (const entry of o.order.epics) {
      const epic = o.epics[entry.epic]
      if (epic === undefined) continue
      epics.push({ ref: entry.epic, name: epicName(epic.title), stories: entry.stories })
    }
    for (const [ref, story] of Object.entries(o.stories)) {
      const storyRow = byKey.get(`story:${ref}`)
      if (storyRow === undefined) continue
      const state = storyRow.state
      const pr = state.facts.kind === 'in-review' ? state.facts.prs[0] : undefined
      const prRef = pr === undefined ? null : `${pr.repo}#${pr.number}`.toLowerCase()
      const prRow = prRef === null ? undefined : byKey.get(`pr:${prRef}`)
      const own = storyWhy(state)
      const facts: WhyFacts = own.kind !== 'idle' ? own : prRow === undefined ? { kind: 'idle' } : (prBusyWhy(prRow.state) ?? prWhy(prRow.state.facts))
      // docketship#5261: `pr` carries the hub row's own case, because the pages press `line.targets` on the hub and its keys match exactly.
      items.push({ ref, title: plainTitle(story.title), blockedBy: story.blockedBy, pr: prRow === undefined ? null : prRow.key.replace(/^pr:/, ''), facts })
    }
  }
  return { epics, items }
}
