import { configBlockOf } from '../core/config-block.js'
import type { AutomationPayload, AutomationRecord, LaunchFailureCode, LaunchKind, LaunchRecord, LaunchStep, SnoozeRecord } from '../core/model.js'
import type { ModelRef } from './follow-up-model.js'
import type { SnapshotStore } from '../producer/runtime/storage.js'

interface InsertLaunch {
  threadId: string
  subjectKey: string
  kind: LaunchKind
  commandId: string
  branch: string | null
  args: unknown
  at: string
}

interface RetryLaunch {
  commandId: string
  args?: unknown
  at: string
}

/** The `launch` table in picker.db (reqts/row-lifecycle.md §5.2). Every method is one synchronous statement. */
export interface Ledger {
  insertLaunch(input: InsertLaunch): LaunchRecord
  get(threadId: string): LaunchRecord | undefined
  /** A subject's launch record is its newest undismissed row by `created_at` (the later insert on a tie). */
  latest(subjectKey: string): LaunchRecord | undefined
  /** `latest` for every subject at once. */
  currents(): Map<string, LaunchRecord>
  /** Counts every write; a reader that caches a read compares it to know the cache is stale. */
  readonly version: number
  /** Every record, newest first. */
  launches(): LaunchRecord[]
  /** Updates the failed record in place: clears the error and `sent_at`, sets `attempted_at`, counts the attempt. `thread_id` never changes. */
  retryLaunch(threadId: string, input: RetryLaunch): LaunchRecord
  setLaunchError(threadId: string, code: LaunchFailureCode, text: string): void
  /** Stamps the current attempt's `sent_at` (#530): the instant `launchThread` went out. */
  markSent(threadId: string, at: string): void
  /** Stores the step the current attempt is on (#554). */
  setStep(threadId: string, step: LaunchStep): void
  dismissLaunch(threadId: string, at: string): void
  /** Revives a retired record, so a thread that is still running binds to its row again. */
  undismissLaunch(threadId: string): void
  /** Records a thread docketship did not launch as `adopted`. True when it wrote a row. */
  adopt(threadId: string, subjectKey: string, at: string): boolean
  /** Adopts every `thread_subject` row the ledger does not hold yet. Returns how many it wrote. */
  adoptThreadSubjects(): number
  /** #835: the model the bridge last sent `threadId` (its launch request or its latest follow-up pick), as sent: a remote thread's instance id is already mapped. */
  sentModel(threadId: string): ModelRef | undefined
  /** #835: replaces the thread's sent model. It is not row state, so it neither counts as a write nor wakes `onWrite` listeners. */
  setSentModel(threadId: string, model: ModelRef): void
  /** Every automation record, oldest first (reqts/row-lifecycle.md §5.3). */
  automation(): AutomationRecord[]
  /** Writes the record for an action about to be sent with `commandId`. The caller writes it before the send, so a crash in between counts the action as spent. */
  recordAutomation(record: AutomationRecord, commandId: string): void
  /** #896: the send behind `commandId` succeeded. Status changes are not row state, so they neither count as a write nor wake `onWrite` listeners. */
  markAutomationSent(commandId: string): void
  /** #896: counts one more send for `commandId`, written before the send so a crash mid-send still counts it. */
  bumpAutomationAttempt(commandId: string, at?: string): void
  /** #896: the action behind `commandId` was no longer due at a retry; it stays spent and is never sent. */
  markAutomationDropped(commandId: string): void
  /** Every snooze, ordered by subject (#315). */
  snoozes(): SnoozeRecord[]
  /** Snoozes `subjectKey` until `until` (an ISO time), or until its facts change when `until` is null. `fingerprint` is the core's fingerprint of the row's facts now; a second call replaces the first. */
  setSnooze(subjectKey: string, until: string | null, fingerprint: string): void
  /** Removes the subject's snooze; a subject with none is left as it is. */
  clearSnooze(subjectKey: string): void
  /**
   * docketship#1934: rewrites each record whose code is `t3-rejected` and whose text names a disabled provider instance (`configBlockOf`) to `config-blocked`,
   * dismissed or not, and keeps its text. A launch T3 refused before the code existed reads as the sweep expects. Returns the rows it changed.
   */
  reclassifyConfigBlocks(): number
  /** Calls `listener` after every write. Returns the function that stops it. */
  onWrite(listener: () => void): () => void
}

interface SnoozeRow {
  subject_key: string
  until: string | null
  fingerprint: string
}

interface AutomationRow {
  thread_id: string
  rule: string
  key: string | null
  value: string | null
  at: string
  message_id: string | null
  command_id: string
  status: string
  attempts: number
  attempted_at: string | null
  payload_json: string | null
}

function automationStatus(value: string): NonNullable<AutomationRecord['status']> {
  return value === 'pending' || value === 'dropped' ? value : 'sent'
}

function parsePayload(json: string | null): AutomationPayload | undefined {
  if (json === null) return undefined
  const parsed = parseArgs(json)
  return typeof parsed === 'object' && parsed !== null && 'action' in parsed ? (parsed as AutomationPayload) : undefined
}

