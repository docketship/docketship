import type { LaneBatch, LaneView } from '../../core/merge-lane-card.js'

// docketship#5082 (reqts/v2-subpages.md, Merge lane): the figures the /v2 Merge lane page prints, folded from the hub's `LaneView`s. Pure: `now` is an argument.

const MIN = 60_000

export interface LaneSummary {
  /** PRs in batches that are past forming (testing, green, landing, bisecting). */
  testingPrs: number
  testingBatches: number
  lanes: number
  pausedLanes: number
  /** PRs in the batches of the paused lanes. */
  waitingPrs: number
  /** PRs in batches still forming, and how many such batches. */
  formingPrs: number
  formingBatches: number
}

const isForming = (batch: LaneBatch): boolean => batch.state === 'forming'

export function laneSummary(lanes: readonly LaneView[]): LaneSummary {
  const running = lanes.flatMap((lane) => lane.batches.filter((batch) => !isForming(batch)))
  const forming = lanes.flatMap((lane) => lane.batches.filter(isForming))
  const paused = lanes.filter((lane) => lane.paused !== null)
  return {
    testingPrs: running.reduce((sum, batch) => sum + batch.prs.length, 0),
    testingBatches: running.length,
    lanes: lanes.length,
    pausedLanes: paused.length,
    waitingPrs: paused.reduce((sum, lane) => sum + lane.batches.reduce((n, batch) => n + batch.prs.length, 0), 0),
    formingPrs: forming.reduce((sum, batch) => sum + batch.prs.length, 0),
    formingBatches: forming.length,
  }
}

/** One required check's segment in the bar. */
export type CheckSegment = 'passed' | 'running' | 'queued' | 'failed'

export interface CheckProgress {
  segments: CheckSegment[]
  passed: number
  total: number
  /** The first check that is running, for the `· test-app running` words; null when none is. */
  running: string | null
  /** The `title` of the `6 OF 9` figure. */
  detail: string
  /** How many checks failed; the page prints it beside the `6 OF 9` figure. */
  failed: number
  /** The bar's text for assistive technology: `6 of 9 checks passed, 1 failed`. */
  valueText: string
}

export function checkProgress(checks: LaneBatch['checks']): CheckProgress {
  const passed = checks.filter((c) => c.state === 'passed').length
  const running = checks.filter((c) => c.state === 'running')
  const queued = checks.filter((c) => c.state === 'queued').length
  const failed = checks.filter((c) => c.state === 'failed')
  const parts = [
    running.length === 0 ? null : `${running.map((c) => c.name).join(', ')} ${running.length === 1 ? 'is' : 'are'} still running`,
    queued === 0 ? null : `${queued} ${queued === 1 ? 'has' : 'have'} not started`,
    failed.length === 0 ? null : `${failed.map((c) => c.name).join(', ')} failed`,
  ].filter((p): p is string => p !== null)
  return {
    segments: checks.map((c) => c.state),
    passed,
    total: checks.length,
    running: running[0]?.name ?? null,
    detail: `${passed} of ${checks.length} checks passed${parts.length === 0 ? '.' : `. ${parts.join('; ')}.`}`,
    failed: failed.length,
    valueText: `${passed} of ${checks.length} checks passed${failed.length === 0 ? '' : `, ${failed.length} failed`}`,
  }
}

/** What follows a deadline: `· 11 min left`, `· due now` at the minute, or `· overdue 10 min` once it passed (whole minutes, rounded up). */
export function deadlineText(deadline: string, now: Date): string {
  const diff = new Date(deadline).getTime() - now.getTime()
  if (diff > 0) return `· ${Math.ceil(diff / MIN)} min left`
  if (diff === 0) return '· due now'
  return `· overdue ${Math.ceil(-diff / MIN)} min`
}

/** The GitHub page of a batch's candidate branch. */
export const candidateUrl = (repo: string, branch: string): string => `https://github.com/${repo}/tree/${branch}`

/** The tone of a batch's state tag, in the mockup's colors: testing amber, a bisect red, a green or landing batch green, a forming one faint. */
export type StateTone = 'amber' | 'red' | 'green' | 'faint'

export const STATE_TONE: Record<LaneBatch['state'], StateTone> = { testing: 'amber', bisecting: 'red', green: 'green', landing: 'green', forming: 'faint' }

/** The `title` of a batch's state pill. */
export function stateTitle(batch: LaneBatch, formWindowMs: number): string {
  switch (batch.state) {
    case 'forming':
      return `The PRs wait for a batch; the forming window is ${Math.round(formWindowMs / MIN)} min.`
    case 'bisecting':
      return 'The combined checks failed; the lane is finding the PR that broke them.'
    case 'green':
      return 'The combined checks passed on the candidate; the batch waits for the lane to land its PRs.'
    case 'landing':
      return 'The combined checks passed; the lane is merging the PRs one at a time, in order.'
    case 'testing':
      return 'The combined checks are running on the candidate branch.'
  }
}

export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
