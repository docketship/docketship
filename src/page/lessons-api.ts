// docketship#4076: the Lessons page reads `GET /api/lessons` and presses `:accept` and `:retire` on the hub, with the hub URL and bearer token the rows reads use (a page the hub serves rides its session cookie).
import type { LessonPolicy } from '../core/lesson.js'
import type { Lesson, LessonFacts } from '../ports/lesson-store.js'
import { bearerHeaders, readHubConfig, type HubConfig } from './hub-reads.js'
import { failureText } from './hub-writes.js'
import { failedText, fetchThroughRestart, HttpFailure } from './retry-after.js'

/** One lesson as the hub answers it. */
export type PageLesson = Omit<Lesson, 'seq'> & Pick<LessonFacts, 'distinctStories' | 'promotion'> & Pick<LessonPolicy, 'promoteAfter'>

export interface LessonsApi {
  /** Every stored lesson of every repo, in id order. */
  list(): Promise<PageLesson[]>
  /** Moves a `proposed` lesson to `active`. Throws the hub's message when refused. */
  accept(id: string): Promise<void>
  /** Retires a lesson. Throws the hub's message when refused. */
  retire(id: string): Promise<void>
}

/** The most lessons one `find` answers. */
const PAGE = 1000

export function createLessonsApi(config: () => HubConfig | null): LessonsApi {
  async function send(method: 'GET' | 'POST', path: string): Promise<unknown> {
    const hub = config()
    if (hub === null) throw new Error('This page has no hub to read lessons from: open the Lessons page on the hub')
    const url = `${hub.url.replace(/\/+$/, '')}${path}`
    const res = await fetchThroughRestart(url, { method, headers: { ...bearerHeaders(hub), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, ...(method === 'POST' ? { body: '{}' } : {}) })
    if (!res.ok) throw new HttpFailure(res.status, failureText(await res.json().catch(() => null)) ?? failedText(`${method} ${url}`, res))
    return res.json()
  }
  const press = async (id: string, verb: 'accept' | 'retire'): Promise<void> => void (await send('POST', `/api/lessons/${encodeURIComponent(id)}:${verb}`))
  return {
    async list() {
      const lessons: PageLesson[] = []
      for (;;) {
        const body = (await send('GET', `/api/lessons?$limit=${PAGE}&$skip=${lessons.length}`)) as { total: number; data: PageLesson[] }
        lessons.push(...body.data)
        if (body.data.length === 0 || lessons.length >= body.total) return lessons
      }
    },
    accept: (id) => press(id, 'accept'),
    retire: (id) => press(id, 'retire'),
  }
}

export const lessonsApi: LessonsApi = createLessonsApi(() => readHubConfig(document))
