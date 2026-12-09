// docketship#3915 change 8: the row log's `automation` layer. Every automation record the hub writes (`serve.ts` builds each writer through `journaledAutomation`) also leaves one attempt in the
// row's log, as the bridge's `onAttempt` did before #2368 deleted it. A `pending` record is the intent to send and logs nothing; the `mark` that settles it logs the outcome.
import type { AutomationRecord, SubjectKey } from '../../../src/core/model.ts'
import type { AutomationAttempt } from './rows/row-log.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'

export interface RowLoggedAutomationDeps {
  /** The hub's row writes; absent (a hub without `--allow-commands`) logs nothing. */
  writes: { recordAutomation(subject: SubjectKey, attempt: AutomationAttempt, at?: string): void } | undefined
  /** The story, PR or epic key a thread is bound to, or undefined when none is known. */
  subjectOf(threadId: string): string | undefined
}

const SUBJECT_KEY = /^(story|epic|pr|hand):./
const DETAIL_MAX = 200

/** The attempt a record stands for: `failed` when a rule recorded a failed launch, `skipped` when the send was dropped, else `sent`. */
function attemptOf(record: AutomationRecord, status: AutomationRecord['status']): AutomationAttempt {
  const failed = record.value !== null && /^failed\b/.test(record.value)
  const parts = [record.key === null ? '' : `key ${record.key}`, record.value === null ? '' : `value ${record.value}`, status === undefined ? '' : `status ${status}`].filter((part) => part !== '')
  const detail = parts.join(', ')
  return { rule: record.rule, outcome: failed ? 'failed' : status === 'dropped' ? 'skipped' : 'sent', detail: detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail }
}

export function rowLoggedAutomation(inner: AutomationWriter, deps: RowLoggedAutomationDeps): AutomationWriter {
  const log = (record: AutomationRecord, status: AutomationRecord['status']): void => {
    if (deps.writes === undefined || status === 'pending') return
    const subject = SUBJECT_KEY.test(record.threadId) ? record.threadId : deps.subjectOf(record.threadId)
    if (subject === undefined || !SUBJECT_KEY.test(subject)) return
    deps.writes.recordAutomation(subject as SubjectKey, attemptOf(record, status), record.at)
  }
  return {
    ...(inner.pending === undefined ? {} : { pending: () => inner.pending!() }),
    async record(id, record) {
      await inner.record(id, record)
      log(record, record.status)
    },
    async mark(id, status, record) {
      await inner.mark(id, status, record)
      if (record !== undefined) log(record, status)
    },
  }
}
