// #1015. `docketship audit --threads`: the settle invariant measured from docketship's own records instead of a
// scrape of T3 message text. Read-only. Exit 0 when every open top-level thread is working or waiting on a person.
import { existsSync } from 'node:fs'
import { ports } from '../ports/index.js'
import { NUDGE_DEADLINE_MS, nudgeDeadline } from '../core/automation.js'
import { defaultLedgerPath } from './ledger-source.js'
import { readRowLog, type RowLogStoreIo } from './row-log-source.js'
import { defaultT3DbPath, queryAuditOpenThreads, withT3Db } from '../t3/db.js'
import { rowLogSubjectOf } from '../../packages/hub/src/rows/row-log.js'
import { classifyEnding } from '../core/work.js'
import { isLiveRun, isSettledRun, type AutomationRecord, type ThreadFacts } from '../core/model.js'

/** One open top-level T3 thread, as the read finds it. */
export interface OpenThread {
  threadId: string
  title: string
  updatedAt: string
  /** The newest run's status, or null when the thread has none. */
  newestRun: string | null
  /** T3 requests still pending on the thread (an open AskUserQuestion or approval). T3 keeps the run `running` while one is open. */
  pendingRequestCount: number
  /**
   * #1271: the newest `user_input` request was cancelled and no assistant message or run followed it. The thread's question
   * reached no person, so only a person can resume it; an older T3 database without the request times reads false.
   */
  questionCancelled: boolean
  /** #1307: the text of the newest finished assistant message, or null when the thread has none; absent reads as null. */
  lastAssistantText?: string | null
  /** #1354: when the newest finished assistant message was written; absent reads as `updatedAt`. */
  lastAssistantAt?: string | null
  /** #1354: when a person (not docketship) last wrote to the thread, or null; absent reads as null. */
  lastPersonMessageAt?: string | null
}

/** One subject's current row, from the newest `core` transition the bridge logged. */
export interface RowNow {
  section: string
  need: string | null
  label: string
  work: string
  at: string
}

type ThreadClass = 'working' | 'waiting-on-person' | 'typed-wait' | 'tidy' | 'hand' | 'unknown' | 'inconsistent'

interface ThreadVerdict {
  threadId: string
  title: string
  subject: string | null
  row: RowNow | null
  klass: ThreadClass
  detail: string
  /** #1307: the thread's last message parses to the `silent` ending. Beside `klass`, not a class: the row decides the class. */
  silent: boolean
}

export interface ThreadsReport {
  verdicts: ThreadVerdict[]
  /** True when every open thread is in `working`, `waiting-on-person`, `typed-wait` or `tidy` (a live or in-window thread classes as `working`), and none ends `silent`. */
  ok: boolean
  /** The seven class counts, plus `silent` (#1307): threads whose last message parses to a silent ending, whatever their class. */
  counts: Record<ThreadClass, number> & { silent: number }
}

/** #1308: how long after its newest run ends a thread's row may still read running while the bridge's derive catches up. */
const SETTLE_GRACE_MS = 10 * 60_000
/** #1308: a hand thread active less than this ago is still live. The hub's settle rule uses the same window (`HAND_IDLE_MS` in `src/core/hand-actions.ts`). */
const HAND_IDLE_MS = NUDGE_DEADLINE_MS

/**
 * #1307: true when `classifyEnding` reads the thread's last message as `silent`. Only a thread whose newest run completed, with no
 * pending request and no cancelled question, has an ending to read: a live run has not ended, a failed or interrupted run reads
 * `errored`, and a pending or cancelled question reads `question`. The audit has no nudge records, so `missing` never applies.
 */
function endsSilent(thread: OpenThread): boolean {
  const text = thread.lastAssistantText
  if (text == null || thread.newestRun !== 'completed' || thread.pendingRequestCount > 0 || thread.questionCancelled) return false
  const facts: ThreadFacts = {
    threadId: thread.threadId, createdAt: thread.updatedAt, updatedAt: thread.updatedAt, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null,
    branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], subagents: [], openUserInput: null,
    messages: [{ id: 'last', role: 'assistant', createdAt: thread.updatedAt, text, streaming: false, createdBy: null }],
  }
  return classifyEnding(facts, null, { nudgeCapReached: false }).kind === 'silent'
}

/**
 * #1354: the deadline of the newest nudge the bridge sent the thread, read by the same `nudgeDeadline` the settle rule uses
 * (`src/core/hand-actions.ts`), or null when the thread has no live nudge. The audit holds no T3 messages, so the two it needs
 * (the newest assistant message and the newest message from a person) come from `OpenThread`.
 */
