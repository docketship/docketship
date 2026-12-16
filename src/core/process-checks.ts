// reqts/fix-skips-process-checks.md: a red head whose failing checks are all process checks (a label or a comment a person adds) gets no Fix, since a Fix thread cannot add either.
// Pure: no I/O.
import { DONE_WHEN_CONTEXT } from './done-when-line.js'
import { fixNote } from '../../packages/contracts/src/index.ts'
import type { PrSnapshot, Row } from './model.js'

/**
 * The check names a Fix cannot clear, for a repo whose policy sets no `fix.skip_checks`. `docketship/done-when` is not here: since docketship#3837 it fails on a `cmd:` or `journey:`
 * item, which a Fix repairs, and an open `owner:` item no longer fails it. `gate` is not here either: prediction's gate (pipeline.yml:2710) also fails on buildspec drift (#596)
 * and on a cancelled job, which a Fix or a rerun repairs.
 */
export const DEFAULT_FIX_SKIP_CHECKS: readonly string[] = ['moscow-review', 'hygiene', 'comment-present']

/** docketship#4303: the check a MoSCoW review thread clears. */
const MOSCOW_CHECK = 'moscow-review'

/** Whether the PR's failing checks include `moscow-review` (any letter case). */
export const failsMoscowReview = (pr: Pick<PrSnapshot, 'failingChecks'>): boolean => (pr.failingChecks ?? []).some((check) => check.name.toLowerCase() === MOSCOW_CHECK)

/** The reviewer a process wait names when the PR requests none. */
const ANY_REVIEWER = 'a reviewer'

/** The human step for one process check, as the row's label words it. A check with no entry here reads `clear <name>`. */
const STEPS: Readonly<Record<string, string>> = {
  hygiene: 'add the domain-reviewed label',
  'moscow-review': 'post a MoSCoW review for the current head',
  'comment-present': 'post the required PR comment',
}

/** The failing checks of a process-only head, and who the wait is on. */
export interface ProcessWait {
  /** The first login in `requestedReviewers`, else {@link ANY_REVIEWER}. */
  who: string
  /** The failing check names, in the snapshot's order. */
  checks: string[]
}

type RedWhy = Extract<Row['state']['facts'], { kind: 'red' }>['why']

/**
 * The wait of a PR whose red head fails process checks only, or null when a Fix could help: the red facts are `checks` alone (a conflict, a stuck status or a requested change still needs a
 * Fix), the snapshot read at least one failing check, and every failing name is in `skip` (any letter case).
 */
export function processWaitOf(pr: Pick<PrSnapshot, 'failingChecks' | 'requestedReviewers'>, why: RedWhy, skip: readonly string[]): ProcessWait | null {
  if (why.length !== 1 || why[0] !== 'checks') return null
  const names = processOnlyChecks(pr, skip)
  return names === null ? null : { who: pr.requestedReviewers?.[0] ?? ANY_REVIEWER, checks: names }
}

/**
 * The failing check names when the snapshot read at least one and every one is in `skip` (any letter case), else null. A head with this answer has no red check a Fix can repair;
 * docketship#4329 reads it on a head that also conflicts, where the Fix rebases and counts as conflict-only.
 */
export function processOnlyChecks(pr: Pick<PrSnapshot, 'failingChecks'>, skip: readonly string[]): string[] | null {
  const names = (pr.failingChecks ?? []).map((check) => check.name)
  if (names.length === 0) return null
  const listed = new Set(skip.map((name) => name.toLowerCase()))
  return names.every((name) => listed.has(name.toLowerCase())) ? names : null
}

/** docketship#4915: the check name whose repair gets one automatic Fix per head sha, in a repo whose `fix.skip_checks` leaves it out. */
const HYGIENE_CHECK = 'hygiene'

/** docketship#4915: the Fix scan's note for a hygiene-only head whose one automatic Fix ended with the head still red. `classifyFixNote` (src/core/red-card.ts) reads it back. */
export const HYGIENE_FIX_NOTE = fixNote('hygiene still red after its one automatic Fix', { kind: 'hygiene-one-fix' })

/**
 * docketship#4915: whether a red head fails `hygiene` and nothing else: the red facts are `checks` alone (a conflict, a stuck status or a requested change keeps its Fixes), the snapshot read
 * at least one failing check, and every failing name is `hygiene` (any letter case). The scan gives such a head one Fix; the retry, the escalated Fix and the base-move Fix do not run on it.
 */
export function hygieneOnlyHead(pr: Pick<PrSnapshot, 'failingChecks'>, why: RedWhy): boolean {
  return why.length === 1 && why[0] === 'checks' && processOnlyChecks(pr, [HYGIENE_CHECK]) !== null
}

/** The Fix scan's note for a process-only head. `classifyFixNote` (src/core/red-card.ts) reads it back. */
export const processWaitNote = (wait: ProcessWait): string => fixNote(`process checks wait on ${wait.who}: ${wait.checks.join(', ')}`, { kind: 'process-wait', who: wait.who, checks: [...wait.checks] })

/** The human steps for these checks, one per check: a known step names its check in parentheses, an unlisted check reads `clear <name>`. */
export function processSteps(checks: readonly string[]): string[] {
  return checks
    .map((name) => {
      const step = STEPS[name.toLowerCase()]
      return step === undefined ? `clear ${name}` : `${step} (${name})`
    })
}

/** docketship#4328: the Fix scan's note for a head whose only failing check is a `docketship/done-when` with unrunnable items and no failed one. `classifyFixNote` (src/core/red-card.ts) reads it back. */
/** `subject` is `story #N` (or `story owner/repo#N`) for a PR that closes a story, else `PR #N`. */
export const doneWhenRewriteNote = (subject: string): string => fixNote(`${subject}'s Done-when has only unrunnable items: it needs the rewrite`, { kind: 'done-when-rewrite', subject })

/** The status `docketship done-check` posts for a flux PR's `journey:` items (`postJourneysStatus`, src/done-check/done-check.ts). */
const JOURNEYS_CONTEXT = 'docketship/journeys'

/**
 * docketship#4328: whether a red head fails only on a `docketship/done-when` whose newest comment counts no failed item. A Fix thread cannot rewrite the story's Done-when, so it
 * would spend its launches. docketship#4835: a `docketship/journeys` in `error` (a journey did not run and none failed) may fail beside it; one in `failure` still needs a Fix. The red
 * facts are `checks` alone, as in {@link processWaitOf}: a conflict or a stuck status still needs a Fix.
 */
export function doneWhenUnrunnableOnlyHead(pr: Pick<PrSnapshot, 'failingChecks' | 'doneWhenUnrunnable'>, why: RedWhy): boolean {
  if (pr.doneWhenUnrunnable !== true || why.length !== 1 || why[0] !== 'checks') return false
  const failing = pr.failingChecks ?? []
  return (
    failing.some((check) => check.name === DONE_WHEN_CONTEXT) &&
    failing.every((check) => check.name === DONE_WHEN_CONTEXT || (check.name === JOURNEYS_CONTEXT && check.signature.toUpperCase() === 'ERROR'))
  )
}
