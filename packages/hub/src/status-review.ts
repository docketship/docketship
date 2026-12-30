// docketship#303: the optional daily status review. While the owner's setting is on, the hub keeps one `RowDeadlines` key, `status-review`, armed at the next due instant (the setting's UTC time of day).
// When it fires, the hub claims `effect:status-review:report:<dueAt>` in the shared store, so two hubs write one report per day. Under the claim it reads the held state, runs `reviewStalls` and writes
// one `status-review` record whose key is the due instant and whose value is JSON: `report` with the stalls, or `skipped` with the error. A collect that fails retries 5 minutes on, at most 3 times.
// A hub that was down across several instants reports for the newest one only. The record is what the `status-review` service reads back.
// docketship#317: each repair is made here, one case at a time, through the hub's heal path (`heal.ts`): the hub holds the class that sends it, the thread, the row and the PR are read
// again right before the send (a case that changed is skipped), and the report names each action and its result. A run settles at most 25 threads (`planRepairs`); the rest read `left` for the next run.
// The review asks the owner nothing by itself. A launch that fails again, a ready story autostart never starts and a PR row that disagrees with GitHub each write a `heal:<invariant>` record stamped with the due
// instant, and `heal.escalate` files one docketship story once three subjects break in a night or one subject breaks on two nights (`escalationDue`). A story autostart cannot take without a label becomes the
// `needs-approval` list the Needs-you card reads.
// docketship#405: with an `evals` hook the run ends by scoring `evals/` (`nightly-evals.ts`); the report holds each case's score next to the last scored night's, or a night with no score and its reason.
import { Conflict } from '@feathersjs/errors'
import { HEAL_INVARIANTS, HEAL_WINDOW_DAYS, healRecord, healRule, storyRule } from '../../../src/core/heal.ts'
import type { EvalNightReport } from '../../../src/core/eval-scores.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { latestDue, nextDue } from '../../../src/core/recurring.ts'
import { reviewStalls, STATUS_REVIEW_RULE, statusReviewCron, type ReviewStall, type StatusReviewInput, type StatusReviewRepairKind, type StatusReviewSetting } from '../../../src/core/status-review.ts'
import { planRepairs, REPAIRS_PER_RUN, RETRIES_PER_RUN, type PlannedRepair } from '../../../src/core/status-review-repairs.ts'
import type { EffectClaims } from '../../../src/state/effect-claims.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { HubHeal } from './heal.ts'
import type { RowDeadlines } from './row-deadlines.ts'

const RETRY_MS = 5 * 60_000
/** A failed collect is tried again this many times after the first attempt. */
const MAX_RETRIES = 3

/** The heal invariant, and the settle rule the agent is told, of each repair kind. */
const INVARIANT_OF: Readonly<Record<Exclude<StatusReviewRepairKind, 'retryStart'>, string>> = {
  settleFinished: 'status-review-settle-finished',
  settleReplaced: 'status-review-settle-replaced',
  restartReview: 'status-review-restart-review',
}
/** The heal invariant of a nightly Retry press. The record says the subject was retried, so a launch that failed again by the next night counts against it. */
const RETRY_INVARIANT = 'status-review-retry-start'
/** The stall kinds the hub cannot repair and the owner cannot answer: a defect in docketship, which goes to a story when it repeats. */
const DEFECT_OF: Readonly<Partial<Record<ReviewStall['kind'], string>>> = { 'ready-no-thread': 'ready-not-started', 'checks-disagree': 'checks-disagree' }
const SETTLE_RULE_OF = { settleFinished: 'settle-closed', settleReplaced: 'settle-superseded' } as const

/** How one repair of a run ended, as the report names it. */
interface RepairResult {
  repair: StatusReviewRepairKind
  subject: string
  threadId?: string
  result: 'repaired' | 'skipped' | 'failed' | 'capped' | 'left'
  detail: string
}

/** What the runner sends. Each hook reads the hub's held state or sends the verb a person's press would; the runner adds the heal record, the cap and the report. */
interface StatusReviewRepairHooks {
  /** The hub's one repair path (`heal.ts`): a 24 h cap per subject and cause, the `heal:<invariant>` record written before the repair, and the story a repeated defect files. */
  heal: Pick<HubHeal, 'run' | 'escalate' | 'log' | 'all'>
  /** True while this hub holds the automation class that sends the repair: `settle` for a thread settle, `launch` for a review start. */
  holds(automationClass: 'settle' | 'launch'): Promise<boolean>
  /** Reads the thread, the row and the PR of the stall again; true when the stall still holds. */
  recheck(stall: ReviewStall): Promise<boolean>
  /** Settles the thread, under the settle rule the agent checks (`settle-closed` refuses a thread the owner opened within a day). Throws when the agent refuses. */
  settle(threadId: string, rule: 'settle-closed' | 'settle-superseded'): Promise<void>
  /** Starts a review on the PR's current head, as the row's Review press does. Throws when the row does not offer it. */
  review(prKey: string): Promise<void>
  /** Presses Retry on a row whose launch failed. Throws when the launch fails again. */
  retry(key: string): Promise<void>
}

