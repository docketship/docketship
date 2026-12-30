// docketship#4095: the scorecard tables of the hub store. `src/adapters/hub-store.ts` implements it. Its writes run in their own transactions and announce nothing to `onCommit`.
import type { AuditEvent } from '../core/audit-drift.ts'
import type { AuditScoreRow } from '../core/audit-scores.ts'
import type { ScorecardDay, ScorecardDelta, ScorecardEvent } from '../core/scorecard.ts'

export interface ScorecardStore {
  /** Adds the delta to its day row when its `eventKey` is new, in one transaction with the key. Returns whether it wrote. */
  add(delta: ScorecardDelta): boolean
  /** True when a delta with this key was added. */
  counted(eventKey: string): boolean
  /** Every agent-metric day row, ascending by repo, day and metric. The audit scores are not among them: `audits` reads those. */
  days(): ScorecardDay[]
  /** The agent-metric day rows on or after `sinceDay` (a UTC `YYYY-MM-DD`), of `repo` (lowercase) when given, ascending by repo, day and metric. */
  window(query: { sinceDay: string; repo?: string }): ScorecardDay[]
  /** docketship#4098: the counted events on or after `sinceDay` of `repo` (lowercase), ascending by day, metric and number. A delta lists as an event when it carries a `number`; an event whose key was already counted is still listed, so a rerun of the backfill fills the events of days counted before this list existed. */
  events(query: { sinceDay: string; repo: string }): ScorecardEvent[]
  /** docketship#407: sets an audit score's day row to `row`. A gauge is read on a night, so a second measurement of the night replaces the first; it adds nothing to a count. */
  putAudit(row: AuditScoreRow): void
  /** docketship#407: the audit score rows on or after `sinceDay`, of `repo` (lowercase) when given, ascending by repo, day and metric. */
  audits(query: { sinceDay: string; repo?: string }): AuditScoreRow[]
  /** docketship#409: records an audit's launch or skipped launch for a night. The first `launched` event of a repo, day and audit stands; any other write replaces what the night held. */
  putAuditEvent(event: AuditEvent): void
  /** docketship#409: the audit events on or after `sinceDay`, of `repo` (lowercase) when given, ascending by day, repo and audit. */
  auditEvents(query: { sinceDay: string; repo?: string }): AuditEvent[]
  /** What a later event needs to know about `subject` (a PR's Fix records and merge day, a row's open wait), one value per name. */
  fact(subject: string, name: string): string | null
  facts(subject: string): Array<{ name: string; value: string }>
  /** Every subject that holds a fact called `name`, for the one read that loads a retry queue or the open waits. */
  subjectsWith(name: string): string[]
  putFact(subject: string, name: string, value: string): void
  deleteFact(subject: string, name: string): void
  /** Moves each day row, seen key and fact that names `from` to `to` (both lowercase `owner/name`), for `docketship repo-rename`. Returns the rows that name `from`; without `apply` it moves none. */
  renameRepo(from: string, to: string, opts: { apply: boolean }): number
}
