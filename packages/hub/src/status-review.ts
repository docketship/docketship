// docketship#303: the optional daily status review. While the owner's setting is on, the hub keeps one `RowDeadlines` key, `status-review`, armed at the next due instant (the setting's UTC time of day).
// When it fires, the hub claims `effect:status-review:report:<dueAt>` in the shared store, so two hubs write one report per day. Under the claim it reads the held state, runs `reviewStalls` and writes
// one `status-review` record whose key is the due instant and whose value is JSON: `report` with the stalls, or `skipped` with the error. A collect that fails retries 5 minutes on, at most 3 times.
// A hub that was down across several instants reports for the newest one only. The review files nothing on GitHub; the record is what the `status-review` service reads back.
// docketship#317: a repair kind the owner turned on is made here, one case at a time, through the hub's heal path (`heal.ts`): the hub holds the class that sends it, the thread, the row and the PR are read
// again right before the send (a case that changed is skipped), and the report names each action and its result. A run settles at most 25 threads (`planRepairs`); the rest read `left` for the next run.
import { HEAL_INVARIANTS } from '../../../src/core/heal.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { latestDue, nextDue } from '../../../src/core/recurring.ts'
import { reviewStalls, STATUS_REVIEW_RULE, statusReviewCron, type ReviewStall, type StatusReviewInput, type StatusReviewRepairKind, type StatusReviewSetting } from '../../../src/core/status-review.ts'
import { planRepairs, REPAIRS_PER_RUN, type PlannedRepair } from '../../../src/core/status-review-repairs.ts'
import type { EffectClaims } from '../../../src/state/effect-claims.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { HubHeal } from './heal.ts'
import type { RowDeadlines } from './row-deadlines.ts'

const RETRY_MS = 5 * 60_000
/** A failed collect is tried again this many times after the first attempt. */
const MAX_RETRIES = 3

/** The heal invariant, and the settle rule the agent is told, of each repair kind. */
const INVARIANT_OF: Readonly<Record<StatusReviewRepairKind, string>> = {
  settleFinished: 'status-review-settle-finished',
  settleReplaced: 'status-review-settle-replaced',
  restartReview: 'status-review-restart-review',
}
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
  /** The hub's one repair path (`heal.ts`): a 24 h cap per subject and cause, and the `heal:<invariant>` record written before the repair. */
  heal: Pick<HubHeal, 'run'>
  /** True while this hub holds the automation class that sends the repair: `settle` for a thread settle, `launch` for a review start. */
  holds(automationClass: 'settle' | 'launch'): Promise<boolean>
  /** Reads the thread, the row and the PR of the stall again; true when the stall still holds. */
  recheck(stall: ReviewStall): Promise<boolean>
  /** Settles the thread, under the settle rule the agent checks (`settle-closed` refuses a thread the owner opened within a day). Throws when the agent refuses. */
  settle(threadId: string, rule: 'settle-closed' | 'settle-superseded'): Promise<void>
  /** Starts a review on the PR's current head, as the row's Review press does. Throws when the row does not offer it. */
  review(prKey: string): Promise<void>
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
  /** docketship#317: the repairs. Absent: the review lists and repairs nothing, whatever the setting says. */
  repairs?: StatusReviewRepairHooks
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
  async function send(hooks: StatusReviewRepairHooks, { repair, stall }: PlannedRepair<ReviewStall>): Promise<RepairResult> {
    const base = { repair, subject: stall.subject, ...(stall.threadId === undefined ? {} : { threadId: stall.threadId }) }
    const cls = repair === 'restartReview' ? 'launch' : 'settle'
    try {
      if (!(await hooks.holds(cls))) return { ...base, result: 'skipped', detail: `this hub does not hold the ${cls} class, so it sent nothing` }
      if (!(await hooks.recheck(stall))) return { ...base, result: 'skipped', detail: 'the thread, the row or the PR changed since the report, so it sent nothing' }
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

  /** The repairs of the kinds the owner turned on, one at a time, then the settles the cap left. */
  async function repairAll(hooks: StatusReviewRepairHooks, stalls: readonly ReviewStall[]): Promise<RepairResult[]> {
    const plan = planRepairs(stalls, (await options.setting()).repairs)
    const results: RepairResult[] = []
    for (const planned of plan.run) results.push(await send(hooks, planned))
    for (const { repair, stall } of plan.left) results.push({ repair, subject: stall.subject, ...(stall.threadId === undefined ? {} : { threadId: stall.threadId }), result: 'left', detail: `left for the next run: a run settles at most ${REPAIRS_PER_RUN} threads` })
    return results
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
        const repairs = options.repairs === undefined ? [] : await repairAll(options.repairs, stalls)
        await write(dueAt, { kind: 'report', stalls, repairs })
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