interface Row {
  thread_id: string
  subject_key: string
  kind: string
  command_id: string | null
  attempts: number
  branch: string | null
  args_json: string
  created_at: string
  attempted_at: string
  sent_at: string | null
  step: string
  error_code: string | null
  error_text: string | null
  dismissed_at: string | null
  failed_build: string | null
}

const COLUMNS = 'thread_id, subject_key, kind, command_id, attempts, branch, args_json, created_at, attempted_at, sent_at, step, error_code, error_text, dismissed_at, failed_build'

function parseArgs(json: string): unknown {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

function fromRow(row: Row): LaunchRecord {
  return {
    threadId: row.thread_id,
    subjectKey: row.subject_key,
    kind: row.kind as LaunchKind,
    commandId: row.command_id,
    attempts: row.attempts,
    branch: row.branch,
    args: parseArgs(row.args_json),
    createdAt: row.created_at,
    attemptedAt: row.attempted_at,
    sentAt: row.sent_at,
    step: row.step === 'thread' ? 'thread' : 'worktree',
    errorCode: row.error_code as LaunchFailureCode | null,
    errorText: row.error_text,
    dismissedAt: row.dismissed_at,
    failedBuild: row.failed_build ?? null,
  }
}

interface LedgerOptions {
  /** docketship#1932: the build id of this bridge; `setLaunchError` stamps it on the failed record. */
  buildId?: string
}

export function createLedger(db: SnapshotStore, opts: LedgerOptions = {}): Ledger {
  // Counts every write, so a reader that cached a read knows when it is stale.
  let version = 0
  const listeners = new Set<() => void>()
  let launchesRead: { version: number; records: readonly LaunchRecord[] } | undefined
  const touch = (): void => {
    version++
    for (const listener of [...listeners]) listener()
  }
  const one = (threadId: string): LaunchRecord | undefined => {
    const row = db.prepare(`SELECT ${COLUMNS} FROM launch WHERE thread_id = ?`).get(threadId) as unknown as Row | undefined
    return row === undefined ? undefined : fromRow(row)
  }
  const must = (threadId: string): LaunchRecord => {
    const record = one(threadId)
    if (record === undefined) throw new Error(`no launch record for thread ${threadId}`)
    return record
  }
  return {
    get version() {
      return version
    },
    insertLaunch(input) {
      db.prepare(
        `INSERT INTO launch (thread_id, subject_key, kind, command_id, attempts, branch, args_json, created_at, attempted_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(input.threadId, input.subjectKey, input.kind, input.commandId, input.branch, JSON.stringify(input.args ?? null), input.at, input.at)
      touch()
      return must(input.threadId)
    },
    get: one,
    latest(subjectKey) {
      const row = db
        .prepare(`SELECT ${COLUMNS} FROM launch WHERE subject_key = ? AND dismissed_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .get(subjectKey) as unknown as Row | undefined
      return row === undefined ? undefined : fromRow(row)
    },
    currents() {
      const rows = db.prepare(`SELECT ${COLUMNS} FROM launch WHERE dismissed_at IS NULL ORDER BY created_at ASC, rowid ASC`).all() as unknown as Row[]
      const bySubject = new Map<string, LaunchRecord>()
      for (const row of rows) bySubject.set(row.subject_key, fromRow(row))
      return bySubject
    },
    launches() {
      // docketship#1996: the read is a full table scan plus one JSON.parse per record (about 43 ms for 2,561 rows at load 24). Every write to `launch`
      // goes through `touch()`, so a read at the same `version` is the same list. Each caller gets its own array over the shared records.
      if (launchesRead?.version !== version) {
        const rows = db.prepare(`SELECT ${COLUMNS} FROM launch ORDER BY created_at DESC, rowid DESC`).all() as unknown as Row[]
        launchesRead = { version, records: rows.map(fromRow) }
      }
      return [...launchesRead.records]
    },
    retryLaunch(threadId, input) {
      const current = must(threadId)
      db.prepare(
        `UPDATE launch SET command_id = ?, args_json = ?, attempted_at = ?, sent_at = NULL, step = 'worktree', attempts = attempts + 1, error_code = NULL, error_text = NULL, failed_build = NULL, dismissed_at = NULL WHERE thread_id = ?`,
      ).run(input.commandId, JSON.stringify(input.args === undefined ? current.args : input.args), input.at, threadId)
      touch()
      return must(threadId)
    },
    setLaunchError(threadId, code, text) {
      db.prepare(`UPDATE launch SET error_code = ?, error_text = ?, failed_build = ? WHERE thread_id = ?`).run(code, text, opts.buildId ?? null, threadId)
      touch()
    },
    markSent(threadId, at) {
      db.prepare(`UPDATE launch SET sent_at = ? WHERE thread_id = ?`).run(at, threadId)
      touch()
    },
    setStep(threadId, step) {
      db.prepare(`UPDATE launch SET step = ? WHERE thread_id = ?`).run(step, threadId)
      touch()
    },
    dismissLaunch(threadId, at) {
      db.prepare(`UPDATE launch SET dismissed_at = ? WHERE thread_id = ?`).run(at, threadId)
      touch()
    },
    undismissLaunch(threadId) {
      db.prepare(`UPDATE launch SET dismissed_at = NULL WHERE thread_id = ?`).run(threadId)
      touch()
    },
    adopt(threadId, subjectKey, at) {
      const result = db
        .prepare(
          `INSERT OR IGNORE INTO launch (thread_id, subject_key, kind, command_id, attempts, branch, args_json, created_at, attempted_at) VALUES (?, ?, 'adopted', NULL, 1, NULL, 'null', ?, ?)`,
        )
        .run(threadId, subjectKey, at, at)
      touch()
      return Number(result.changes) > 0
    },
    adoptThreadSubjects() {
      const result = db
        .prepare(
          `INSERT OR IGNORE INTO launch (thread_id, subject_key, kind, command_id, attempts, branch, args_json, created_at, attempted_at)
           SELECT thread_id, subject_key, 'adopted', NULL, 1, NULL, 'null', created_at, created_at FROM thread_subject`,
        )
        .run()
      touch()
      return Number(result.changes)
    },
    sentModel(threadId) {
      const row = db.prepare(`SELECT instance_id, model, options_json FROM sent_model WHERE thread_id = ?`).get(threadId) as unknown as { instance_id: string; model: string; options_json: string | null } | undefined
      if (row === undefined) return undefined
      const options = row.options_json === null ? undefined : (JSON.parse(row.options_json) as NonNullable<ModelRef['options']>)
      return { instanceId: row.instance_id, model: row.model, ...(options === undefined ? {} : { options }) }
    },
    setSentModel(threadId, model) {
      db.prepare(
        `INSERT INTO sent_model (thread_id, instance_id, model, options_json) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET instance_id = excluded.instance_id, model = excluded.model, options_json = excluded.options_json`,
      ).run(threadId, model.instanceId, model.model, model.options === undefined ? null : JSON.stringify(model.options))
    },
    automation() {
      const rows = db
        .prepare(`SELECT thread_id, rule, "key" AS key, value, at, message_id, command_id, status, attempts, attempted_at, payload_json FROM automation ORDER BY at ASC, rowid ASC`)
        .all() as unknown as AutomationRow[]
      return rows.map((row) => {
        const payload = parsePayload(row.payload_json)
        return {
          threadId: row.thread_id,
          rule: row.rule as AutomationRecord['rule'],
          key: row.key,
          value: row.value,
          at: row.at,
          messageId: row.message_id,
          commandId: row.command_id,
          status: automationStatus(row.status),
          attempts: row.attempts,
          ...(row.attempted_at === null ? {} : { attemptedAt: row.attempted_at }),
          ...(payload === undefined ? {} : { payload }),
        }
      })
    },
    recordAutomation(record, commandId) {
      db.prepare(`INSERT INTO automation (thread_id, rule, "key", value, at, command_id, message_id, status, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        record.threadId,
        record.rule,
        record.key,
        record.value,
        record.at,
        commandId,
        record.messageId ?? null,
        record.status ?? 'sent',
        record.payload === undefined ? null : JSON.stringify(record.payload),
      )
      touch()
    },
    markAutomationSent(commandId) {
      db.prepare(`UPDATE automation SET status = 'sent' WHERE command_id = ?`).run(commandId)
    },
    bumpAutomationAttempt(commandId, at) {
      db.prepare(`UPDATE automation SET attempts = attempts + 1, attempted_at = COALESCE(?, attempted_at) WHERE command_id = ?`).run(at ?? null, commandId)
    },
    markAutomationDropped(commandId) {
      db.prepare(`UPDATE automation SET status = 'dropped' WHERE command_id = ?`).run(commandId)
    },
    snoozes() {
      const rows = db.prepare(`SELECT subject_key, until, fingerprint FROM snooze ORDER BY subject_key`).all() as unknown as SnoozeRow[]
      return rows.map((row) => ({ subjectKey: row.subject_key, until: row.until, fingerprint: row.fingerprint }))
    },
    setSnooze(subjectKey, until, fingerprint) {
      db.prepare(
        `INSERT INTO snooze (subject_key, until, fingerprint) VALUES (?, ?, ?)
         ON CONFLICT(subject_key) DO UPDATE SET until = excluded.until, fingerprint = excluded.fingerprint`,
      ).run(subjectKey, until, fingerprint)
      touch()
    },
    clearSnooze(subjectKey) {
      const result = db.prepare(`DELETE FROM snooze WHERE subject_key = ?`).run(subjectKey)
      if (Number(result.changes) > 0) touch()
    },
    reclassifyConfigBlocks() {
      const rows = db.prepare(`SELECT thread_id, error_text FROM launch WHERE error_code = 't3-rejected'`).all() as unknown as Array<{ thread_id: string; error_text: string | null }>
      let changed = 0
      for (const row of rows) {
        if (configBlockOf(row.error_text) === null) continue
        changed += Number(db.prepare(`UPDATE launch SET error_code = 'config-blocked' WHERE thread_id = ? AND error_code = 't3-rejected'`).run(row.thread_id).changes)
      }
      if (changed > 0) touch()
      return changed
    },
    onWrite(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
