// docketship#4095: `ScorecardStore` (src/ports/scorecard-store.ts) over the hub store's connection. `hub-store.ts` passes its prepared-statement cache and its own-transaction writer.
import type { StatementSync } from 'node:sqlite'
import type { AuditEvent, AuditName, LaunchLimit } from '../core/audit-drift.ts'
import { AUDIT_METRICS, type AuditMetric, type AuditScoreRow } from '../core/audit-scores.ts'
import { eventUrl, SCORECARD_METRICS, type ScorecardDay, type ScorecardDelta, type ScorecardEvent, type ScorecardMetric } from '../core/scorecard.ts'
import type { ScorecardStore } from '../ports/scorecard-store.ts'

export interface ScorecardSql {
  sql(text: string): StatementSync
  /** Runs `work` in one write transaction of the hub store. */
  write<T>(work: () => T): T
}

/** `column` with the lowercase repo `?1` renamed to `?2` where a `:` or the start of the text precedes it and `#` follows it. */
const renamed = (column: string): string => `substr(replace(':' || ${column}, ':' || ?1 || '#', ':' || ?2 || '#'), 2)`
const names = (column: string): string => `instr(':' || ${column}, ':' || ? || '#') > 0`

/** `metric IN (?, ?, ...)` over `metrics`, whose names are bound after the other parameters. */
const inList = (metrics: readonly string[]): string => `metric IN (${metrics.map(() => '?').join(', ')})`

const auditRow = (row: Record<string, unknown>): AuditScoreRow => ({ repo: String(row.repo), day: String(row.day), metric: String(row.metric) as AuditMetric, hits: Number(row.hits), total: Number(row.total), sumMs: Number(row.sum_ms) })

const auditEventRow = (row: Record<string, unknown>): AuditEvent => ({
  repo: String(row.repo), day: String(row.day), audit: String(row.audit) as AuditName, kind: row.kind === 'launched' ? 'launched' : 'skipped',
  limit: row.limit_name === null ? null : (String(row.limit_name) as LaunchLimit), threadId: row.thread_id === null ? null : String(row.thread_id), detail: String(row.detail),
})

const dayRow = (row: Record<string, unknown>): ScorecardDay => ({ repo: String(row.repo), day: String(row.day), metric: String(row.metric) as ScorecardMetric, hits: Number(row.hits), total: Number(row.total), sumMs: Number(row.sum_ms) })

const eventRow = (row: Record<string, unknown>): ScorecardEvent => {
  const repo = String(row.repo)
  const metric = String(row.metric) as ScorecardMetric
  const number = Number(row.number)
  return {
    repo, day: String(row.day), metric, number,
    title: row.title === null ? null : String(row.title),
    detail: row.detail === null ? null : String(row.detail),
    hit: metric === 'answer-time' ? null : Number(row.hit) > 0,
    sumMs: Number(row.sum_ms),
    url: eventUrl(repo, number),
  }
}