function nudgedUntil(thread: OpenThread, nudges: readonly AutomationRecord[]): number | null {
  if (nudges.length === 0) return null
  const messages: ThreadFacts['messages'] = [{ id: 'assistant', role: 'assistant', createdAt: thread.lastAssistantAt ?? thread.updatedAt, text: thread.lastAssistantText ?? '', streaming: false, createdBy: null }]
  if (thread.lastPersonMessageAt != null) messages.push({ id: 'person', role: 'user', createdAt: thread.lastPersonMessageAt, text: '', streaming: false, createdBy: null })
  const facts: ThreadFacts = {
    threadId: thread.threadId, createdAt: thread.updatedAt, updatedAt: thread.updatedAt, settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null,
    branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], runs: [], subagents: [], openUserInput: null, messages,
  }
  return nudgeDeadline(facts, nudges)
}

/** #1653: true while the newest nudge the bridge sent the thread has a deadline after `now`. */
function inNudgeWindow(thread: OpenThread, nudges: readonly AutomationRecord[], now: number): boolean {
  const until = nudgedUntil(thread, nudges)
  return until !== null && until > now
}

/** How long before `now` the thread was last active, or null when its `updatedAt` does not parse. */
const ageMs = (at: string, now: number): number | null => {
  const ms = Date.parse(at)
  return Number.isFinite(ms) ? now - ms : null
}

/** The class a thread lands in, and why. Pure: the caller supplies the T3 threads, each subject's row and the clock. */
export function classifyThreads(threads: readonly OpenThread[], rowOf: (subject: string) => RowNow | null, subjectOf: (threadId: string) => string | null, now: number, nudgesOf: (threadId: string) => readonly AutomationRecord[] = () => []): ThreadsReport {
  const verdicts: ThreadVerdict[] = []
  const counts: ThreadsReport['counts'] = { working: 0, 'waiting-on-person': 0, 'typed-wait': 0, tidy: 0, hand: 0, unknown: 0, inconsistent: 0, silent: 0 }
  for (const thread of threads) {
    const subject = subjectOf(thread.threadId)
    const row = subject === null ? null : rowOf(subject)
    const nudges = nudgesOf(thread.threadId)
    // #1653: a thread inside its nudge window is the bridge waiting on a nudge it sent, so its prose ending is not yet silent.
    const verdict = { ...verdictOf(thread, subject, row, now, nudges), silent: endsSilent(thread) && !inNudgeWindow(thread, nudges, now) }
    counts[verdict.klass] += 1
    if (verdict.silent) counts.silent += 1
    verdicts.push(verdict)
  }
  // A hand thread with no row is a thread the settle rules should see; it is not "waiting on a person".
  const ok = verdicts.every((v) => !v.silent && (v.klass === 'working' || v.klass === 'waiting-on-person' || v.klass === 'typed-wait' || v.klass === 'tidy'))
  return { verdicts, ok, counts }
}