/** A defect of this run: what broke, on which subject, and the cause its heal record is keyed on. */
interface Defect {
  invariant: string
  subject: string
  cause: string
}

export interface StatusReviewOptions {
  deadlines: RowDeadlines
  /** The effect claims the github class uses; two hubs over one store write one report per due instant. */
  claims: Pick<EffectClaims, 'run'>
  /** The owner's setting, read from the shared prefs each time the review syncs or fires. */
  setting: () => Promise<StatusReviewSetting>
  /** The `status-review` records, from the maintained index. */
  recordsOf: (subject: string) => readonly AutomationRecord[]
  record: (record: AutomationRecord, commandId: string) => Promise<void>
  /** The held issues, PRs and rows of every registered repo. It throws when a read fails. */
  collect: () => Promise<StatusReviewInput>
  /** docketship#317: the repairs. Absent: the review lists stalls and repairs nothing. */
  repairs?: StatusReviewRepairHooks
  /** docketship#407: measures the audit scores of every registry repo. It runs once per due instant, under the report's claim and after the report is written, so a throw is warned and the report stands. Absent: no score is measured.
   * docketship#408: `evals` is the night's eval report, which the `eval-pass` score reads; absent when the review ran no evals. */
  measure?: (night: { evals: EvalNightReport | undefined }) => Promise<void>
  /** docketship#405: scores the eval cases once per due instant, under the report's claim. Absent: the report carries no `evals` field. */
  evals?: { night(dueAt: string): Promise<EvalNightReport> }
  now: () => number
  newId: () => string
  warn?: (message: string) => void
}

export interface StatusReview {
  /** Makes the deadline match the setting: cancels it when the review is off, arms it when the review is on, re-arms it when the time changed. Call it on hub start and after Settings saves. */
  sync(): Promise<void>
  /** Resolves when every report a deadline started has been written. */
  settled(): Promise<void>
}

