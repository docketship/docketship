// docketship#4162: the hub's `scorecard` service. `POST /api/scorecard:backfill` re-reads each open PR row through the hub's own GitHub read-back (`HubGithub.readBack`), so the
// PR rows are written by the process that serves them and its `onCommit` listeners fire. The CLI that used to open `hub.sqlite` from its own process called nothing in the hub.
// docketship#4095: a request that names a day-row window also has the hub write the scorecard's day rows for it (`reqts/agent-scorecard.md`).
import { BadRequest } from '@feathersjs/errors'
import type { AuditEvent } from '../../../src/core/audit-drift.ts'
import { dayOf, type ScorecardDay, type ScorecardEvent } from '../../../src/core/scorecard.ts'
import type { MirrorPr } from '../../../src/github-mirror/types.ts'
import type { HubGithub } from './github.ts'
import { serviceSchemas } from './schemas.ts'

export interface ScorecardDeps {
  /** The repos the hub serves. */
  repos(): string[]
  /** One repo's PR rows as the hub holds them. */
  prs(repo: string): Promise<MirrorPr[]>
  readBack: HubGithub['readBack']
  /** docketship#4095: writes the scorecard's day rows for the `sinceDays` days ending at `until` (absent: the hub's now). Absent dep: the hub keeps no day rows, so a request naming a window answers 400. */
  /** docketship#4097: the day rows on or after `sinceDay`, of `repo` when given. Absent: the hub keeps no day rows, and a read answers none. */
  rows?: (query: { sinceDay: string; repo?: string }) => ScorecardDay[]
  /** docketship#4098: the counted events on or after `sinceDay` of `repo` (lowercase). Absent: the hub keeps none, and a read answers none. */
  events?: (query: { sinceDay: string; repo: string }) => ScorecardEvent[]
  /** docketship#409: the audit launches and skipped launches on or after `sinceDay` of `repo` (lowercase). Absent: the hub keeps none, and a read answers none. */
  auditEvents?: (query: { sinceDay: string; repo: string }) => AuditEvent[]
  /** The hub's clock. */
  now?: () => number
  dayRows?: (window: { sinceDays: number; until?: Date }) => Promise<{ dayRows: number; failed: string[] }>
}

export class ScorecardService {
  constructor(private readonly deps: ScorecardDeps) {}

  /** docketship#4097: the day rows for the last `days` UTC days ending today (default 14), oldest first within each repo. The query is validated by the schema hook. */
  async find(params?: { query?: { repo?: string; days?: number; events?: 'true' | 'false' } }): Promise<{ rows: ScorecardDay[]; events?: ScorecardEvent[]; auditEvents?: AuditEvent[] }> {
    const days = params?.query?.days ?? 14
    const repo = params?.query?.repo?.toLowerCase()
    const withEvents = params?.query?.events === 'true'
    // docketship#4098: a window of events is one repo's, so a request for the whole fleet's cannot grow with the PR count of every repo.
    if (withEvents && repo === undefined) throw new BadRequest('events=true needs repo')
    const today = (this.deps.now ?? Date.now)()
    const sinceDay = dayOf(new Date(today - (days - 1) * 86_400_000).toISOString())
    const rows = this.deps.rows?.({ sinceDay, ...(repo === undefined ? {} : { repo }) }) ?? []
    return withEvents && repo !== undefined ? { rows, events: this.deps.events?.({ sinceDay, repo }) ?? [], auditEvents: this.deps.auditEvents?.({ sinceDay, repo }) ?? [] } : { rows }
  }

  async backfill(data: unknown): Promise<{ read: number; wrote: number; dayRows: number; failed: string[] }> {
    const parsed = serviceSchemas.scorecard.backfill.data.safeParse(data ?? {})
    if (!parsed.success) throw new BadRequest('backfill takes { dryRun?: boolean, sinceDays?: number, until?: string }', { issues: parsed.error.issues })
    let read = 0
    let wrote = 0
    const failed: string[] = []
    for (const repo of this.deps.repos()) {
      const open = (await this.deps.prs(repo)).filter((pr) => pr.state === 'open')
      read += open.length
      if (parsed.data.dryRun === true || open.length === 0) continue
      const outcome = await this.deps.readBack(repo, open.map((pr) => ({ kind: 'pr' as const, number: pr.number })))
      failed.push(...outcome.failed)
      const after = new Map((await this.deps.prs(repo)).map((pr) => [pr.number, pr]))
      wrote += open.filter((pr) => typeof after.get(pr.number)?.ext?.humanCommits === 'number').length
    }
    let dayRows = 0
    if (parsed.data.sinceDays !== undefined && parsed.data.dryRun !== true) {
      if (this.deps.dayRows === undefined) throw new BadRequest('this hub keeps no scorecard day rows')
      const written = await this.deps.dayRows({ sinceDays: parsed.data.sinceDays, ...(parsed.data.until === undefined ? {} : { until: new Date(parsed.data.until) }) })
      dayRows = written.dayRows
      failed.push(...written.failed)
    }
    return { read, wrote, dayRows, failed }
  }
}