function verdictOf(thread: OpenThread, subject: string | null, row: RowNow | null, now: number, nudges: readonly AutomationRecord[]): Omit<ThreadVerdict, 'silent'> {
  const base = { threadId: thread.threadId, title: thread.title, subject, row }
  const live = isLiveRun(thread.newestRun ?? '')
  // #1028: a hand thread with a live run is working, not outside the invariant.
  if (subject === null) {
    if (live) return { ...base, klass: 'working', detail: `a hand thread with a ${thread.newestRun} run` }
    // #1271: the thread asked a question, T3 cancelled it before a person answered, and nothing resumed the thread. No
    // settle rule can answer it; the person is the next step, so it waits on a person rather than sitting outside the invariant.
    if (thread.questionCancelled) return { ...base, klass: 'waiting-on-person', detail: 'the thread\'s question was cancelled and never resumed: only a person can answer it' }
    // #1308: a hand thread the bridge may still be working or has not yet reached is inside its idle window, not a fault.
    const idle = ageMs(thread.updatedAt, now)
    if (idle !== null && idle < HAND_IDLE_MS) return { ...base, klass: 'working', detail: `a hand thread active ${Math.max(0, Math.round(idle / 60_000))} minutes ago: inside its idle window` }
    // #1354: the bridge also holds a nudged hand thread until its newest nudge's deadline, which can outlast the idle window.
    const nudged = nudgedUntil(thread, nudges)
    if (nudged !== null && nudged > now) return { ...base, klass: 'working', detail: `a hand thread with a nudge pending until ${new Date(nudged).toISOString()}: inside its nudge window` }
    return { ...base, klass: 'hand', detail: 'no launch record: a hand thread, or one the bridge never started' }
  }
  if (row === null) {
    // #1308: the run is evidence of work even when no row transition reached the ledger yet.
    if (live) return { ...base, klass: 'working', detail: `no row yet, but a run is ${thread.newestRun}` }
    return { ...base, klass: 'unknown', detail: 'no row transition logged for the subject' }
  }
  if (row.section === 'running') {
    if (thread.newestRun !== null && isSettledRun(thread.newestRun)) {
      // #1308: the row may still read running while the derive catches up on a run that just ended; only a thread older
      // than the grace window is inconsistent.
      const ended = ageMs(thread.updatedAt, now)
      if (ended !== null && ended < SETTLE_GRACE_MS) return { ...base, klass: 'working', detail: `settling: the newest run is ${thread.newestRun}, ${Math.max(0, Math.round(ended / 60_000))} minutes ago` }
      // #1653: the bridge also holds a row-bound thread until its newest nudge's deadline, as it does a hand thread (#1354).
      const nudged = nudgedUntil(thread, nudges)
      if (nudged !== null && nudged > now) return { ...base, klass: 'working', detail: `the newest run is ${thread.newestRun} with a nudge pending until ${new Date(nudged).toISOString()}: inside its nudge window` }
      return { ...base, klass: 'inconsistent', detail: `the row reads running but the newest run is ${thread.newestRun}` }
    }
    return { ...base, klass: 'working', detail: `running: ${row.label}` }
  }
  // #1035: a run waiting on an open question stays live in T3, so needs-you over a live run with a pending request is the expected shape.
  if (row.section === 'needs-you' && thread.pendingRequestCount > 0) return { ...base, klass: 'waiting-on-person', detail: `${row.need ?? 'needs you'}: ${row.label} (${thread.pendingRequestCount} pending in T3)` }
  if (isLiveRun(thread.newestRun ?? '')) return { ...base, klass: 'inconsistent', detail: `the row reads ${row.section} while a run is ${thread.newestRun}` }
  if (row.section === 'needs-you') return { ...base, klass: 'waiting-on-person', detail: `${row.need ?? 'needs you'}: ${row.label}` }
  if (row.section === 'waiting') return { ...base, klass: 'typed-wait', detail: row.label }
  if (row.section === 'tidy') return { ...base, klass: 'tidy', detail: row.label }
  return { ...base, klass: 'inconsistent', detail: `the row reads ${row.section}: ${row.label}` }
}

/** Every open top-level thread in T3's database. Read-only. */
export function readOpenThreads(dbPath = defaultT3DbPath()): OpenThread[] {
  if (!existsSync(dbPath)) return []
  try {
    const rows = withT3Db(dbPath, queryAuditOpenThreads) as unknown as Array<{ thread_id: string; title: string; updated_at: string; newest_run: string | null; pending_requests: number; question_cancelled: number; last_assistant_text: string | null; last_assistant_at: string | null; last_person_message_at: string | null }>
    return rows.map((r) => ({ threadId: r.thread_id, title: r.title, updatedAt: r.updated_at, newestRun: r.newest_run, pendingRequestCount: Number(r.pending_requests), questionCancelled: Number(r.question_cancelled) === 1, lastAssistantText: r.last_assistant_text, lastAssistantAt: r.last_assistant_at, lastPersonMessageAt: r.last_person_message_at }))
  } catch {
    return []
  }
}

export interface LedgerState {
  subjectOf: (threadId: string) => string | null
  rowOf: (subject: string) => RowNow | null
  /** #1354: the `nudge` records the bridge wrote for a thread; absent reads as none. */
  nudgesOf?: (threadId: string) => readonly AutomationRecord[]
}

