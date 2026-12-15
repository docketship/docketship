// An after-merge Run step waits on a PR. This reads which PR and in what state, so the hub holds the card until the PR merges. Pure: facts in, a verdict out.
import type { OwnerRun } from './owner-run.js'
import type { RunRead } from './run-step.js'

/** The numbers of the PRs of a story's closing list, by state, as the story's issue facts hold them. */
export interface PrNumbers {
  open: readonly number[]
  merged: readonly number[]
  closed: readonly number[]
}

type WaitState = 'open' | 'merged' | 'closed'

/** The PR a Run step waits on and its state. */
export interface RunWait {
  pr: number
  state: WaitState
}

const AFTER_MERGE = /\bafter\s+(?:(?:the\s+)?(?:merge\s+of\s+)?(?:PR\s+)?)#(\d+)(?:\s+merges?)?/i

/** The PR number a brief's `When:` line waits on (`after #3651 merges`, `after PR #3651 merges`, `after the merge of #3651`); null for `now`, an empty line or text with no `#N`. */
export function afterMergePr(when: string | null): number | null {
  if (when === null) return null
  const found = AFTER_MERGE.exec(when)
  return found === null ? null : Number(found[1])
}

/** The state of PR `n` in the story's lists; null when no list names it. */
function prStateIn(n: number, prs: PrNumbers | undefined): WaitState | null {
  if (prs === undefined) return null
  if (prs.merged.includes(n)) return 'merged'
  if (prs.closed.includes(n)) return 'closed'
  if (prs.open.includes(n)) return 'open'
  return null
}

/** The wait of a card's Run step: the marker step's own PR state, else the brief step's `When:` PR in the story's lists. Null when the step waits on nothing or the PR state is unknown. */
export function runWaitOf(input: { run?: RunRead | null; ownerRun?: OwnerRun }, prs: PrNumbers | undefined): RunWait | null {
  const run = input.run
  if (run !== undefined && run !== null) {
    if (run.step.when.kind !== 'after-merge' || run.prState === null) return null
    return { pr: run.step.when.pr, state: run.prState }
  }
  if (input.ownerRun === undefined) return null
  const pr = afterMergePr(input.ownerRun.when)
  if (pr === null) return null
  const state = prStateIn(pr, prs)
  return state === null ? null : { pr, state }
}

/** The label of the row held until PR `pr` merges. */
export const heldLabel = (pr: number): string => `Waits on #${pr} merging, then a step for you`

/** The headline of the card once PR `pr` merged. */
export const mergedQuestion = (pr: number): string => `#${pr} merged. Run this step now?`

/** The gate line of a brief step whose PR merged or closed. */
export function waitGate(wait: RunWait): { open: boolean; text: string } | null {
  if (wait.state === 'merged') return { open: true, text: `After #${wait.pr} merged: open` }
  if (wait.state === 'closed') return { open: false, text: `#${wait.pr} closed without merging; this step cannot run` }
  return null
}
