// #3298: `GET /api/sessions` lists the browser sign-ins the hub holds and `POST /api/sessions/{id}:revoke` ends one. A session is a record in the hub's store (`createPageSessions`, page.ts).
import { NotFound } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { PageSessions, SessionView } from './page.ts'

/** The id in `POST /api/sessions/{id}:revoke`. */
const sessionIdOf = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  return typeof id === 'string' ? id : ''
}

/** The record id of the session whose cookie made the request (`app.ts` puts it in `params.sessionId`); absent for a bearer token. */
const currentIdOf = (params: Params): string | undefined => {
  const id: unknown = 'sessionId' in params ? params.sessionId : undefined
  return typeof id === 'string' ? id : undefined
}

export class SessionsService {
  /** `sessions` is undefined when the hub serves no page, so it holds no browser sessions. */
  constructor(private readonly sessions: Pick<PageSessions, 'list' | 'revoke'> | undefined) {}

  async find(params: Params): Promise<{ sessions: SessionView[] }> {
    return { sessions: this.sessions === undefined ? [] : await this.sessions.list(currentIdOf(params)) }
  }

  /** Deletes the session's record; its cookie answers 401 from the next request on. Another session's cookie is untouched. */
  async revoke(_data: unknown, params: Params): Promise<{ id: string; revoked: true }> {
    const id = sessionIdOf(params)
    if (this.sessions === undefined || id === '' || !(await this.sessions.revoke(id))) throw new NotFound(`No session ${id}`)
    return { id, revoked: true }
  }
}