/** The subject a thread was launched for, each subject's newest row, and each thread's nudge records. Read-only. */
export async function readLedgerState(ledgerDb = defaultLedgerPath(), io: RowLogStoreIo = {}): Promise<LedgerState> {
  const subjects = new Map<string, string>()
  const rows = new Map<string, RowNow>()
  const nudges = new Map<string, AutomationRecord[]>()
  if (existsSync(ledgerDb)) {
    const db = ports().state.openDb(ledgerDb, { readOnly: true })
    try {
      for (const r of db.prepare('select thread_id, subject_key from launch').all() as Array<{ thread_id: string; subject_key: string }>) subjects.set(r.thread_id, r.subject_key)
      const nudgeRows = db.prepare(`select thread_id, "key" as key, value, at, message_id, status, attempted_at from automation where rule = 'nudge'`).all() as Array<{ thread_id: string; key: string | null; value: string | null; at: string; message_id: string | null; status: string; attempted_at: string | null }>
      for (const r of nudgeRows) {
        const record: AutomationRecord = {
          threadId: r.thread_id, rule: 'nudge', key: r.key, value: r.value, at: r.at, messageId: r.message_id,
          status: r.status === 'pending' || r.status === 'dropped' ? r.status : 'sent',
          ...(r.attempted_at === null ? {} : { attemptedAt: r.attempted_at }),
        }
        nudges.set(r.thread_id, [...(nudges.get(r.thread_id) ?? []), record])
      }
    } finally {
      db.close()
    }
    // #2132: the newest core transition of each subject, from the row log. #4191: the hub sends one entry per subject, not the whole core log.
    for (const { subject, entry } of await readRowLog(ledgerDb, { layers: ['core'], latest: true }, io)) {
      const after = entry.entry.after
      if (entry.kind !== 'transition' || typeof after !== 'object' || after === null) continue
      const fields = after as Record<string, unknown>
      rows.set(subject, {
        section: String(fields.section ?? ''),
        need: fields.need === undefined || fields.need === null ? null : String(fields.need),
        label: String(fields.label ?? ''),
        work: String(fields.work ?? ''),
        at: entry.at,
      })
    }
  }
  return {
    subjectOf: (threadId) => subjects.get(threadId) ?? null,
    // The row log's subject drops the `story:`/`epic:` prefix the launch record keeps, so both forms resolve.
    rowOf: (subject) => rows.get(rowLogSubjectOf(subject)) ?? rows.get(subject) ?? null,
    nudgesOf: (threadId) => nudges.get(threadId) ?? [],
  }
}

export interface ThreadsAuditIo {
  out(text: string): void
  err(text: string): void
  readThreads?: () => OpenThread[]
  readLedger?: () => LedgerState | Promise<LedgerState>
  /** #2132: the row log store the default ledger read opens. */
  rowLogIo?: RowLogStoreIo
  /** #1308: the clock each thread's age reads. Defaults to the port clock's now. */
  now?: Date
}

const USAGE = 'usage: docketship audit --threads [--ledger-db <path>] [--t3-db <path>] [--json]\n'

export async function auditThreadsMain(argv: string[], io: ThreadsAuditIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) }): Promise<number> {
  let ledgerDb = defaultLedgerPath()
  let t3Db = defaultT3DbPath()
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--ledger-db') ledgerDb = argv[++i] ?? ledgerDb
    else if (arg === '--t3-db') t3Db = argv[++i] ?? t3Db
    else if (arg === '--threads') continue
    else if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') {
      io.out(USAGE)
      return 0
    } else {
      io.err(USAGE)
      return 1
    }
  }
  const threads = (io.readThreads ?? (() => readOpenThreads(t3Db)))()
  const ledger = await (io.readLedger ?? (() => readLedgerState(ledgerDb, io.rowLogIo)))()
  const report = classifyThreads(threads, ledger.rowOf, ledger.subjectOf, io.now?.getTime() ?? ports().clock.now(), ledger.nudgesOf)
  if (json) {
    io.out(`${JSON.stringify(report, null, 2)}\n`)
    return report.ok ? 0 : 1
  }
  const order: ThreadClass[] = ['working', 'waiting-on-person', 'typed-wait', 'tidy', 'hand', 'unknown', 'inconsistent']
  const lines = [`open top-level threads: ${threads.length}`, '']
  for (const klass of order) lines.push(`  ${String(report.counts[klass]).padStart(3)}  ${klass}`)
  lines.push(`  ${String(report.counts.silent).padStart(3)}  silent`)
  const outside = report.verdicts.filter((v) => v.silent || !['working', 'waiting-on-person', 'typed-wait', 'tidy'].includes(v.klass))
  lines.push('')
  if (outside.length === 0) lines.push('every open thread is working or waiting on a person.')
  else {
    lines.push('outside the invariant:')
    for (const v of outside) lines.push(`  ${(v.silent ? `${v.klass} (silent)` : v.klass).padEnd(12)} ${v.subject ?? `(hand) ${v.threadId}`}  ${v.title}  ${v.detail}`)
  }
  io.out(`${lines.join('\n')}\n`)
  return report.ok ? 0 : 1
}
