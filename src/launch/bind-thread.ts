// #313 S4 (reqts/row-lifecycle.md §3.4, §7.1): binds a thread docketship did not launch to a subject by writing an `adopted` launch
// record. The caller holds the subject's repo lock and has refreshed the row source, so `rowThread` reads fresh state.
import { subjectOf } from '../core/work.js'
import type { LaunchRecord } from '../core/model.js'
import { launchPhase, type ListedThread } from './phase.js'

const ISSUE_SUBJECT = /^(story|epic|pr):[^\s/#:]+\/[^\s/#:]+#\d+$/
const ENV_SUBJECT = /^env:[^\s/@:]+\/[^\s/@:]+@\S+$/

/** True for `story:o/r#N`, `epic:o/r#N`, `pr:o/r#N`, or `env:o/r@branch`. */
export function isSubjectKey(value: string): boolean {
  return ISSUE_SUBJECT.test(value) || ENV_SUBJECT.test(value)
}

export interface BindDeps {
  /** The bridge passes its picker.db ledger (synchronous); the hub (docketship#2229) passes the shared store's adopted set, so `adopt` may answer a promise. */
  ledger: {
    adopt(threadId: string, subjectKey: string, at: string): boolean | Promise<boolean>
    get(threadId: string): Pick<LaunchRecord, 'subjectKey'> | undefined
    latest(subjectKey: string): LaunchRecord | undefined
  }
  /** The threads the caller's T3 lists: the bridge's own T3, or the threads the hub's agent link holds. */
  t3: { shell(): Promise<{ threads: ReadonlyArray<ListedThread> }> }
  now: () => string
  /**
   * The subject's current thread id per §3.2 from the runtime's fresh row, `null` when the row has none. Absent when the bridge has no
   * row for the subject; the subject's newest launch record decides then.
   */
  rowThread?: (subject: string) => string | null
}

export type BindResult = { ok: true; bound: boolean } | { ok: false; status: 404 | 409; reason: string }

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Binds `threadId` to `subject`. `bound: false` means the thread was already bound to that subject (a repeat answers ok). 404: T3 does not
 * list the thread. 409: the thread belongs to another subject (including one that won the insert race), or `subject` already has a current thread.
 */
export async function bindThread(deps: BindDeps, threadId: string, subject: string): Promise<BindResult> {
  const shell = await deps.t3.shell()
  if (!shell.threads.some((t) => t.id === threadId)) return { ok: false, status: 404, reason: `T3 does not list thread ${threadId}` }
  const boundTo = deps.ledger.get(threadId)?.subjectKey ?? subjectOf(threadId)
  if (boundTo !== null && boundTo !== undefined) {
    if (same(boundTo, subject)) return { ok: true, bound: false }
    return { ok: false, status: 409, reason: `thread ${threadId} is already bound to ${boundTo}` }
  }
  let current: string | null
  if (deps.rowThread !== undefined) current = deps.rowThread(subject)
  else {
    const record = deps.ledger.latest(subject)
    const listed = new Map(shell.threads.map((t) => [t.id, t]))
    current = record !== undefined && launchPhase(record, listed, Date.parse(deps.now())).kind === 'starting' ? record.threadId : null
  }
  if (current !== null) return { ok: false, status: 409, reason: `${subject} already has the current thread ${current}` }
  if (!(await deps.ledger.adopt(threadId, subject, deps.now()))) {
    // The insert lost a race: another request bound the thread between the check above and this write. Its record decides.
    const holder = deps.ledger.get(threadId)?.subjectKey
    if (holder !== undefined && same(holder, subject)) return { ok: true, bound: false }
    return { ok: false, status: 409, reason: `thread ${threadId} is already bound to ${holder ?? 'another subject'}` }
  }
  return { ok: true, bound: true }
}
