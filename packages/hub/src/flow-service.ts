// STL-9: the hub's `flow` service. The flow of the stories (or epics) across the row log's daily archive (STL-4): which moves happened most, which outcomes the stories loop on, and which stories loop now.
// One archive read, grouped by subject; `buildFlow` (packages/core/src/story-flow.ts) runs `buildStoryPath` for each.
import type { Params } from '@feathersjs/feathers'
import { buildFlow, type Flow } from '../../core/src/story-flow.ts'
import { readRowLogArchive, type ArchivedEntry } from './rows/row-log-archive.ts'

/** The archive's entries of every subject at or after `since` (an ISO time), oldest first. */
export type RowFlowReader = (since: string) => Promise<readonly ArchivedEntry[]>

/** The reader over the archive in `dir`. `warn` receives the archive reader's skipped-line warnings. A directory that does not exist reads as no entries. */
export const rowFlowReader = (dir: string, warn?: (message: string) => void): RowFlowReader => (since) => readRowLogArchive(dir, { since }, warn)

/** How far back the route reads when the query gives no `since`. */
const FLOW_DAYS = 30
const DAY_MS = 86_400_000

interface FlowQuery {
  since?: string
  repo?: string
  kind?: 'story' | 'epic'
}

export class FlowService {
  constructor(
    private readonly read: RowFlowReader,
    private readonly now: () => number,
  ) {}

  /** `GET /api/flow?since=<iso>&repo=<owner/repo>&kind=story|epic`. The query is validated by the service schema before it reaches here. */
  async find(params: Params): Promise<Flow> {
    const query: FlowQuery = params.query ?? {}
    const since = query.since ?? new Date(this.now() - FLOW_DAYS * DAY_MS).toISOString()
    const entries = await this.read(since)
    const kept = query.repo === undefined ? entries : entries.filter((entry) => entry.subject.startsWith(`${query.repo}#`))
    return buildFlow(kept, this.now(), query.kind === undefined ? {} : { kind: query.kind })
  }
}
