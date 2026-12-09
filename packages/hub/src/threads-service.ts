import { BadRequest, NotFound, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { ThreadsPort, ThreadVerb } from './agent-link.ts'
import { findPage, type FindOptions, type FindPage } from './find.ts'
import type { JournalReview, ReviewStarted } from './journal-service.ts'
import { ThreadsQuerySchema } from './schemas.ts'
import type { HeldThread } from './thread-store.ts'

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 100

/** The record id of a `POST /api/threads/{id}:<verb>` call; the REST middleware in app.ts puts it on `params.recordId`. */
const recordId = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a thread id: POST /api/threads/{id}:<verb>')
  return id
}

const FIND_OPTIONS: FindOptions<HeldThread> = { defaultLimit: DEFAULT_LIMIT, id: 'threadId', maxLimit: MAX_LIMIT, defaultSort: { updatedAt: -1 }, tieBreak: { threadId: 1 } }

/** The `threads` service: reads come from the held threads, each verb is a command to the agent that holds the thread and answers with that thread. */
export class ThreadsService {
  /** `afterDelete` runs once a delete reached the agent: the hub drops the thread's shared `adopted` record there (docketship#2229). */
  constructor(
    private readonly link: ThreadsPort,
    private readonly afterDelete?: (threadId: string) => Promise<unknown>,
    /** docketship#2339: the review verbs read the journal and start a thread. Absent: they answer 503. */
    private readonly review?: JournalReview,
  ) {}

  async find(params: Params): Promise<FindPage<Partial<HeldThread>>> {
    return findPage(await this.link.list(), ThreadsQuerySchema.parse(params.query ?? {}), FIND_OPTIONS)
  }

  async get(id: string): Promise<HeldThread> {
    const thread = await this.link.get(id)
    if (thread === undefined) throw new NotFound(`No thread ${id}`)
    return thread
  }

  /** Runs a verb and answers with the thread as it stands after it; `delete` answers with the record it removed, as Feathers `remove` does. */
  private async run(verb: ThreadVerb, params: Params, text?: string): Promise<HeldThread> {
    const id = recordId(params)
    const before = await this.get(id)
    await this.link.command(id, verb, text)
    if (verb === 'delete') await this.afterDelete?.(id)
    return verb === 'delete' ? before : ((await this.link.get(id)) ?? before)
  }

  async settle(_data: unknown, params: Params): Promise<HeldThread> {
    return this.run('settle', params)
  }
  async interrupt(_data: unknown, params: Params): Promise<HeldThread> {
    return this.run('interrupt', params)
  }
  async open(_data: unknown, params: Params): Promise<HeldThread> {
    return this.run('open', params)
  }
  async delete(_data: unknown, params: Params): Promise<HeldThread> {
    return this.run('delete', params)
  }
  async message(data: unknown, params: Params): Promise<HeldThread> {
    const text: unknown = typeof data === 'object' && data !== null && 'text' in data ? data.text : undefined
    if (typeof text !== 'string') throw new BadRequest('message needs a string text')
    return this.run('message', params, text)
  }

  /** docketship#2339: starts a review thread over this thread's journal. The thread need not be held by an agent: the journal outlives it. */
  async 'review-with-ai'(_data: unknown, params: Params): Promise<ReviewStarted> {
    return this.reviewer().ofThread(recordId(params), 'thread')
  }
  /** docketship#2339: starts a thread that proposes a change to the rule or brief behind this thread's worst steps. */
  async 'suggest-improvement'(_data: unknown, params: Params): Promise<ReviewStarted> {
    return this.reviewer().ofThread(recordId(params), 'improve')
  }

  private reviewer(): JournalReview {
    if (this.review === undefined) throw new Unavailable('This hub has no review threads')
    return this.review
  }
}
