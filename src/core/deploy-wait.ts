// docketship#4481: a post-merge run that waits on the owner's deploy (record `waiting`, docketship#4415) is sent again with a growing delay and ends nowhere, so no one saw a deploy that never happened.
// Pure: the story that holds the Run step the run waits on gets a needs-you card with that step's Run box, for an open story and for a closed one (the mirror keeps a closed story's row for a while).
// docketship#4798: the hub also waits with no Run step (its build lacks the merge, #4643; another repo's deployments hold no successful one with it, #4780). Once such a wait's first record is more
// than a day old, each story whose closing list holds the merged PR gets a card with no Run box.
// The hub applies it to the rows after the derive, as it applies `withStaleChecker`, since the records belong to the PR's subject and the Run step to the story's.
import { z } from 'zod'
import { pickDeployWaits } from '../github-writes/post-merge.js'
import { FACTS_TABLE } from './present.js'
import { moveToNeedsYou } from './present.js'
import { prKeyOf, type ActionOp, type AutomationRecord, type IssueFacts, type Presentation, type Row, type SubjectKey } from './model.js'
import { newestRun, type RunRead } from './run-step.js'

/** A merge sha whose post-merge run waits on a deploy, with the story's Run step it waits on when there is one. */
export interface DeployWait {
  repo: string
  pr: number
  mergeSha: string
  /** `waiting` records of the sha. */
  waits: number
  /** ISO time of the oldest one. */
  firstWaitedAt: string
  /** ISO time of the newest one. */
  waitedAt: string
  /** The Run step with its PR read as merged: the post-merge intent exists only for a merged PR, and a closed story's mirror may hold no state for the PR. Absent: no story's Run step names the PR (docketship#4798). */
  run?: RunRead
}

/** docketship#4798: a wait with no Run step gets its card once its first `waiting` record is older than this. */
const NO_STEP_CARD_AFTER_MS = 24 * 60 * 60_000

/**
 * The story row of each issue whose newest `after-merge` Run step names the PR of a waiting merge sha, keyed by the row's subject. `recordsOf` reads the automation records of one subject, so a pass reads
 * the PRs the stories' Run steps name and no other subject (docketship#4481, principle 0: the work scales with the change, not with the ledger).
 */
export function deployWaitsOf(input: { issues: readonly IssueFacts[]; recordsOf: (subject: SubjectKey) => readonly AutomationRecord[] }): Map<SubjectKey, DeployWait> {
  const out = new Map<SubjectKey, DeployWait>()
  const read = new Map<SubjectKey, ReturnType<typeof pickDeployWaits>>()
  for (const issue of input.issues) {
    const step = issue.run?.step
    if (issue.kind !== 'story' || issue.run == null || step === undefined || step.when.kind !== 'after-merge') continue
    const pr = step.when.pr
    // docketship#4536: the Run step's repo is owner-written and a GitHub repo name is case-insensitive, so the PR's records are read under the folded key; a step that writes the repo in another case than the PR snapshot still finds them.
    const subject = prKeyOf(step.where.repo.toLowerCase(), pr)
    const waiting = read.get(subject) ?? pickDeployWaits({ automation: input.recordsOf(subject) })
    read.set(subject, waiting)
    const wait = waiting.find((w) => w.intent.pr === pr && w.intent.repo.toLowerCase() === step.where.repo.toLowerCase())
    if (wait !== undefined) out.set(issue.key, { ...deployWaitOf(wait), run: { step: issue.run.step, prState: 'merged' } })
  }
  return out
}

type PickedWait = ReturnType<typeof pickDeployWaits>[number]
const deployWaitOf = ({ intent, waits, firstWaitedAt, waitedAt }: PickedWait): DeployWait => ({ repo: intent.repo, pr: intent.pr, mergeSha: intent.mergeSha, waits, firstWaitedAt, waitedAt })

/** The waits of merged PR `pr` of `repo` that still wait: a sha with a `failed` run after its newest wait does not. */
const stillWaitingOn = (records: readonly AutomationRecord[], repo: string, pr: number): PickedWait[] =>
  pickDeployWaits({ automation: records }).filter((w) => !w.failedSince && w.intent.pr === pr && w.intent.repo.toLowerCase() === repo.toLowerCase())

/**
 * docketship#4798: `stepped` (`deployWaitsOf`) plus the stories of each wait that no story's Run step names: a story whose closing list holds the merged PR, once the wait's first record is more than
 * 24 hours old. `nextChangeAt` is the earliest time a younger wait gets its card, so the rows are built again then; `Infinity` with none. `recordsOf` reads the records of one subject, so a pass reads
 * the merged PRs the stories list and no other subject.
 */
export function withNoStepDeployWaits(input: { stepped: ReadonlyMap<SubjectKey, DeployWait>; issues: readonly IssueFacts[]; recordsOf: (subject: SubjectKey) => readonly AutomationRecord[]; now: Date }): { waits: Map<SubjectKey, DeployWait>; nextChangeAt: number } {
  const waits = new Map(input.stepped)
  const steppedShas = new Set([...input.stepped.values()].map((w) => w.mergeSha))
  let nextChangeAt = Number.POSITIVE_INFINITY
  for (const issue of input.issues) {
    if (issue.kind !== 'story' || waits.has(issue.key)) continue
    const open = (issue.mergedPrs ?? []).flatMap((pr) => stillWaitingOn(input.recordsOf(prKeyOf(issue.repo, pr)), issue.repo, pr)).filter((w) => !steppedShas.has(w.intent.mergeSha))
    let oldest: DeployWait | undefined
    for (const wait of open) {
      const dueAt = Date.parse(wait.firstWaitedAt) + NO_STEP_CARD_AFTER_MS + 1
      if (input.now.getTime() < dueAt) nextChangeAt = Math.min(nextChangeAt, dueAt)
      else if (oldest === undefined || wait.firstWaitedAt < oldest.firstWaitedAt) oldest = deployWaitOf(wait)
    }
    if (oldest !== undefined) waits.set(issue.key, oldest)
  }
  return { waits, nextChangeAt }
}

