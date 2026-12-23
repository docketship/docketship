// docketship#303: the daily status review's setting. No imports: the Settings page bundles this file for the browser and the hub reads the same rules.
/** The shared-prefs key the Settings card writes the review's setting under (a `settings:` key, so only the `status-review` service writes it). */
export const STATUS_REVIEW_KEY = 'settings:status-review'

/**
 * The repairs the review makes on every run. `settleFinished`: settle a thread whose subject closed or merged. `settleReplaced`: settle a thread a newer one replaced. `restartReview`: start a review on the
 * current head of a PR whose newest review names an older head. `retryStart`: press Retry on a row whose launch failed.
 */
export type StatusReviewRepairKind = 'settleFinished' | 'settleReplaced' | 'restartReview' | 'retryStart'

/** The owner's setting: whether the review runs and the UTC time of day it runs at (`HH:MM`). A stored `repairs` from an earlier build is ignored. */
export interface StatusReviewSetting {
  enabled: boolean
  time: string
}

/** Off by default; 09:00 UTC when the owner turns it on without picking a time. */
export const DEFAULT_STATUS_REVIEW: StatusReviewSetting = { enabled: false, time: '09:00' }

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

/** The problem with a time of day, or null for a valid `HH:MM` (24-hour, UTC). */
export function statusReviewTimeProblem(time: string): string | null {
  return TIME.test(time) ? null : 'Enter a time as HH:MM, 00:00 to 23:59 (UTC).'
}

/** The stored setting; absent, malformed or out-of-range text reads as the default. */
export function readStatusReviewSetting(text: string | undefined): StatusReviewSetting {
  if (text === undefined) return DEFAULT_STATUS_REVIEW
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return DEFAULT_STATUS_REVIEW
    const { enabled, time } = parsed as { enabled?: unknown; time?: unknown }
    return {
      enabled: enabled === true,
      time: typeof time === 'string' && statusReviewTimeProblem(time) === null ? time : DEFAULT_STATUS_REVIEW.time,
    }
  } catch {
    return DEFAULT_STATUS_REVIEW
  }
}

/** The five-field cron (UTC) that fires once a day at `setting.time`. */
export function statusReviewCron(setting: StatusReviewSetting): string {
  const [hour = '9', minute = '0'] = setting.time.split(':')
  return `${Number(minute)} ${Number(hour)} * * *`
}
