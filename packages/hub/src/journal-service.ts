// docketship#2339 (reqts/thread-replay.md, story 5): the hub routes over the event journal. `GET /api/threads/{id}/replay/export` renders one thread's events, `GET /api/journal` filters events across
// threads and renders the result the same way, and the review verbs start a T3 thread whose first message carries an export. A hub with no journal answers 503 on each.
import { BadRequest, NotFound, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { z } from 'zod'
import { ownRepo } from '../../../src/core/own-repo.ts'
import {
  BRIEF_EXPORT_CHARS,
  DEFAULT_BRIEF_EVENTS,
  describeFilter,
  eventsJsonl,
  filterEvents,
  journalMarkdown,
  JournalQuerySchema,
  JournalReviewDataSchema,
  reviewBrief,
  reviewTitle,
  threadMarkdown,
  ThreadExportQuerySchema,
  type JournalReviewData,
  type ReviewMode,
} from './journal-export.ts'
import type { Journal, JournalEvent } from './journal.ts'

/** Starts a review thread on this hub's machine and answers with its thread id (absent when the agent did not name one). */
export interface ReviewLauncher {
  start(input: { title: string; brief: string; repo: string }): Promise<string | undefined>
}

export interface ReviewStarted {
  threadId: string | null
  title: string
  /** Events the brief's export carries. */
  events: number
}

const NO_JOURNAL = 'This hub keeps no journal: start it with a journal directory'

const idOf = (params: Params, what: string): string => {
  const raw: unknown = 'recordId' in params ? params.recordId : params.route?.id
  if (typeof raw !== 'string' || raw === '') throw new BadRequest(`${what} needs a thread id`)
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new BadRequest('The thread id in the path is not valid URL encoding')
  }
}

const parse = <T extends z.ZodType>(schema: T, value: unknown): z.infer<T> => {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new BadRequest('Invalid query', { issues: parsed.error.issues })
  return parsed.data
}

/** The review threads: reads the journal, renders an export into a brief and starts the thread. */
export class JournalReview {
  constructor(
    private readonly journal: Journal | undefined,
    private readonly launcher: ReviewLauncher | undefined,
  ) {}

  private ready(): { journal: Journal; launcher: ReviewLauncher } {
    if (this.journal === undefined) throw new Unavailable(NO_JOURNAL)
    if (this.launcher === undefined) throw new Unavailable('This hub has no launch configuration, so it starts no review thread')
    return { journal: this.journal, launcher: this.launcher }
  }

  /** "Review with AI" (mode `thread`) and "Suggest improvement" (mode `improve`) on one thread. */
  async ofThread(threadId: string, mode: Extract<ReviewMode, 'thread' | 'improve'>): Promise<ReviewStarted> {
    const { journal, launcher } = this.ready()
    const events = await journal.readThread(threadId)
    if (events.length === 0) throw new NotFound(`No journal events for thread ${threadId}`)
    const scope = `thread ${threadId}`
    const brief = reviewBrief(mode, scope, threadMarkdown(threadId, events, { maxChars: BRIEF_EXPORT_CHARS }))
    const title = reviewTitle(mode, scope)
    return { threadId: (await launcher.start({ title, brief, repo: ownRepo() })) ?? null, title, events: events.length }
  }

  /** "Review all of this kind": one thread over the events a filter matches. */
  async ofFilter(data: JournalReviewData): Promise<ReviewStarted> {
    const { journal, launcher } = this.ready()
    const { repo, ...filter } = data
    const result = filterEvents(await journal.readSince(filter.since), { ...filter, limit: filter.limit ?? DEFAULT_BRIEF_EVENTS })
    if (result.total === 0) throw new NotFound(`No journal events match ${describeFilter(filter)}`)
    const scope = describeFilter(filter)
    const brief = reviewBrief('kind', scope, journalMarkdown(result, filter, { maxChars: BRIEF_EXPORT_CHARS }))
    const title = reviewTitle('kind', scope)
    return { threadId: (await launcher.start({ title, brief, repo: repo ?? ownRepo() })) ?? null, title, events: result.events.length }
  }
}

/** `threads/:id/replay/export`: one thread's journal as markdown (the default), JSONL or JSON. */
export class ThreadExportService {
  constructor(private readonly journal: Journal | undefined) {}

  async find(params: Params): Promise<string | { threadId: string; events: JournalEvent[] }> {
    if (this.journal === undefined) throw new Unavailable(NO_JOURNAL)
    const threadId = idOf(params, 'GET /api/threads/{id}/replay/export')
    const { format = 'markdown' } = parse(ThreadExportQuerySchema, params.query ?? {})
    const events = await this.journal.readThread(threadId)
    if (events.length === 0) throw new NotFound(`No journal events for thread ${threadId}`)
    if (format === 'jsonl') return eventsJsonl(events)
    if (format === 'json') return { threadId, events }
    return threadMarkdown(threadId, events)
  }
}

/** `journal`: the cross-thread query, and the review of what it matches. */
export class JournalService {
  constructor(
    private readonly journal: Journal | undefined,
    private readonly reviews: JournalReview,
  ) {}

  async find(params: Params): Promise<string | { total: number; threads: number; events: JournalEvent[] }> {
    if (this.journal === undefined) throw new Unavailable(NO_JOURNAL)
    const { format = 'json', ...filter } = parse(JournalQuerySchema, params.query ?? {})
    const result = filterEvents(await this.journal.readSince(filter.since), filter)
    if (format === 'jsonl') return eventsJsonl(result.events)
    if (format === 'markdown') return journalMarkdown(result, filter)
    return result
  }

  async review(data: unknown): Promise<ReviewStarted> {
    return this.reviews.ofFilter(parse(JournalReviewDataSchema, data ?? {}))
  }
}