export function createScorecardStore({ sql, write }: ScorecardSql): ScorecardStore {
  const counted = (eventKey: string): boolean => sql('SELECT 1 FROM scorecard_seen WHERE event_key = ?').get(eventKey) !== undefined
  /** docketship#4098: keeps the delta's event for the drill-down. The first write of a key stands. */
  const noteEvent = (delta: ScorecardDelta): void => {
    if (delta.number === undefined) return
    sql('INSERT OR IGNORE INTO scorecard_event (event_key, repo, day, metric, number, title, detail, hit, sum_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      delta.eventKey, delta.repo, delta.day, delta.metric, delta.number, delta.title ?? null, delta.detail ?? null, delta.hits, delta.sumMs,
    )
  }
  return {
    counted,
    add(delta) {
      // A redelivered event is the common repeat, so the read comes before the write lock. Its event is still kept: a backfill reruns over keys counted before the event list existed.
      if (counted(delta.eventKey)) {
        if (delta.number !== undefined) write(() => noteEvent(delta))
        return false
      }
      return write(() => {
        if (sql('INSERT OR IGNORE INTO scorecard_seen (event_key) VALUES (?)').run(delta.eventKey).changes === 0) return false
        noteEvent(delta)
        sql(
          'INSERT INTO scorecard_day (repo, day, metric, hits, total, sum_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(repo, day, metric) DO UPDATE SET hits = hits + excluded.hits, total = total + excluded.total, sum_ms = sum_ms + excluded.sum_ms',
        ).run(delta.repo, delta.day, delta.metric, delta.hits, delta.total, delta.sumMs)
        return true
      })
    },
    days(): ScorecardDay[] {
      return sql(`SELECT repo, day, metric, hits, total, sum_ms FROM scorecard_day WHERE ${inList(SCORECARD_METRICS)} ORDER BY repo, day, metric`).all(...SCORECARD_METRICS).map(dayRow)
    },
    window({ sinceDay, repo }) {
      // One repo reads its primary-key range; every repo reads the days from `sinceDay`, a table of repos times days times four metrics.
      return (repo === undefined
        ? sql(`SELECT repo, day, metric, hits, total, sum_ms FROM scorecard_day WHERE day >= ? AND ${inList(SCORECARD_METRICS)} ORDER BY repo, day, metric`).all(sinceDay, ...SCORECARD_METRICS)
        : sql(`SELECT repo, day, metric, hits, total, sum_ms FROM scorecard_day WHERE repo = ? AND day >= ? AND ${inList(SCORECARD_METRICS)} ORDER BY day, metric`).all(repo, sinceDay, ...SCORECARD_METRICS)
      ).map(dayRow)
    },
    putAudit(row) {
      write(() => {
        sql('INSERT INTO scorecard_day (repo, day, metric, hits, total, sum_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(repo, day, metric) DO UPDATE SET hits = excluded.hits, total = excluded.total, sum_ms = excluded.sum_ms').run(row.repo, row.day, row.metric, row.hits, row.total, row.sumMs)
      })
    },
    audits({ sinceDay, repo }) {
      return (repo === undefined
        ? sql(`SELECT repo, day, metric, hits, total, sum_ms FROM scorecard_day WHERE day >= ? AND ${inList(AUDIT_METRICS)} ORDER BY repo, day, metric`).all(sinceDay, ...AUDIT_METRICS)
        : sql(`SELECT repo, day, metric, hits, total, sum_ms FROM scorecard_day WHERE repo = ? AND day >= ? AND ${inList(AUDIT_METRICS)} ORDER BY day, metric`).all(repo, sinceDay, ...AUDIT_METRICS)
      ).map(auditRow)
    },
    putAuditEvent(event) {
      write(() => {
        // A night's launch stands: a rerun of the night must not turn it into a skip, or the weekly and nightly caps would lose it.
        sql("INSERT INTO scorecard_audit_event (repo, day, audit, kind, limit_name, thread_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(repo, day, audit) DO UPDATE SET kind = excluded.kind, limit_name = excluded.limit_name, thread_id = excluded.thread_id, detail = excluded.detail WHERE scorecard_audit_event.kind <> 'launched'")
          .run(event.repo, event.day, event.audit, event.kind, event.limit, event.threadId, event.detail)
      })
    },
    auditEvents({ sinceDay, repo }) {
      return (repo === undefined
        ? sql('SELECT repo, day, audit, kind, limit_name, thread_id, detail FROM scorecard_audit_event WHERE day >= ? ORDER BY day, repo, audit').all(sinceDay)
        : sql('SELECT repo, day, audit, kind, limit_name, thread_id, detail FROM scorecard_audit_event WHERE repo = ? AND day >= ? ORDER BY day, audit').all(repo, sinceDay)
      ).map(auditEventRow)
    },
    events({ sinceDay, repo }) {
      return sql('SELECT repo, day, metric, number, title, detail, hit, sum_ms FROM scorecard_event WHERE repo = ? AND day >= ? ORDER BY day, metric, number').all(repo, sinceDay).map(eventRow)
    },
    fact(subject, name) {
      const row = sql('SELECT value FROM scorecard_fact WHERE subject = ? AND name = ?').get(subject, name)
      return row === undefined ? null : String(row.value)
    },
    facts(subject) {
      return sql('SELECT name, value FROM scorecard_fact WHERE subject = ? ORDER BY name')
        .all(subject)
        .map((row) => ({ name: String(row.name), value: String(row.value) }))
    },
    subjectsWith(name) {
      return sql('SELECT subject FROM scorecard_fact WHERE name = ?').all(name).map((row) => String(row.subject))
    },
    putFact(subject, name, value) {
      sql('INSERT INTO scorecard_fact (subject, name, value) VALUES (?, ?, ?) ON CONFLICT(subject, name) DO UPDATE SET value = excluded.value WHERE value <> excluded.value').run(subject, name, value)
    },
    deleteFact(subject, name) {
      sql('DELETE FROM scorecard_fact WHERE subject = ? AND name = ?').run(subject, name)
    },
    renameRepo(from, to, { apply }) {
      // A dry run opens the store read-only, which runs no migration, so a file from before the scorecard holds no table to count.
      if (sql("SELECT 1 FROM sqlite_master WHERE name = 'scorecard_day'").get() === undefined) return 0
      // A store from before docketship#4098 holds no event table; a read-only dry run runs no migration.
      const hasEvents = sql("SELECT 1 FROM sqlite_master WHERE name = 'scorecard_event'").get() !== undefined
      // A store from before docketship#409 holds no audit event table.
      const hasAuditEvents = sql("SELECT 1 FROM sqlite_master WHERE name = 'scorecard_audit_event'").get() !== undefined
      const title = `title:${from}`
      const count = (text: string, ...args: string[]): number => Number(sql(text).get(...args)?.n ?? 0)
      const held =
        count('SELECT COUNT(*) AS n FROM scorecard_day WHERE repo = ?', from) +
        count(`SELECT COUNT(*) AS n FROM scorecard_seen WHERE ${names('event_key')}`, from) +
        (hasEvents ? count('SELECT COUNT(*) AS n FROM scorecard_event WHERE repo = ?', from) : 0) +
        (hasAuditEvents ? count('SELECT COUNT(*) AS n FROM scorecard_audit_event WHERE repo = ?', from) : 0) +
        count(`SELECT COUNT(*) AS n FROM scorecard_fact WHERE ${names('subject')} OR subject = ?`, from, title)
      if (!apply || held === 0) return held
      write(() => {
        // A day both names hold sums.
        sql(
          'INSERT INTO scorecard_day (repo, day, metric, hits, total, sum_ms) SELECT ?, day, metric, hits, total, sum_ms FROM scorecard_day WHERE repo = ? ON CONFLICT(repo, day, metric) DO UPDATE SET hits = hits + excluded.hits, total = total + excluded.total, sum_ms = sum_ms + excluded.sum_ms',
        ).run(to, from)
        sql('DELETE FROM scorecard_day WHERE repo = ?').run(from)
        // `OR REPLACE`: a key or fact the new name already holds stands for the same event.
        sql('UPDATE OR REPLACE scorecard_event SET repo = ? WHERE repo = ?').run(to, from)
        if (hasAuditEvents) sql('UPDATE OR REPLACE scorecard_audit_event SET repo = ? WHERE repo = ?').run(to, from)
        sql(`UPDATE OR REPLACE scorecard_event SET event_key = ${renamed('event_key')} WHERE instr(':' || event_key, ':' || ?1 || '#') > 0`).run(from, to)
        sql(`UPDATE OR REPLACE scorecard_seen SET event_key = ${renamed('event_key')} WHERE instr(':' || event_key, ':' || ?1 || '#') > 0`).run(from, to)
        sql(`UPDATE OR REPLACE scorecard_fact SET subject = ${renamed('subject')} WHERE instr(':' || subject, ':' || ?1 || '#') > 0`).run(from, to)
        sql("UPDATE OR REPLACE scorecard_fact SET subject = 'title:' || ?2 WHERE subject = 'title:' || ?1").run(from, to)
      })
      return held
    },
  }
}
