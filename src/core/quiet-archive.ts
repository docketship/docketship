import { asksInProse } from './message-text.js'
import type { ThreadFacts } from './model.js'
import { activeRun, classifyEnding } from './work.js'

/**
 * docketship#2148: the settle rules after which the work is finished, so the thread may leave T3's project list.
 * `settle-on-done`: the thread said the Done-when holds. `settle-superseded`: a newer thread carries the story.  `settle-row`: the owner pressed Settle on the row (the agent's hub `settle` command counts as the same).
 * Left out: `settle-hand` (the owner started that thread by hand and did not ask for it to leave the list; 2026-11-06), `settle-blocked` (waits on a blocker), `settle-untyped` and `settle-stalled` (no typed ending, so unknown), `settle-guard` (a budget or
 * stop cap hit), `settle-undelivered` (the story went back to ready) and `settle-cancelled` (the owner cancelled; the work is unfinished).
 */
export const ARCHIVE_SETTLE_RULES: ReadonlySet<string> = new Set(['settle-on-done', 'settle-superseded', 'settle-row', 'settle-closed'])

/** The endings that put nothing in front of the owner. */
const QUIET_ENDINGS: ReadonlySet<string> = new Set(['claims-done', 'silent', 'missing'])

export interface QuietInput {
  /** The settle rule that settled the thread. */
  rule: string
  /** The thread's facts; undefined when the caller cannot read them. */
  thread: Pick<ThreadFacts, 'threadId' | 'createdAt' | 'updatedAt' | 'settledAt' | 'archivedAt' | 'deletedAt' | 'lastVisitedAt' | 'branch' | 'relationshipToParent' | 'parentThreadId' | 'pullRequests' | 'runs' | 'messages' | 'openUserInput' | 'subagents'> | undefined
  /** Whether the thread's story is parked for a decision; null when the caller cannot know, which never archives. */
  parked: boolean | null
  /** Whether docketship launched the thread (a launch record of any kind but `adopted`). False for a hand-started or adopted thread. Null when the caller cannot know; only true archives. */
  launchedByDocketship: boolean | null
}

/**
 * Whether any assistant message since the owner's last message asks him something: a line ending in `?`, a `WAITING ON` line, or an ending the existing
 * classifier reads as a question. `classifyEnding` reads only the newest assistant message, so each message in the window is classified on its own.
 * A user message docketship sent (a nudge or wake) does not end the window; the owner's own message does, because it answers what came before.
 */
function askedJames(thread: NonNullable<QuietInput['thread']>): boolean {
  for (const message of thread.messages) {
    if (message.role === 'user' && message.createdBy !== 'docketship') return false
    if (message.role !== 'assistant' || message.streaming) continue
    if (asksInProse(message.text)) return true
    const alone = { ...thread, messages: [message], openUserInput: null, cancelledUserInput: null } as ThreadFacts
    if (ASKING_ENDINGS.has(classifyEnding(alone, null, { nudgeCapReached: false }).kind)) return true
  }
  return false
}

const ASKING_ENDINGS: ReadonlySet<string> = new Set(['question', 'waiting-on', 'question-cancelled'])

/**
 * docketship#2148: the one rule every archive path asks. T3 cannot move a thread between projects, so a thread that may be asking the owner
 * something has to stay listed. All of these must hold: docketship launched the thread (`launchedByDocketship`); the rule is in `ARCHIVE_SETTLE_RULES`; the thread has no open user-input request;
 * its story is known not to be parked; and no assistant message since the owner's last one asks him something (`askedJames`); its ending (`classifyEnding`) is not a question, a `waiting-on`, a cancelled question or an error.
 */
export function quietEnoughToArchive(input: QuietInput, quietThreads?: QuietThreads): boolean {
  if (!ARCHIVE_SETTLE_RULES.has(input.rule) || input.thread === undefined) return false
  if (input.launchedByDocketship !== true) return false
  // settle-closed already proved every linked issue and PR is closed/merged and no owner activity holds the thread.
  if (input.rule === 'settle-closed') return input.thread.openUserInput === null
  if (input.parked !== false) return false
  return threadQuietToArchive(input.thread, quietThreads)
}

/** A cache of `threadQuietToArchive` per thread object: the hub keeps one `ThreadFacts` object per unchanged thread (`threadFactsOf`), so a changed thread is a new key. */
export type QuietThreads = WeakMap<object, boolean>

/**
 * docketship#4926: the part of `quietEnoughToArchive` that reads only the thread: no open user-input request, no assistant message since the owner's last one that asks him
 * something, and a quiet ending. It scans every message, so a caller that asks on each pass about threads that have not changed passes `quietThreads`.
 */
export function threadQuietToArchive(thread: NonNullable<QuietInput['thread']>, quietThreads?: QuietThreads): boolean {
  const held = quietThreads?.get(thread)
  if (held !== undefined) return held
  const quiet = thread.openUserInput === null && !askedJames(thread) && QUIET_ENDINGS.has(classifyEnding(thread as ThreadFacts, activeRun(thread as ThreadFacts), { nudgeCapReached: false }).kind)
  quietThreads?.set(thread, quiet)
  return quiet
}

/** The newest message or run request time of a thread, in ms; T3's `updatedAt` moves on the settle itself, so it is not used. Both the bridge's and the hub's archive reconcile read it. */
export function lastActivityAt(thread: Pick<ThreadFacts, 'messages' | 'runs'>): number {
  // docketship#4926: a loop, with no array built per thread; the hub reads this for every settled thread it has not archived. An unparsable time (NaN) is never greater, so it is skipped.
  let newest = -Infinity
  for (const m of thread.messages) {
    const at = Date.parse(m.createdAt)
    if (at > newest) newest = at
  }
  for (const r of thread.runs) {
    const at = Date.parse(r.requestedAt)
    if (at > newest) newest = at
  }
  return newest === -Infinity ? 0 : newest
}
