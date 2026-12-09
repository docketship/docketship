// STL-10: the hub's `rows/:id/lifecycle` and `lifecycle` services. A story's lifecycle (stages, processing labels, moves, inner loops, flags) and the summary over all stories, both built from the core transition
// entries of the row log's daily archive (STL-4). The routes take their ids and queries as `rows/:id/path` and `flow` do; the builders are in packages/core/src/story-lifecycle.ts.
import { BadRequest } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { kindOf, isRowSubject } from '../../core/src/story-flow.ts'
import { buildLifecycleSummary, buildStoryLifecycle, type LifecycleSummary, type StoryLifecycle } from '../../core/src/story-lifecycle.ts'
import type { StoryPathEntry } from '../../core/src/story-path.ts'
import type { RowFlowReader } from './flow-service.ts'
import type { RowPathReader } from './row-path-service.ts'
import { rowLogSubjectOf } from './rows/row-log.ts'
import { RowIdSchema } from './schemas.ts'

/** How far back `rows/:id/lifecycle` reads the archive, and the default for `lifecycle`. */
const ROW_LIFECYCLE_DAYS = 90
const LIFECYCLE_DAYS = 30
const DAY_MS = 86_400_000

export interface RowLifecycleResult extends StoryLifecycle {
  /** The subject key's log subject, also when the archive holds no entries for it. */
  subject: string
  /** The row id's kind; null for a pull request, a hand thread or an env row. */
  kind: 'story' | 'epic' | null
}

export class RowLifecycleService {
  constructor(
    private readonly read: RowPathReader,
    private readonly now: () => number,
  ) {}

  /** `GET /api/rows/{id}/lifecycle`. The id is a subject key (`story:owner/repo#7`), URL-encoded. */
  async find(params: Params): Promise<RowLifecycleResult> {
    const raw: unknown = params.route?.id
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('A row id is required: GET /api/rows/{id}/lifecycle')
    let key: string
    try {
      key = decodeURIComponent(raw)
    } catch {
      throw new BadRequest('The row id in the path is not valid URL encoding')
    }
    const parsed = RowIdSchema.safeParse(key)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'The row id is not a subject key')
    const subject = rowLogSubjectOf(parsed.data)
    const entries = await this.read(subject, new Date(this.now() - ROW_LIFECYCLE_DAYS * DAY_MS).toISOString())
    const prefix = parsed.data.slice(0, parsed.data.indexOf(':'))
    return { ...buildStoryLifecycle(entries, this.now()), subject, kind: prefix === 'story' || prefix === 'epic' ? prefix : null }
  }
}

interface LifecycleQuery {
  since?: string
  repo?: string
}

export class LifecycleService {
  constructor(
    private readonly read: RowFlowReader,
    private readonly now: () => number,
    /** The titles of the stories the hub holds as rows, by log subject (`owner/repo#N`). Absent: the stage cards carry no title. */
    private readonly titles?: () => Promise<ReadonlyMap<string, string>>,
  ) {}

  /** `GET /api/lifecycle?since=<iso>&repo=<owner/repo>`: the summary over the stories of the archive. The query is validated by the service schema before it reaches here. */
  async find(params: Params): Promise<LifecycleSummary> {
    const query: LifecycleQuery = params.query ?? {}
    const since = query.since ?? new Date(this.now() - LIFECYCLE_DAYS * DAY_MS).toISOString()
    const entries = await this.read(since)
    const bySubject = new Map<string, StoryPathEntry[]>()
    for (const entry of entries) {
      if (!isRowSubject(entry.subject) || (query.repo !== undefined && !entry.subject.startsWith(`${query.repo}#`))) continue
      const group = bySubject.get(entry.subject)
      if (group === undefined) bySubject.set(entry.subject, [entry])
      else group.push(entry)
    }
    const lifecycles = [...bySubject.values()].filter((group) => kindOf(group) === 'story').map((group) => buildStoryLifecycle(group, this.now()))
    const summary = buildLifecycleSummary(lifecycles, this.now())
    const titles = this.titles === undefined || summary.stages === undefined ? undefined : await this.titles()
    if (titles === undefined || summary.stages === undefined) return summary
    return { ...summary, stages: summary.stages.map((stage) => ({ ...stage, stories: stage.stories.map((story) => { const title = titles.get(story.subject); return title === undefined ? story : { ...story, title } }) })) }
  }
}
