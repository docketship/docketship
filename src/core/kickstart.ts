// The Stalled panel's main button. Each cause has an ordered list of steps, and the button is the first step a target row offers, so the panel never draws a press the hub refuses.
// Until 2026-12-22 the panel drew one fixed button per cause and then checked the row: a red PR with an ended thread got Retry CI, a held PR with no thread got Second look, and the hub took neither. Pure: no I/O.
import type { ActionOp } from './model.js'
import { rowName, secondLookBrief, type StalledCause, type WhyLine } from './why-live.js'

export type KickstartOp = Extract<ActionOp, 'rerun-checks' | 'fix' | 'review' | 'start' | 'start-new' | 'retry' | 'reply' | 'thread-on-this' | 'merge' | 'merge-now'>

/** A row as the panel checks it before a press: its key, the head it showed and the ops its buttons offer. */
export interface KickstartRow {
  key: string
  headSha?: string | null
  actions: ReadonlyArray<{ op: string; disabled?: string; confirm?: string }>
}

interface Step {
  op: KickstartOp
  label: string
  text?: (line: WhyLine) => string
}

/** What a press on a stalled line does, or why no row takes one. `confirm`: the button asks this first. */
export type KickstartChoice =
  | { kind: 'press'; key: string; op: KickstartOp; label: string; text?: string; confirm?: string; headSha?: string }
  | { kind: 'none'; label: string; reason: string }

const nudge = (line: WhyLine): string => `This PR is stalled: ${line.sentence} Check the PR as it is now, clear what stops it and push. If only the owner can clear it, end your final message with one WAITING ON OWNER line that names the step.`

const NUDGE: Step = { op: 'reply', label: 'Nudge thread', text: nudge }
const SECOND_LOOK: Step = { op: 'reply', label: 'Second look', text: secondLookBrief }
const START_NEW: Step = { op: 'start-new', label: 'Start new fix' }
const RETRY: Step = { op: 'retry', label: 'Retry thread' }
const THREAD: Step = { op: 'thread-on-this', label: 'Start a thread', text: nudge }

/**
 * Best first; the first step also names the button when no row offers any. `review` has no Retry CI: a rerun pushes an empty commit, and the new head makes the review stale. A held merge asks its thread
 * for a second look; with no thread, the owner's own merge is the step that clears it.
 */
const STEPS: Record<StalledCause, readonly [Step, ...Step[]]> = {
  'ci-red': [{ op: 'rerun-checks', label: 'Retry CI' }, { op: 'fix', label: 'Fix CI' }, START_NEW, NUDGE, RETRY, THREAD],
  review: [{ op: 'review', label: 'Start review' }, NUDGE, RETRY, THREAD],
  conflict: [{ op: 'fix', label: 'Fix conflict' }, START_NEW, NUDGE, RETRY, THREAD],
  held: [SECOND_LOOK, { op: 'merge-now', label: 'Merge now' }, { op: 'merge', label: 'Merge' }, { op: 'review', label: 'Start review' }, THREAD],
  waiting: [SECOND_LOOK, THREAD],
}

const MERGES: ReadonlySet<string> = new Set(['merge', 'merge-now'])

export function kickstartOf(line: WhyLine, rows: readonly KickstartRow[]): KickstartChoice {
  const steps = STEPS[line.cause ?? 'held']
  const label = steps[0].label
  const targets = line.targets.flatMap((target) => rows.find((r) => r.key.toLowerCase() === target.toLowerCase()) ?? [])
  if (targets.length === 0) return { kind: 'none', label, reason: `The hub has no row for ${line.targets.map(rowName).join(' or ')}.` }
  for (const step of steps) {
    for (const row of targets) {
      const action = row.actions.find((a) => a.op === step.op)
      if (action === undefined) continue
      if (action.disabled !== undefined) {
        // A greyed rerun means the checks already run, so a Fix would start on a result that is about to change.
        if (step.op === 'rerun-checks') return { kind: 'none', label, reason: action.disabled }
        continue
      }
      const merges = MERGES.has(step.op)
      const confirm = action.confirm ?? (merges ? 'Merge this PR?' : undefined)
      return {
        kind: 'press', key: row.key, op: step.op, label: step.label,
        ...(step.text === undefined ? {} : { text: step.text(line) }),
        ...(confirm === undefined ? {} : { confirm }),
        ...(merges && row.headSha != null ? { headSha: row.headSha } : {}),
      }
    }
  }
  return { kind: 'none', label, reason: `${targets.map((r) => rowName(r.key)).join(' or ')} offers no action that restarts it right now.` }
}

/** The press of a line while no rows are read: the cause's first step on the line's first target. */
export function firstStep(line: WhyLine): KickstartChoice {
  const [step] = STEPS[line.cause ?? 'held']
  const key = line.targets[0]
  if (key === undefined) return { kind: 'none', label: step.label, reason: 'This line names no row.' }
  return { kind: 'press', key, op: step.op, label: step.label, ...(step.text === undefined ? {} : { text: step.text(line) }) }
}
