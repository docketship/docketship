// docketship#303: the optional daily status review. While the owner's setting is on, the hub keeps one `RowDeadlines` key, `status-review`, armed at the next due instant (the setting's UTC time of day).
// When it fires, the hub claims `effect:status-review:report:<dueAt>` in the shared store, so two hubs write one report per day. Under the claim it reads the held state, runs `reviewStalls` and writes
// one `status-review` record whose key is the due instant and whose value is JSON: `report` with the stalls, or `skipped` with the error. A collect that fails retries 5 minutes on, at most 3 times.
// A hub that was down across several instants reports for the newest one only. The review files nothing on GitHub and repairs nothing; the record is what the `status-review` service reads back.
import type { AutomationRecord } from '../../../src/core/model.ts'
import { latestDue, nextDue } from '../../../src/core/recurring.ts'
import { reviewStalls, STATUS_REVIEW_RULE, statusReviewCron, type StatusReviewInput, type StatusReviewSetting } from '../../../src/core/status-review.ts'
import type { EffectClaims } from '../../../src/state/effect-claims.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import type { RowDeadlines } from './row-deadlines.ts'

const RETRY_MS = 5 * 60_000
/** A failed collect is tried again this many times after the first attempt. */
const MAX_RETRIES = 3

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
        await write(dueAt, { kind: 'report', stalls })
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