export function createStatusReview(options: StatusReviewOptions): StatusReview {
  const warn = options.warn ?? (() => undefined)
  const running = new Set<Promise<void>>()
  /** The cron the live deadline was armed with; null while the review is off. */
  let armed: string | null = null

  /** Makes one planned repair. A case that changed, a class this hub does not hold, a capped subject and a refused send each end as a result, never as a throw. */
  async function send(hooks: StatusReviewRepairHooks, dueAt: string, { repair, stall }: PlannedRepair<ReviewStall>): Promise<RepairResult> {
    const base = { repair, subject: stall.subject, ...(stall.threadId === undefined ? {} : { threadId: stall.threadId }) }
    const cls = repair === 'restartReview' || repair === 'retryStart' ? 'launch' : 'settle'
    try {
      if (!(await hooks.holds(cls))) return { ...base, result: 'skipped', detail: `this hub does not hold the ${cls} class, so it sent nothing` }
      if (!(await hooks.recheck(stall))) return { ...base, result: 'skipped', detail: 'the thread, the row or the PR changed since the report, so it sent nothing' }
      if (repair === 'retryStart') {
        // Stamped with the due instant, so two nights are a full day apart however long each run took to reach this row.
        await options.record(healRecord({ subject: stall.subject, invariant: RETRY_INVARIANT, cause: stall.failure ?? '', reversal: HEAL_INVARIANTS[RETRY_INVARIANT]?.reversal ?? '', at: dueAt }), options.newId())
        try {
          await hooks.retry(stall.subject)
        } catch (error) {
          // The row no longer offers Retry (it started, closed or queued meanwhile), so nothing failed.
          if (error instanceof Conflict) return { ...base, result: 'skipped', detail: errorMessage(error) }
          throw error
        }
        return { ...base, result: 'repaired', detail: 'retried the start' }
      }
      const invariant = INVARIANT_OF[repair]
      const cause = repair === 'restartReview' ? stall.headSha : stall.threadId
      if (cause === undefined) return { ...base, result: 'skipped', detail: 'the stall names no thread or head to repair' }
      let failure: unknown
      const outcome = await hooks.heal.run({ subject: stall.subject, invariant, cause, reversal: HEAL_INVARIANTS[invariant]?.reversal ?? '', perCause: true, story: false }, async () => {
        try {
          if (repair === 'restartReview') await hooks.review(stall.subject)
          else await hooks.settle(cause, SETTLE_RULE_OF[repair])
        } catch (error) {
          failure = error
          throw error
        }
      })
      if (outcome === 'capped') return { ...base, result: 'capped', detail: 'this subject had the same repair in the last 24 hours, so it sent nothing' }
      if (outcome === 'failed') return { ...base, result: 'failed', detail: errorMessage(failure) }
      return { ...base, result: 'repaired', detail: repair === 'restartReview' ? `started a review on ${stall.headSha?.slice(0, 7)}` : `settled thread ${stall.threadId}` }
    } catch (error) {
      return { ...base, result: 'failed', detail: errorMessage(error) }
    }
  }

  /** Every planned repair, one at a time, then the ones a cap left. */
  async function repairAll(hooks: StatusReviewRepairHooks, dueAt: string, stalls: readonly ReviewStall[]): Promise<RepairResult[]> {
    const plan = planRepairs(stalls)
    const results: RepairResult[] = []
    for (const planned of plan.run) results.push(await send(hooks, dueAt, planned))
    for (const { repair, stall } of plan.left) {
      const cap = repair === 'retryStart' ? `retries at most ${RETRIES_PER_RUN} starts` : `settles at most ${REPAIRS_PER_RUN} threads`
      results.push({ repair, subject: stall.subject, ...(stall.threadId === undefined ? {} : { threadId: stall.threadId }), result: 'left', detail: `left for the next run: a run ${cap}` })
    }
    return results
  }

  /** The defects of this run: a start that failed again tonight or after an earlier night's Retry, and each stall of a {@link DEFECT_OF} kind. */
  function defectsOf(hooks: StatusReviewRepairHooks, dueAt: string, stalls: readonly ReviewStall[], repairs: readonly RepairResult[]): Defect[] {
    const since = Date.parse(dueAt) - HEAL_WINDOW_DAYS * 24 * 60 * 60_000
    const retried = new Set(hooks.heal.all().filter((r) => r.rule === healRule(RETRY_INVARIANT) && r.at < dueAt && Date.parse(r.at) >= since).map((r) => r.threadId))
    const failed = new Map(repairs.filter((r) => r.repair === 'retryStart' && r.result === 'failed').map((r) => [r.subject, r.detail]))
    return stalls.flatMap((stall): Defect[] => {
      if (stall.kind === 'start-failed') {
        const error = failed.get(stall.subject)
        if (error === undefined && !retried.has(stall.subject)) return []
        const invariant = `start-failed-${stall.failure ?? 'unknown'}`
        hooks.heal.log(invariant, `${stall.subject}: ${error ?? 'failed again after an earlier retry'}`)
        return [{ invariant, subject: stall.subject, cause: stall.failure ?? '' }]
      }
      const invariant = DEFECT_OF[stall.kind]
      return invariant === undefined ? [] : [{ invariant, subject: stall.subject, cause: stall.detail }]
    })
  }

  /** Records each defect, then lets the heal path file (or comment on) one story per invariant. Returns the URLs of the stories filed tonight. */
  async function fileDefects(hooks: StatusReviewRepairHooks, dueAt: string, defects: readonly Defect[]): Promise<string[]> {
    if (defects.length === 0 || !(await hooks.holds('launch'))) return []
    const last = new Map<string, Defect & { commandId: string }>()
    for (const defect of defects) {
      const commandId = options.newId()
      await options.record(healRecord({ ...defect, at: dueAt }), commandId)
      last.set(defect.invariant, { ...defect, commandId })
    }
    const before = new Set(hooks.heal.all().filter((r) => r.key !== null).map((r) => `${r.rule} ${r.key}`))
    const urls: string[] = []
    for (const defect of last.values()) {
      await hooks.heal.escalate({ ...defect, at: dueAt })
      const rule = storyRule(defect.invariant)
      for (const r of hooks.heal.all()) if (r.rule === rule && r.key !== null && r.key.startsWith('https://') && !before.has(`${rule} ${r.key}`) && !urls.includes(r.key)) urls.push(r.key)
    }
    return urls
  }

  /** The eval night of one due instant. A hook that throws is a night with no score, so the stalls and repairs of the run still reach the report. */
  async function evalNight(hook: NonNullable<StatusReviewOptions['evals']>, dueAt: string): Promise<EvalNightReport> {
    try {
      return await hook.night(dueAt)
    } catch (error) {
      return { kind: 'no-score', reason: `the eval run failed: ${errorMessage(error)}` }
    }
  }

  const write = (dueAt: string, detail: object): Promise<void> =>
    options.record({ threadId: STATUS_REVIEW_RULE, rule: STATUS_REVIEW_RULE, key: dueAt, value: JSON.stringify(detail), at: new Date(options.now()).toISOString() }, options.newId())
  const recorded = (dueAt: string): boolean => options.recordsOf(STATUS_REVIEW_RULE).some((r) => r.rule === STATUS_REVIEW_RULE && r.key === dueAt)
  const lastRecorded = (): Date | null => {
    const times = options.recordsOf(STATUS_REVIEW_RULE).filter((r) => r.rule === STATUS_REVIEW_RULE && r.key !== null).map((r) => Date.parse(r.key ?? '')).filter((t) => !Number.isNaN(t))
    return times.length === 0 ? null : new Date(Math.max(...times))
  }

  const arm = (cron: string, due: Date): void => options.deadlines.set(STATUS_REVIEW_RULE, due.getTime(), () => start(cron, due, 0))
  const followOn = (cron: string, due: Date): void => {
    if (armed === cron) arm(cron, nextDue(cron, due))
  }

  function retryOrGiveUp(cron: string, due: Date, attempt: number, reason: string): Promise<void> {
    if (attempt < MAX_RETRIES) {
      if (armed === cron) options.deadlines.set(STATUS_REVIEW_RULE, options.now() + RETRY_MS, () => start(cron, due, attempt + 1))
      return Promise.resolve()
    }
    warn(`hub status-review: the report for ${due.toISOString()} was not written after ${MAX_RETRIES} retries: ${reason}`)
    return write(due.toISOString(), { kind: 'skipped', error: reason }).then(() => followOn(cron, due))
  }

  async function fire(cron: string, due: Date, attempt: number): Promise<void> {
    // The owner may have turned the review off or moved its time since the deadline was armed; sync re-arms, this firing writes nothing.
    if (armed !== cron || !(await options.setting()).enabled) return
    const dueAt = due.toISOString()
    if (recorded(dueAt)) return followOn(cron, due)
    let outcome: Awaited<ReturnType<EffectClaims['run']>>
    try {
      outcome = await options.claims.run({ subject: STATUS_REVIEW_RULE, kind: 'report', instance: dueAt }, async () => {
        const stalls = reviewStalls(await options.collect())
        const repairs = options.repairs === undefined ? [] : await repairAll(options.repairs, dueAt, stalls)
        const stories = options.repairs === undefined ? [] : await fileDefects(options.repairs, dueAt, defectsOf(options.repairs, dueAt, stalls, repairs))
        const evals = options.evals === undefined ? undefined : await evalNight(options.evals, dueAt)
        await write(dueAt, { kind: 'report', stalls, repairs, stories, ...(evals === undefined ? {} : { evals }) })
        await options.measure?.({ evals }).catch((error: unknown) => warn(`hub status-review: the audit scores for ${dueAt} were not measured: ${errorMessage(error)}`))
      })
    } catch (error) {
      return retryOrGiveUp(cron, due, attempt, errorMessage(error))
    }
    // Another hub holds the claim and writes this instant; this hub only arms the next one.
    if (!outcome.ran && outcome.reason === 'store-down') return retryOrGiveUp(cron, due, attempt, outcome.detail)
    return followOn(cron, due)
  }

  function start(cron: string, due: Date, attempt: number): void {
    const run = fire(cron, due, attempt).catch((error: unknown) => warn(`hub status-review: failed: ${errorMessage(error)}`))
    running.add(run)
    const release = (): void => void running.delete(run)
    void run.then(release, release)
  }

  return {
    async sync() {
      const setting = await options.setting()
      if (!setting.enabled) {
        armed = null
        options.deadlines.cancel(STATUS_REVIEW_RULE)
        return
      }
      const cron = statusReviewCron(setting)
      if (armed === cron && options.deadlines.has(STATUS_REVIEW_RULE)) return
      armed = cron
      // The instants after the newest record, or after now when there is none: turning the review on at noon does not report for this morning.
      const after = lastRecorded() ?? new Date(options.now())
      arm(cron, latestDue(cron, after, new Date(options.now())) ?? nextDue(cron, after))
    },
    async settled() {
      while (running.size > 0) await Promise.allSettled([...running])
    },
  }
}