/** The card text of a wait: the question names the repo and PR, the why names the sha, and the Run step when there is one. */
function deployWaitDecision(wait: DeployWait): Pick<NonNullable<Presentation['decision']>, 'question' | 'why' | 'recommendation'> {
  const ref = `${wait.repo}#${wait.pr}`
  const sha = wait.mergeSha.slice(0, 7)
  if (wait.run === undefined) {
    return {
      question: `Check the deploy that ${ref} waits on?`,
      why: `The post-merge check of ${ref} at ${sha} has waited on a deploy since ${wait.firstWaitedAt.slice(0, 16).replace('T', ' ')} UTC, more than 24 hours. It has not passed, and no Run step names this PR.`,
      recommendation: 'Start a thread to find why the deploy has not succeeded. The hub keeps running the check, and the card goes once a run passes.',
    }
  }
  return {
    question: `Run the deploy that ${ref} waits on, and send its output?`,
    why: `The post-merge check of ${ref} at ${sha} waits on a deploy: the Run step "${wait.run.step.command}". It cannot pass until that step's output is sent from this card.`,
    recommendation: 'Run the step, then send its output. The check cannot pass without it.',
  }
}

/**
 * The row with the deploy-wait card laid over it. A row stays as it was when a thread works it, when it is snoozed, or when it already asks the owner with a Run box of its own. A wait with no Run
 * step (docketship#4798) also leaves any other needs-you card in place: that card may hold a question only it can answer, and the wait shows once it is gone.
 */
export function withDeployWait(row: Row, wait: DeployWait): Row {
  if (row.state.kind === 'busy' || row.annotations.snoozed != null) return row
  const asks = row.presentation.section === 'needs-you'
  if (asks && (wait.run === undefined || row.presentation.decision?.run !== undefined)) return row
  // docketship#4536: the Run box sends its output through the row's text action, so the card lists the answer pair; the row's own actions already hold Thread and its close or reopen.
  const wanted: ReadonlyArray<ActionOp> = wait.run === undefined ? ['thread-on-this'] : ['answer', 'answer-with-text']
  const held = new Set(row.presentation.actions.map((a) => a.op))
  const actions = [...row.presentation.actions, ...FACTS_TABLE.answer.actions.filter((a) => wanted.includes(a.op) && !held.has(a.op))]
  const presentation: Presentation = { ...row.presentation, actions, label: `Deploy wait: ${wait.repo}#${wait.pr} at ${wait.mergeSha.slice(0, 7)}`, ...(wait.run === undefined ? { primary: 'thread-on-this' } : {}) }
  const moved = moveToNeedsYou(row.state, presentation, 'answer', { ...(wait.run === undefined ? {} : { run: wait.run }), title: row.title })
  if (moved.decision === undefined) return row
  const { pick: _pick, ...decision } = moved.decision
  const command = wait.run?.step.command
  return { ...row, presentation: { ...moved, decision: { ...decision, ...deployWaitDecision(wait), options: [], deployWait: { repo: wait.repo, pr: wait.pr, mergeSha: wait.mergeSha, ...(command === undefined ? {} : { command }) } } } }
}

/**
 * docketship#4513: the retention test the mirror's backfill asks of a closed issue past its 30-day window. True when the issue's newest `after-merge` Run step names a PR whose merge sha has a `waiting` post-merge run and no
 * `ok`, `none` or `escalated` record, so the story's deploy card (#4481) stays while the deploy has not happened. docketship#4798: true as well when a merged PR of the issue's closing list (`ext.prs`)
 * has such a sha with no `failed` run since, the card with no Run step. A closed issue with no such wait is not kept: the window stays 30 days for it.
 * `recordsOf` reads the automation records of one subject, so the test reads the PRs the issue names (principle 0).
 */
export function deployWaitKeeper(recordsOf: (subject: SubjectKey) => readonly AutomationRecord[]): (issue: { comments: ReadonlyArray<{ body: string }>; ext?: Record<string, unknown> }, repo: string) => boolean {
  return (issue, repo) => {
    const merged = KeptPrsSchema.safeParse(issue.ext?.['prs'])
    if (merged.success && merged.data.some((p) => p.state === 'MERGED' && stillWaitingOn(recordsOf(prKeyOf(repo, p.number)), repo, p.number).length > 0)) return true
    const step = newestRun(issue.comments.map((comment) => comment.body))
    if (step === null || step.when.kind !== 'after-merge') return false
    const pr = step.when.pr
    return pickDeployWaits({ automation: recordsOf(prKeyOf(step.where.repo, pr)) }).some((w) => w.intent.pr === pr && w.intent.repo.toLowerCase() === step.where.repo.toLowerCase())
  }
}

const KeptPrsSchema = z.array(z.object({ number: z.number(), state: z.string() }))
