// docketship#4070: the hub's `lessons` service (reqts/lessons.md § The hub stores lessons and the CLI prints one).
// `GET /api/lessons/{id}` reads one row, `GET /api/lessons` lists rows by repo and state, `POST /api/lessons` adds a row (an identical `text` and `repo` returns the stored row with `seen` + 1), and
// `PATCH /api/lessons/{id}` stores a `state`. An edit of an append-only field answers 422. The counters, `last_used_at` and `deadline_at` are code's alone (#4071, #4073, #4074), so a PATCH that names one also answers 422.
// docketship#4073: `POST /api/lessons/{id}:fetch` reads one row and records the use (`last_used_at` and a `fetched` event); a GET records nothing.
// docketship#4076: `POST /api/lessons/{id}:accept` moves a `proposed` lesson to `active` and refuses every other state, so a page that is behind cannot bring a replaced or retired lesson back.
// docketship#4075: `POST /api/lessons/{id}:promote` opens the lesson's rule PR and `:retire` retires it (`lesson-promotion.ts`). A read also answers the lesson's distinct helped stories and its rule PR.
// docketship#4585: a read answers `promoteAfter`, the threshold of the lesson's repo, so `lesson rows --check` holds each lesson to the policy the rows use.
import { BadRequest, Conflict, NotFound, NotImplemented, Unprocessable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { LessonPolicy } from '../../../src/core/lesson.ts'
import type { Lesson, LessonLaunch, LessonPromotion, LessonStore } from '../../../src/ports/lesson-store.ts'
import type { LessonPromotions, Promoted } from './lesson-promotion.ts'
import { serviceSchemas } from './schemas.ts'

/** Rows `find` answers when the query names no `$limit`. */
const DEFAULT_LIMIT = 100
/** The most rows one `find` answers. */
const MAX_LIMIT = 1000

/** Fields the schema fixes at insert, in the stored and the camel-case spelling. */
const APPEND_ONLY = ['text', 'title', 'repo', 'paths', 'source', 'supersedes', 'created_at', 'createdAt'] as const
/** Fields only code moves: the id, the counters, the two time columns and the replacement of a superseded lesson. */
const CODE_ONLY = ['id', 'seq', 'seen', 'helped', 'harmed', 'last_used_at', 'lastUsedAt', 'deadline_at', 'deadlineAt', 'superseded_by', 'supersededBy'] as const

const ID = /^L-[1-9][0-9]*$/

type LessonView = Omit<Lesson, 'seq'> & { distinctStories: number; promotion: LessonPromotion | null; launch: LessonLaunch | null; promoteAfter: LessonPolicy['promoteAfter'] }

export class LessonsService {
  constructor(
    private readonly store: LessonStore | undefined,
    private readonly now: () => number,
    private readonly policy: (repo: string) => LessonPolicy,
    private readonly promotions?: LessonPromotions,
  ) {}

  private viewOf({ seq: _seq, ...lesson }: Lesson): LessonView {
    const facts = this.lessons().facts(lesson.id)
    return { ...lesson, distinctStories: facts?.distinctStories ?? 0, promotion: facts?.promotion ?? null, launch: facts?.launch ?? null, promoteAfter: this.policy(lesson.repo).promoteAfter }
  }

  /** The id a record verb names, and the verbs behind it: Feathers hands a custom method its id as `params.recordId`. */
  private verbTarget(data: unknown, params: Params, verb: 'promote' | 'retire'): { id: string; verbs: LessonPromotions } {
    if (!serviceSchemas.lessons[verb].data.safeParse(data ?? {}).success) throw new BadRequest(`POST /api/lessons/{id}:${verb} takes an empty body`)
    const id: unknown = 'recordId' in params ? params.recordId : undefined
    if (typeof id !== 'string' || !ID.test(id)) throw new NotFound(`No lesson ${String(id ?? '')}`)
    this.lessons()
    if (this.promotions === undefined) throw new NotImplemented('This hub cannot promote or retire lessons')
    return { id, verbs: this.promotions }
  }

  async promote(data: unknown, params: Params): Promise<LessonView & Pick<Promoted, 'pr' | 'rulePath'>> {
    const { id, verbs } = this.verbTarget(data, params, 'promote')
    const { lesson, pr, rulePath } = await verbs.promote(id)
    return { ...this.viewOf(lesson), pr, rulePath }
  }

  /** A repeated press finds the lesson `active` and answers it. The read and the write are synchronous, so no curator write lands between them. */
  async accept(data: unknown, params: Params): Promise<LessonView> {
    if (!serviceSchemas.lessons.accept.data.safeParse(data ?? {}).success) throw new BadRequest('POST /api/lessons/{id}:accept takes an empty body')
    const id: unknown = 'recordId' in params ? params.recordId : undefined
    const lesson = typeof id === 'string' && ID.test(id) ? this.lessons().get(id) : undefined
    if (lesson === undefined) throw new NotFound(`No lesson ${String(id ?? '')}`)
    if (lesson.state === 'active') return this.viewOf(lesson)
    if (lesson.state !== 'proposed') throw new Conflict(`${lesson.id} is ${lesson.state}, so it cannot be accepted`)
    return this.viewOf(this.lessons().setState(lesson.id, 'active') ?? lesson)
  }

  async retire(data: unknown, params: Params): Promise<LessonView> {
    const { id, verbs } = this.verbTarget(data, params, 'retire')
    return this.viewOf(await verbs.retire(id))
  }

  private lessons(): LessonStore {
    if (this.store === undefined) throw new NotImplemented('This hub has no hub store to keep lessons in')
    return this.store
  }

  async find(params: Params): Promise<{ total: number; limit: number; skip: number; data: LessonView[] }> {
    const query = serviceSchemas.lessons.find.query.parse(params.query ?? {})
    const limit = Math.min(query.$limit ?? DEFAULT_LIMIT, MAX_LIMIT)
    const skip = query.$skip ?? 0
    const filter = { ...(query.repo === undefined ? {} : { repo: query.repo }), ...(query.state === undefined ? {} : { state: query.state }) }
    if (query.carried !== undefined) return this.carried(filter, limit, skip)
    const { lessons, total } = this.lessons().list({ ...filter, limit, skip })
    return { total, limit, skip, data: lessons.map((lesson) => this.viewOf(lesson)) }
  }

  /** docketship#4076: the lessons a brief carried, in id order, each with the briefs that carried it. */
  private carried(filter: { repo?: string; state?: Lesson['state'] }, limit: number, skip: number): { total: number; limit: number; skip: number; data: Array<LessonView & { carriedBy: Array<{ story: string; threadId: string }> }> } {
    const store = this.lessons()
    const by = new Map<string, Array<{ story: string; threadId: string }>>()
    for (const { lessonId, story, threadId } of store.carriedBriefs()) by.set(lessonId, [...(by.get(lessonId) ?? []), { story, threadId }])
    const matching = [...by.keys()].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))).flatMap((id) => {
      const lesson = store.get(id)
      return lesson === undefined || (filter.repo !== undefined && lesson.repo !== filter.repo) || (filter.state !== undefined && lesson.state !== filter.state) ? [] : [lesson]
    })
    return { total: matching.length, limit, skip, data: matching.slice(skip, skip + limit).map((lesson) => ({ ...this.viewOf(lesson), carriedBy: by.get(lesson.id) ?? [] })) }
  }

  async get(id: string): Promise<LessonView> {
    const lesson = ID.test(id) ? this.lessons().get(id) : undefined
    if (lesson === undefined) throw new NotFound(`No lesson ${id}`)
    return this.viewOf(lesson)
  }

  /** `POST /api/lessons/{id}:fetch`: Feathers hands a record verb its id as `params.recordId`. */
  async fetch(data: unknown, params: Params): Promise<LessonView> {
    const parsed = serviceSchemas.lessons.fetch.data.safeParse(data ?? {})
    if (!parsed.success) throw new BadRequest('body is empty or holds a threadId of 1 to 300 characters', { issues: parsed.error.issues })
    const id: unknown = 'recordId' in params ? params.recordId : undefined
    if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a lesson id: POST /api/lessons/{id}:fetch')
    const lesson = ID.test(id) ? this.lessons().fetched(id, { threadId: parsed.data.threadId ?? null, now: this.now() }) : undefined
    if (lesson === undefined) throw new NotFound(`No lesson ${id}`)
    return this.viewOf(lesson)
  }

  async create(data: unknown): Promise<LessonView> {
    const parsed = serviceSchemas.lessons.create.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a text of 1 to 240 characters and a repo; state is one of proposed, active, promoting, promoted, superseded, retired', { issues: parsed.error.issues })
    const { text, repo, title, paths, source, state } = parsed.data
    const { lesson } = this.lessons().add({ text, repo, title: title ?? text, paths: paths ?? [], source: source ?? {}, state: state ?? 'proposed', now: this.now() })
    return this.viewOf(lesson)
  }

  async patch(id: string, data: unknown, _params?: Params): Promise<LessonView> {
    const body: Record<string, unknown> = typeof data === 'object' && data !== null && !Array.isArray(data) ? { ...data } : {}
    const appendOnly = APPEND_ONLY.filter((field) => field in body)
    if (appendOnly.length > 0) throw new Unprocessable(`${appendOnly.join(', ')} ${appendOnly.length === 1 ? 'is' : 'are'} append-only: a lesson's text, title, repo, paths, source, supersedes and created_at never change`)
    const codeOnly = CODE_ONLY.filter((field) => field in body)
    if (codeOnly.length > 0) throw new Unprocessable(`${codeOnly.join(', ')} can only be updated by hub code, not through this route`)
    const parsed = serviceSchemas.lessons.patch.data.safeParse(body)
    if (!parsed.success) throw new BadRequest('body needs a state: one of proposed, active, promoting, promoted, superseded, retired', { issues: parsed.error.issues })
    const lesson = ID.test(id) ? this.lessons().setState(id, parsed.data.state) : undefined
    if (lesson === undefined) throw new NotFound(`No lesson ${id}`)
    return this.viewOf(lesson)
  }
}
