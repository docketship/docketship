import { fixNote, fixNoteText, type FixFaultCause } from '../../packages/contracts/src/index.ts'
import { fixEndedNote } from '../core/fix-ended-note.js'
import type { AutomationRecord, Ending, SubjectKey, ThreadFacts } from '../core/model.js'
import { activeRun, classifyEnding, subjectOf } from '../core/work.js'

/** docketship#1912: the longest quoted fragment (a question, an error) a row note carries. */
const QUOTE_MAX = 120

const NOT_LISTED_NOTE = fixNote('Fix thread is not listed in T3', { kind: 'launch-fault', note: 'Fix thread is not listed in T3', cause: 'not-listed' })

/** REGEX-262: a note for a Fix that ended with no push, which `classifyFixNote` (src/core/red-card.ts) reads as `no-push`. */
const noPushNote = (text: string): string => fixNote(text, { kind: 'no-push', note: text })

/** Why a Fix thread that ended `failed` did not run, from the error T3 reported. */
function faultCauseOf(error: string | null | undefined): FixFaultCause {
  const text = (error ?? '').toLowerCase()
  if (text.includes('workspace folder no longer exists')) return 'workspace-gone'
  return text.includes('could not authenticate') ? 'auth' : 'unknown'
}

function quoted(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1)}…` : flat
}

/** docketship#1912: the note for one classified Fix ending. Each branch states what the Fix thread did and quotes what it said. */
function endingNote(ending: Ending): string {
  switch (ending.kind) {
    case 'claims-done':
      return SETTLED_NOTE
    case 'question':
      return ending.parked === true ? `Fix parked a question: ${quoted(ending.text)}` : `Fix asked: ${quoted(ending.text)}`
    case 'waiting-on':
      return fixEndedNote(ending.wait, ending.text === '' ? '' : quoted(ending.text))
    case 'errored': {
      const text = `Fix thread ${ending.status}${ending.error == null ? '' : `: ${quoted(ending.error)}`}`
      return ending.status === 'failed' ? fixNote(text, { kind: 'launch-fault', note: text, cause: faultCauseOf(ending.error) }) : text
    }
    case 'question-cancelled':
      return `Fix question was cancelled: ${quoted(ending.text)}`
    case 'worktree-missing':
      return 'Fix worktree is gone'
    case 'silent':
    case 'missing':
      return 'Fix ended with no report'
  }
}

/** What the hub's no-push retry tried on a head sha, read from its `fix-rerun` and `fix-base-retry` records. */
const RERUN_FAILED_NOTE = fixNote('checks rerun failed to start', { kind: 'launch-fault', note: 'checks rerun failed to start', cause: 'rerun-not-started' })
const RERUN_NOTE = noPushNote('checks rerun once, still red')
const BASE_RETRY_NOTE = noPushNote('Fix retried on new base, no push')
const SETTLED_NOTE = noPushNote('Fix settled with no push')
const ESCALATED_NOTE = 'Escalated Fix settled with no push'
const RELAUNCH_NOTE = 'Fix relaunched, no push'

type FixOutcome = { kind: 'not-listed' } | { kind: 'running' } | { kind: 'ended'; ending: Ending }

/** docketship#3052: the Fix records (`fix`, `fix-rerun`, `fix-base-retry`, `fix-exhausted`) of one PR row, which `AutomationRecord.threadId` names. */
export type FixRecordsOf = (key: SubjectKey) => readonly AutomationRecord[]

/** The ledger's automation records as a plain list (one walk indexes them) or as the lookup of a maintained index that answers one row at a time. */
type FixAutomation = readonly AutomationRecord[] | FixRecordsOf

/** docketship#4721: a thread with its `createdAt` parsed once, so a group's sort and each lookup compare numbers. */
interface DatedThread {
  thread: ThreadFacts
  at: number
}

interface FixIndex {
  recordsOf: FixRecordsOf
  /** Each subject's threads, oldest first. */
  bySubject: ReadonlyMap<SubjectKey, readonly DatedThread[]>
}

/** What a PR row's Fix records say about one head sha: when its first `fix` was sent, whether a `fix-rerun` says the rerun did not start, and when its first `fix-base-retry` was sent. */
interface HeadFacts {
  launchedAt: number
  reran: { failed: boolean } | undefined
  baseRetriedAt: number | undefined
  /** docketship#3835: when the hub sent the relaunch of a settled Fix on this head sha (its `fix-relaunch` record), if it did. */
  relaunchedAt: number | undefined
  /** docketship#4740: when the hub sent the newest relaunch on this head sha. A head can be relaunched more than once; the row note describes the newest thread. */
  lastRelaunchedAt: number | undefined
  /** docketship#3835: when the hub sent the escalated Fix on this head sha (its `fix-escalated` record), if it did. */
  escalatedAt: number | undefined
}

/**
 * docketship#4679: when the newest `fix` was sent on a head after it first read exhausted, the one more Fix a base move earns it; negative infinity when none was. The records before it describe earlier threads.
 */
function sentAfterExhaustion(records: readonly AutomationRecord[], headSha: string): number {
  const mine = records.filter((r) => r.key === headSha)
  const exhaustedAt = Math.min(...mine.filter((r) => r.rule === 'fix-exhausted').map((r) => Date.parse(r.at)))
  return Math.max(Number.NEGATIVE_INFINITY, ...mine.filter((r) => r.rule === 'fix' && r.value?.startsWith('failed') !== true && Date.parse(r.at) > exhaustedAt).map((r) => Date.parse(r.at)))
}

/** docketship#3052: reads the head sha's facts from the records of its own PR row, never from the whole ledger. */
function headFacts(index: FixIndex, key: SubjectKey, headSha: string): HeadFacts {
  let launchedAt = Number.POSITIVE_INFINITY
  let reran: HeadFacts['reran']
  let baseRetriedAt: number | undefined
  let escalatedAt: number | undefined
  let relaunchedAt: number | undefined
  let lastRelaunchedAt: number | undefined
  const records = index.recordsOf(key)
  const since = sentAfterExhaustion(records, headSha)
  for (const r of records) {
    if (r.key !== headSha || Date.parse(r.at) < since) continue
    if (r.rule === 'fix') launchedAt = Math.min(launchedAt, Date.parse(r.at))
    else if (r.rule === 'fix-rerun') reran = { failed: (reran?.failed ?? false) || r.value === 'failed' }
    else if (r.rule === 'fix-base-retry') baseRetriedAt = Math.min(baseRetriedAt ?? Number.POSITIVE_INFINITY, Date.parse(r.at))
    else if (r.rule === 'fix-relaunch') {
      relaunchedAt = Math.min(relaunchedAt ?? Number.POSITIVE_INFINITY, Date.parse(r.at))
      lastRelaunchedAt = Math.max(lastRelaunchedAt ?? Number.NEGATIVE_INFINITY, Date.parse(r.at))
    }
    else if (r.rule === 'fix-escalated') escalatedAt = Math.min(escalatedAt ?? Number.POSITIVE_INFINITY, Date.parse(r.at))
  }
  return { launchedAt, reran, baseRetriedAt, relaunchedAt, lastRelaunchedAt, escalatedAt }
}

/** docketship#1988: groups the records of a plain list by PR row, once per snapshot. */
function recordsIndexOf(automation: readonly AutomationRecord[]): FixRecordsOf {
  const byRow = new Map<SubjectKey, AutomationRecord[]>()
  for (const r of automation) {
    if (r.rule !== 'fix' && r.rule !== 'fix-rerun' && r.rule !== 'fix-base-retry' && r.rule !== 'fix-relaunch' && r.rule !== 'fix-escalated' && r.rule !== 'fix-exhausted') continue
    const list = byRow.get(r.threadId)
    if (list === undefined) byRow.set(r.threadId, [r])
    else list.push(r)
  }
  return (key) => byRow.get(key) ?? []
}

/**
 * docketship#197: per thread facts object, its subject and its dated entry. The hub maps its held threads to a new array on each rows compute, so the index below is built again each time;
 * an unchanged thread keeps its facts object (`threadFactsOf`), so its id and `createdAt` are parsed once, not once per compute (1,089 ms of a 15 s `hub-resource` profile over 24,383 threads).
 */
const datedThreads = new WeakMap<ThreadFacts, { subject: SubjectKey | null; dated: DatedThread }>()
function datedOf(thread: ThreadFacts): { subject: SubjectKey | null; dated: DatedThread } {
  let held = datedThreads.get(thread)
  if (held === undefined) {
    held = { subject: subjectOf(thread.threadId), dated: { thread, at: Date.parse(thread.createdAt) } }
    datedThreads.set(thread, held)
  }
  return held
}

/** docketship#1988: groups the threads by subject, oldest first, once per snapshot. docketship#4721: each `createdAt` is parsed once, not in the sort's comparator. */
function threadsBySubjectOf(threads: readonly ThreadFacts[]): Map<SubjectKey, DatedThread[]> {
  const bySubject = new Map<SubjectKey, DatedThread[]>()
  for (const thread of threads) {
    const { subject, dated } = datedOf(thread)
    if (subject === null) continue
    const list = bySubject.get(subject)
    if (list === undefined) bySubject.set(subject, [dated])
    else list.push(dated)
  }
  for (const list of bySubject.values()) list.sort((a, b) => a.at - b.at)
  return bySubject
}

/**
 * docketship#2787: the index of one snapshot, built once however many lookups read it. The hub's launch pass builds new lookups for each of its Fix scans over one snapshot,
 * and each built the index again. A snapshot is an array; a record or thread appended to it changes its length, and its half of the index is built again.
 * docketship#3052: a lookup function is its own index of records, so only the threads are grouped for it, and each call reads the records of one PR row.
 * docketship#4721: the thread grouping is held per thread array whatever form the records take. The hub passes a lookup function, so before this each of `fixEndings`, `fixSettledNoPush` and
 * `fixEscalation` grouped every thread again (287 ms of a 15 s `hub-resource` profile, three builds inside one `scanFixes`).
 */
const threadIndexes = new WeakMap<readonly ThreadFacts[], { length: number; bySubject: ReadonlyMap<SubjectKey, readonly DatedThread[]> }>()
const recordIndexes = new WeakMap<readonly AutomationRecord[], { length: number; recordsOf: FixRecordsOf }>()
function indexFor(threads: readonly ThreadFacts[], automation: FixAutomation): FixIndex {
  let grouped = threadIndexes.get(threads)
  if (grouped === undefined || grouped.length !== threads.length) {
    grouped = { length: threads.length, bySubject: threadsBySubjectOf(threads) }
    threadIndexes.set(threads, grouped)
  }
  if (typeof automation === 'function') return { recordsOf: automation, bySubject: grouped.bySubject }
  let records = recordIndexes.get(automation)
  if (records === undefined || records.length !== automation.length) {
    records = { length: automation.length, recordsOf: recordsIndexOf(automation) }
    recordIndexes.set(automation, records)
  }
  return { recordsOf: records.recordsOf, bySubject: grouped.bySubject }
}

/** The oldest thread named for the PR row `key` created at or after `since`, and how its run ended. */
function threadSince(index: FixIndex, key: SubjectKey, since: number): ThreadFacts | undefined {
  return index.bySubject.get(key)?.find((t) => t.at >= since)?.thread
}

function outcomeSince(index: FixIndex, key: SubjectKey, since: number): FixOutcome {
  const thread = threadSince(index, key, since)
  if (thread === undefined) return { kind: 'not-listed' }
  const run = activeRun(thread)
  if (run === null || run.status === 'running' || run.status === 'queued' || run.status === 'preparing' || run.status === 'starting') return { kind: 'running' }
  return { kind: 'ended', ending: classifyEnding(thread, run, { nudgeCapReached: false, repo: key.slice(key.indexOf(':') + 1, key.lastIndexOf('#')) }) }
}

function noteOf(outcome: FixOutcome, claimsDone: string): string {
  if (outcome.kind === 'not-listed') return NOT_LISTED_NOTE
  if (outcome.kind === 'running') return 'Fix thread has not finished its run'
  return outcome.ending.kind === 'claims-done' ? claimsDone : endingNote(outcome.ending)
}

/** docketship#3835: the row note once the escalated Fix was sent: the three attempts, each worded as its own note, and how the escalated one ended. */
function escalatedNote(index: FixIndex, key: SubjectKey, facts: HeadFacts): string {
  const retry = facts.baseRetriedAt !== undefined ? noteOf(outcomeSince(index, key, facts.baseRetriedAt), BASE_RETRY_NOTE) : noteOf(outcomeSince(index, key, facts.relaunchedAt ?? Number.POSITIVE_INFINITY), RELAUNCH_NOTE)
  const escalated = noteOf(outcomeSince(index, key, facts.escalatedAt ?? Number.POSITIVE_INFINITY), ESCALATED_NOTE)
  const text = `Fix attempts: ${fixNoteText(SETTLED_NOTE)}; ${fixNoteText(retry)}; ${fixNoteText(escalated)}`
  return fixNote(text, { kind: 'attempts-spent', note: text })
}

/** The lookups {@link fixEndings} answers for one snapshot, each by PR row and head sha. */
export interface FixEndingReads {
  note: (key: SubjectKey, headSha: string) => string
  /** The Fix ended in none of the ways it chose: no thread, a gone worktree, or no report. */
  lost: (key: SubjectKey, headSha: string) => boolean
  /** The Fix thread ended with a settle and no push (`claims-done`). */
  settled: (key: SubjectKey, headSha: string) => boolean
  /** The Fix thread ended `WAITING ON james` or `WAITING ON merge` with text that names a merge hold. */
  waitedOnMergeHold: (key: SubjectKey, headSha: string) => boolean
  /** docketship#4324: the Fix thread ended `WAITING ON checks` (a background task of its own). Once the row is idle, no wake is left to restart it. */
  waitedOnChecks: (key: SubjectKey, headSha: string) => boolean
  /**
   * docketship#4679: how the newest Fix thread sent on the head stands. The reads above start at the head's first `fix` record; a relaunch, a base-move retry and an escalated Fix send later threads.
   * `settled`: it ended with a settle and no push. `lost`: infrastructure lost it. `own`: it is running, or ended in a way it chose or an error (a question, a wait, a cancel).
   */
  newest: (key: SubjectKey, headSha: string) => 'settled' | 'lost' | 'own'
  /** docketship#3260: the Fix thread's run reads `cancelled`: the thread and run, so a caller can ask whether a docketship Stop requested that cancel. Null for any other ending. */
  cancelledRun: (key: SubjectKey, headSha: string) => { threadId: string; runId: string | null } | null
}

/** The Fix thread's wait text names a merge hold (`merge hold auth / migration`, `merge_hold`). */
const MERGE_HOLD_TEXT = /merge[\s_-]*hold/i

/**
 * docketship#1912: how the Fix thread launched on `headSha` of the PR row `key` ended, as a note for the row, and whether the Fix was lost to infrastructure.
 * The tick writes the `fix` record before it launches, so the Fix thread is the oldest thread named for this PR row (by its `dk.` id) created at or after that record.
 * A thread T3 does not list reads {@link NOT_LISTED_NOTE}; a thread whose run has not finished reads as running.
 *
 * docketship#1988: returns the lookups for one snapshot. The first call groups the threads by subject and the `fix` records by row and head sha, once,
 * so each later call reads one subject's threads; a filter over every thread per red PR row held the bridge's main thread for about 1 s per rows build.
 *
 * The hub's no-push retry (`fix-retry.ts`) adds two notes. A head with a `fix-rerun` record reads `checks rerun once, still red` (or `checks rerun failed to start`).
 * A head with a `fix-base-retry` record reads the ending of the Fix thread launched after that record, with `Fix settled with no push` worded `Fix retried on new base, no push`.
 */
export function fixEndings(threads: readonly ThreadFacts[], automation: FixAutomation): FixEndingReads {
  let index: FixIndex | undefined
  const outcome = (key: SubjectKey, headSha: string): FixOutcome => {
    index ??= indexFor(threads, automation)
    return outcomeSince(index, key, headFacts(index, key, headSha).launchedAt)
  }
  return {
    note: (key, headSha) => {
      index ??= indexFor(threads, automation)
      const facts = headFacts(index, key, headSha)
      if (facts.escalatedAt !== undefined) return escalatedNote(index, key, facts)
      if (facts.reran !== undefined) return facts.reran.failed ? RERUN_FAILED_NOTE : RERUN_NOTE
      // docketship#4740: the note describes the newest retry thread, a base-move retry or a relaunch, whichever the hub sent last.
      if (facts.lastRelaunchedAt !== undefined && facts.lastRelaunchedAt > (facts.baseRetriedAt ?? Number.NEGATIVE_INFINITY)) return noteOf(outcomeSince(index, key, facts.lastRelaunchedAt), RELAUNCH_NOTE)
      if (facts.baseRetriedAt !== undefined) return noteOf(outcomeSince(index, key, facts.baseRetriedAt), BASE_RETRY_NOTE)
      return noteOf(outcome(key, headSha), SETTLED_NOTE)
    },
    newest: (key, headSha) => {
      index ??= indexFor(threads, automation)
      const facts = headFacts(index, key, headSha)
      // Every relaunch writes a `fix` record before its send; the retry and the escalation write only their own.
      const fixes = index.recordsOf(key).filter((r) => r.rule === 'fix' && r.key === headSha && r.value?.startsWith('failed') !== true).map((r) => Date.parse(r.at))
      const sent = [...fixes, ...[facts.baseRetriedAt, facts.escalatedAt].filter((at): at is number => at !== undefined)]
      const found = outcomeSince(index, key, sent.length === 0 ? Number.POSITIVE_INFINITY : Math.max(...sent))
      if (found.kind === 'not-listed') return 'lost'
      if (found.kind === 'running') return 'own'
      if (found.ending.kind === 'claims-done') return 'settled'
      return found.ending.kind === 'worktree-missing' || found.ending.kind === 'silent' || found.ending.kind === 'missing' ? 'lost' : 'own'
    },
    // The three endings the Fix did not choose: no thread, a gone worktree, or no report. A question, a wait, a settle with no push and an errored run are the Fix's own.
    lost: (key, headSha) => {
      const found = outcome(key, headSha)
      return found.kind === 'not-listed' || (found.kind === 'ended' && (found.ending.kind === 'worktree-missing' || found.ending.kind === 'silent' || found.ending.kind === 'missing'))
    },
    settled: (key, headSha) => {
      const found = outcome(key, headSha)
      return found.kind === 'ended' && found.ending.kind === 'claims-done'
    },
    waitedOnMergeHold: (key, headSha) => {
      const found = outcome(key, headSha)
      return found.kind === 'ended' && found.ending.kind === 'waiting-on' && (found.ending.wait.kind === 'james' || found.ending.wait.kind === 'merge') && MERGE_HOLD_TEXT.test(found.ending.text)
    },
    waitedOnChecks: (key, headSha) => {
      const found = outcome(key, headSha)
      return found.kind === 'ended' && found.ending.kind === 'waiting-on' && found.ending.wait.kind === 'checks'
    },
    cancelledRun: (key, headSha) => {
      index ??= indexFor(threads, automation)
      const thread = threadSince(index, key, headFacts(index, key, headSha).launchedAt)
      const run = thread === undefined ? null : activeRun(thread)
      return thread === undefined || run?.status !== 'cancelled' ? null : { threadId: thread.threadId, runId: run.runId }
    },
  }
}

/** True when the first Fix thread launched on `headSha` of the PR row `key` ended with a settle and no push (the `claims-done` ending). A thread T3 does not list, one still running, and any other ending read false. */
export function fixSettledNoPush(threads: readonly ThreadFacts[], automation: FixAutomation): (key: SubjectKey, headSha: string) => boolean {
  let index: FixIndex | undefined
  return (key, headSha) => {
    index ??= indexFor(threads, automation)
    const found = outcomeSince(index, key, headFacts(index, key, headSha).launchedAt)
    return found.kind === 'ended' && found.ending.kind === 'claims-done'
  }
}

/** docketship#1912: {@link fixEndings}' row note, for a caller that reads no lost Fix. */
export const fixEndingNotes = (threads: readonly ThreadFacts[], automation: FixAutomation): ((key: SubjectKey, headSha: string) => string) => fixEndings(threads, automation).note

/** docketship#3835: the longest tail of an earlier thread's final message the escalated Fix's brief quotes. */
const ESCALATION_QUOTE_CHARS = 1500

export interface FixEscalationReads {
  /**
   * True when the head's first Fix settled with no push, its retry Fix (the one after a base move, `fix-base-retry`, or the relaunch of a settled Fix, `fix-relaunch`) also ended `claims-done`,
   * and no escalated Fix was sent yet. A CI rerun alone starts no thread, so it is no retry here.
   */
  due: (key: SubjectKey, headSha: string) => boolean
  /** The brief addendum of the escalated Fix: the tail of the first Fix thread's final message and of the retry thread's. */
  brief: (key: SubjectKey, headSha: string) => string
}

const tail = (text: string): string => (text.length > ESCALATION_QUOTE_CHARS ? text.slice(text.length - ESCALATION_QUOTE_CHARS) : text)

/** The text of the thread's newest finished assistant message, or a note when it has none. */
function finalMessageOf(thread: ThreadFacts | undefined): string {
  const message = [...(thread?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && !m.streaming)
  return message === undefined ? '(the thread left no final message)' : tail(message.text.trim())
}

const retryAtOf = (facts: HeadFacts): number => facts.baseRetriedAt ?? facts.relaunchedAt ?? Number.POSITIVE_INFINITY

/** docketship#3835: when to send the one Fix on a larger model, and what to tell it. */
export function fixEscalation(threads: readonly ThreadFacts[], automation: FixAutomation): FixEscalationReads {
  let index: FixIndex | undefined
  return {
    due: (key, headSha) => {
      index ??= indexFor(threads, automation)
      const facts = headFacts(index, key, headSha)
      if (facts.escalatedAt !== undefined || retryAtOf(facts) === Number.POSITIVE_INFINITY) return false
      const first = outcomeSince(index, key, facts.launchedAt)
      if (first.kind !== 'ended' || first.ending.kind !== 'claims-done') return false
      const retry = outcomeSince(index, key, retryAtOf(facts))
      return retry.kind === 'ended' && retry.ending.kind === 'claims-done'
    },
    brief: (key, headSha) => {
      index ??= indexFor(threads, automation)
      const facts = headFacts(index, key, headSha)
      return [
        'Two earlier Fix threads on this head sha ended with no push. This thread runs on a larger model and is the last automatic attempt; the row goes to its owner if this one pushes nothing either.',
        `First Fix thread, final message (last ${ESCALATION_QUOTE_CHARS} characters):\n\n${finalMessageOf(threadSince(index, key, facts.launchedAt))}`,
        `Retry Fix thread, final message (last ${ESCALATION_QUOTE_CHARS} characters):\n\n${finalMessageOf(threadSince(index, key, retryAtOf(facts)))}`,
        'Find what those threads missed before changing anything.',
      ].join('\n\n')
    },
  }
}
