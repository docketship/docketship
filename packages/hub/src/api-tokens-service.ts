// #3300: `GET /api/api-tokens` lists the named API tokens, `POST /api/api-tokens` creates one and `POST /api/api-tokens/{id}:revoke` deletes one. Only a session reaches these routes (`auth-routes.ts`).
import { BadRequest, NotFound } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { ApiTokenView, ApiTokens } from './api-tokens.ts'
import { serviceSchemas } from './schemas.ts'

/** The id in `POST /api/api-tokens/{id}:revoke`. */
const tokenIdOf = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  return typeof id === 'string' ? id : ''
}

export class ApiTokensService {
  /** `onRevoked` runs after a token is deleted: the agent link ends the sockets that token opened (docketship#3). */
  constructor(private readonly tokens: ApiTokens, private readonly onRevoked: (id: string) => void = () => undefined) {}

  async find(): Promise<{ tokens: ApiTokenView[] }> {
    return { tokens: await this.tokens.list() }
  }

  /** The answer carries the token text; no later read does. */
  async create(data: unknown): Promise<ApiTokenView & { token: string }> {
    const parsed = serviceSchemas['api-tokens'].create.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a name string and a scope of read or write', { issues: parsed.error.issues })
    const { token, view } = await this.tokens.create(parsed.data.name, parsed.data.scope)
    return { ...view, token }
  }

  async revoke(_data: unknown, params: Params): Promise<{ id: string; revoked: true }> {
    const id = tokenIdOf(params)
    if (id === '' || !(await this.tokens.revoke(id))) throw new NotFound(`No API token ${id}`)
    this.onRevoked(id)
    return { id, revoked: true }
  }
}
