// #2112: the hub's `rows/:id/log` service. The bridges append row log entries to the shared store (packages/hub/src/rows/shared-row-log.ts); the hub reads
// them through its read-only view of the bridge's keys. `?format=text` answers the page's text form: one line per entry and a trailing newline,
// or an empty body for an empty log, as the bridge's route does.
import { randomUUID } from 'node:crypto'
import { BadRequest, NotImplemented } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { logArgs, rowLogSubjectOf, rowLogText, type RowLogEntry } from './rows/row-log.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { RowWrites } from './row-writes.ts'
import { RowIdSchema, RowLogAllQuerySchema, RowLogQuerySchema, serviceSchemas } from './schemas.ts'

export type RowLogReader = (subject: string) => Promise<readonly RowLogEntry[]>

type RowLogLayerName = 'core' | 'action' | 'automation'

/** The filter of `GET /api/row-log`. */
interface AllRowLogQuery {
  since?: string
  until?: string
  subjectPrefix?: string
  layers?: readonly RowLogLayerName[]
  /** #4191: keep only each subject's newest entry of each layer. */
  latest?: boolean
}

export type AllRowLogReader = (query: AllRowLogQuery) => Promise<ReadonlyArray<{ subject: string; entry: RowLogEntry }>>

export interface RowLogResult {
  subject: string
  entries: readonly RowLogEntry[]
}

/** What a marker write needs: the row it names, and the hub's writes. */
export interface MarkerWrites {
  writes: RowWrites | undefined
  row(id: string): Promise<PageRow>
}

export class RowLogService {
  constructor(
    private readonly read: RowLogReader,
    private readonly marker?: MarkerWrites,
  ) {}

  /**
   * `POST /api/rows/{id}/log` (docketship#2229): an `issue-status` thread reports the marker write it made, and the row's log holds it as an `action` attempt, as the bridge's
   * `POST /api/rows/{subject}/marker-writes` does. Answers with the entry the log then holds last.
   */
  async create(data: unknown, params: Params): Promise<RowLogEntry> {
    const raw: unknown = params.route?.id
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('A row id is required: POST /api/rows/{id}/log')
    const parsed = serviceSchemas['rows/:id/log'].create.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a status string and an outcome of accepted or failed', { issues: parsed.error.issues })
    const started = performance.now()
    const writes = this.marker?.writes
    if (this.marker === undefined || writes === undefined) throw new NotImplemented('This hub has no shared store to write the row log to')
    const row = await this.marker.row(raw)
    const { outcome, text, ...marker } = parsed.data
    const entry = await writes.recordAttempt(rowLogSubjectOf(row.key), {
      op: 'issue-status',
      requestId: randomUUID(),
      actor: 'automation',
      durationMs: Math.round(performance.now() - started),
      rowAtClick: { section: row.presentation.section, label: row.presentation.label, actions: row.presentation.actions.map((action) => action.op) },
      args: logArgs(marker),
      outcome,
      httpStatus: outcome === 'accepted' ? 200 : 500,
      ...(outcome === 'failed' ? { error: text ?? 'the marker write failed' } : {}),
    })
    if (entry === undefined) throw new NotImplemented('The row log was written but could not be read back')
    return entry
  }

  /** The log as `{ subject, entries }`; with `format=text`, a string the REST formatter sends as text/plain. */
  async find(params: Params): Promise<RowLogResult | string> {
    const raw: unknown = params.route?.id
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('A row id is required: GET /api/rows/{id}/log')
    const query = RowLogQuerySchema.parse(params.query ?? {})
    // Feathers hands over the path segment as sent: the page encodes the row key with encodeURIComponent.
    let key: string
    try {
      key = decodeURIComponent(raw)
    } catch {
      throw new BadRequest('The row id in the path is not valid URL encoding')
    }
    const parsed = RowIdSchema.safeParse(key)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'The row id is not a subject key')
    // The row key maps to the log's internal subject (`owner/repo#N` for a story or epic).
    const subject = rowLogSubjectOf(parsed.data)
    const entries = await this.read(subject)
    if (query.format === 'text') {
      const text = rowLogText(entries)
      return text === '' ? text : `${text}\n`
    }
    return { subject, entries }
  }
}

/** docketship#3881: `GET /api/row-log`, the row log of every subject, for the commands that audit the whole log (`audit`, `audit-daily`, `row-log audit`). */
export class AllRowLogService {
  constructor(private readonly read: AllRowLogReader) {}

  async find(params: Params): Promise<{ entries: ReadonlyArray<{ subject: string; entry: RowLogEntry }> }> {
    const parsed = RowLogAllQuerySchema.safeParse(params.query ?? {})
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'The row-log query is not valid', { issues: parsed.error.issues })
    const { layers, since, until, subjectPrefix, latest } = parsed.data
    return {
      entries: await this.read({
        ...(since === undefined ? {} : { since }),
        ...(until === undefined ? {} : { until }),
        ...(subjectPrefix === undefined ? {} : { subjectPrefix }),
        ...(layers === undefined ? {} : { layers: layers.split(',') as RowLogLayerName[] }),
        ...(latest === undefined ? {} : { latest: true }),
      }),
    }
  }
}
