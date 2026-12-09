// STL-7, STL-8: the hub's `rows/:id/path` service. A story's or epic's path through its state machine, built from the core transition entries the row log's daily archive (STL-4) holds for its subject.
// The route takes its id and its subject as `rows/:id/log` does; the steps come from `buildStoryPath` (packages/core/src/story-path.ts).
import { BadRequest } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { buildStoryPath, type PathSummary, type StoryPathStep } from '../../core/src/story-path.ts'
import { rowLogSubjectOf } from './rows/row-log.ts'
import { readRowLogArchive, type ArchivedEntry } from './rows/row-log-archive.ts'
import { RowIdSchema } from './schemas.ts'

/** The archive's entries of `subject` at or after `since` (an ISO time), oldest first. */
export type RowPathReader = (subject: string, since: string) => Promise<readonly ArchivedEntry[]>

/** The reader over the archive in `dir`. `warn` receives the archive reader's skipped-line warnings. A directory that does not exist reads as no entries. */
export const rowPathReader = (dir: string, warn?: (message: string) => void): RowPathReader => (subject, since) => readRowLogArchive(dir, { subject, since }, warn)

/** How far back the route reads the archive. */
const ROW_PATH_DAYS = 90
const DAY_MS = 86_400_000

export interface RowPathResult {
  subject: string
  /** The row id's kind: a story or an epic; null for a pull request, a hand thread or an env row. */
  kind: 'story' | 'epic' | null
  current: string | null
  steps: StoryPathStep[]
  /** The current phase with its time to the hub's clock, the time in each bucket, and the loops (STL-8). */
  summary: PathSummary
}

export class RowPathService {
  constructor(
    private readonly read: RowPathReader,
    private readonly now: () => number,
  ) {}

  /** `GET /api/rows/{id}/path`. The id is a subject key (`story:owner/repo#7`), URL-encoded as the page sends it for the row log. */
  async find(params: Params): Promise<RowPathResult> {
    const raw: unknown = params.route?.id
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('A row id is required: GET /api/rows/{id}/path')
    let key: string
    try {
      key = decodeURIComponent(raw)
    } catch {
      throw new BadRequest('The row id in the path is not valid URL encoding')
    }
    const parsed = RowIdSchema.safeParse(key)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'The row id is not a subject key')
    const subject = rowLogSubjectOf(parsed.data)
    const entries = await this.read(subject, new Date(this.now() - ROW_PATH_DAYS * DAY_MS).toISOString())
    const { current, steps, summary } = buildStoryPath(entries, this.now())
    const prefix = parsed.data.slice(0, parsed.data.indexOf(':'))
    return { subject, kind: prefix === 'story' || prefix === 'epic' ? prefix : null, current, steps, summary }
  }
}
