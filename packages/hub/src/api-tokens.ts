// #3300: named API tokens for scripts. The owner creates one with a write on a session (`POST /api/api-tokens`; the Settings card that calls it is a follow-up story), sees it once, and revokes it by id.
// The hub keeps a SHA-256 digest per token in the `api-tokens` record set and never the token itself, so a copy of the store cannot call the hub.
import { createHash, randomBytes } from 'node:crypto'
import type { RecordSets } from '../../../src/state/state-store.ts'

const API_TOKENS_SET = 'api-tokens'

/** `read` reaches the GET routes of the table; `write` also reaches the verbs and writes (`auth-routes.ts`). */
type ApiTokenScope = 'read' | 'write'

interface ApiTokenRecord {
  name: string
  scope: ApiTokenScope
  createdAt: string
}

/** What `GET /api/api-tokens` lists: no token text, only its digest as the id. */
export interface ApiTokenView extends ApiTokenRecord {
  /** The SHA-256 hex digest of the token. */
  id: string
}

export interface ApiTokens {
  /** A new token. The answer holds the only copy of the token text. */
  create(name: string, scope: ApiTokenScope): Promise<{ token: string; view: ApiTokenView }>
  /** The token's id and scope; undefined when the hub never issued the token or it was revoked. */
  lookup(presented: string): Promise<{ id: string; scope: ApiTokenScope } | undefined>
  /** Every token, oldest first. */
  list(): Promise<ApiTokenView[]>
  /** Deletes the token; false when no token has that id. */
  revoke(id: string): Promise<boolean>
}

export interface ApiTokensOptions {
  now?: () => Date
  /** The token's text; default: `dsk_` and 32 random bytes as base64url. */
  newToken?: () => string
}

const digestOf = (token: string): string => createHash('sha256').update(token).digest('hex')

const isRecord = (value: unknown): value is ApiTokenRecord =>
  typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string' && 'scope' in value && (value.scope === 'read' || value.scope === 'write') && 'createdAt' in value && typeof value.createdAt === 'string'

export function createApiTokens(store: Pick<RecordSets, 'putRecords' | 'deleteRecords' | 'getRecords' | 'getAllRecords'>, options: ApiTokensOptions = {}): ApiTokens {
  const now = options.now ?? (() => new Date())
  const newToken = options.newToken ?? (() => `dsk_${randomBytes(32).toString('base64url')}`)
  return {
    async create(name, scope) {
      const token = newToken()
      const id = digestOf(token)
      const record: ApiTokenRecord = { name, scope, createdAt: now().toISOString() }
      await store.putRecords(API_TOKENS_SET, { [id]: record })
      return { token, view: { id, ...record } }
    },
    async lookup(presented) {
      if (presented === '') return undefined
      const id = digestOf(presented)
      const record = (await store.getRecords(API_TOKENS_SET, [id]))[id]
      return isRecord(record) ? { id, scope: record.scope } : undefined
    },
    async list() {
      const all = await store.getAllRecords(API_TOKENS_SET)
      return Object.entries(all)
        .flatMap(([id, record]) => (isRecord(record) ? [{ id, name: record.name, scope: record.scope, createdAt: record.createdAt }] : []))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    },
    async revoke(id) {
      const record = (await store.getRecords(API_TOKENS_SET, [id]))[id]
      if (!isRecord(record)) return false
      await store.deleteRecords(API_TOKENS_SET, [id])
      return true
    },
  }
}
