// LIVE-4a (#121): reqts/github-app-read-token.md. Maps a repo to a GitHub App installation token, so bridge reads
// spend the App's rate-limit budget instead of the `gh` login's.

import { z } from 'zod'
import { appJwt } from './jwt.js'

import { errorMessage } from '../util/errors.js'
const API = 'https://api.github.com'
/** A token with this much life or less is replaced before the next call. */
const REFRESH_MARGIN_MS = 5 * 60_000
/** A lookup miss re-lists installations only when the list is older than this. */
const RELIST_AFTER_MS = 10 * 60_000
/** After a failed list or mint, `tokenFor` returns null without calling GitHub for this long. */
const FAILURE_COOLDOWN_MS = 60_000
/** `cachedTokenFor` serves a token only while it has more than this left, so a sync call cannot outlive it. */
const SYNC_MARGIN_MS = 60_000

export interface TokenBrokerOptions {
  appId: number
  privateKey: string
  fetch: typeof fetch
  /** Epoch milliseconds. */
  now: () => number
  log: (message: string) => void
}

export interface TokenBroker {
  /** #1061: `app` for installation tokens, `user` for a signed-in user's token; the bridge that reads with `app` holds the sync lease. */
  kind: 'app' | 'user'
  /** The installation token covering `repo` (`owner/name`), or `null` to read on the `gh` login. */
  tokenFor(repo: string): Promise<string | null>
  /** The cached, still-live token covering `repo`, or `null`. Never calls GitHub; for synchronous readers. */
  cachedTokenFor(repo: string): string | null
  /**
   * A token limited to `repo` alone, with only the write permissions a thread's `gh` needs, for handing to a thread.
   * Cached per repo until 5 minutes before expiry; `cached` says whether this call minted. `null` only when no installation covers the repo; a failed list or mint throws, so a caller never reads an outage as a repo with no App (#4396).
   */
  scopedTokenFor?(repo: string): Promise<ScopedToken | null>
  /** #134: the installation covering `repo` with the permissions it grants, or `null` when no installation covers it. A failed call throws. */
  installationFor?(repo: string): Promise<InstallationGrant | null>
  /** #134: the App's slug, from which the settings and install URLs derive. A failed call throws. */
  appSlug?(): Promise<string>
}

/** The permissions an installation grants (`name` to `read`, `write` or `admin`). An empty map means the list did not report them. */
interface InstallationGrant {
  id: number
  permissions: Record<string, string>
}

/** A repo-scoped installation token; `expiresAt` is epoch milliseconds. */
interface ScopedToken {
  token: string
  expiresAt: number
  cached: boolean
}

/** The permissions a scoped token carries, whatever the installation grants. `statuses: read` lets a thread read a commit's statuses with the token `gh-token` prints (docketship#4627); it stays read so a thread cannot post its own green status. `actions: write` lets a thread rerun a stuck job (#46). */
export const SCOPED_PERMISSIONS = { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'write', statuses: 'read' } as const

const InstallationsSchema = z.array(
  z.object({ id: z.number(), account: z.object({ login: z.string() }).nullable(), repository_selection: z.string(), permissions: z.record(z.string(), z.string()).optional() }),
)
const AppSchema = z.object({ slug: z.string().min(1) })
const MintSchema = z.object({ token: z.string(), expires_at: z.string() })
const ReposSchema = z.object({ repositories: z.array(z.object({ full_name: z.string() })) })

interface Installation {
  id: number
  selected: boolean
  permissions: Record<string, string>
}

interface LiveToken {
  token: string
  expiresAt: number
  /** Lower-cased `owner/name` of a `selected` installation, read once per token. */
  repos: Set<string> | null
}

/** A non-2xx GitHub reply; `status` keys the failure log. */
class GithubHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function callGithub(doFetch: typeof fetch, method: string, path: string, bearer: string, body?: unknown): Promise<unknown> {
  const res = await doFetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${bearer}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null)
    const message = z.object({ message: z.string() }).safeParse(body)
    throw new GithubHttpError(`${method} ${path} returned ${res.status}${message.success ? `: ${message.data.message}` : ''}`, res.status)
  }
  return res.json()
}

export function createTokenBroker(opts: TokenBrokerOptions): TokenBroker {
  const installations = new Map<string, Installation>()
  let listedAt: number | null = null
  let cooldownUntil = 0
  const tokens = new Map<number, LiveToken>()
  const scoped = new Map<string, { token: string; expiresAt: number }>()
  const inflight = new Map<string, Promise<unknown>>()
  const logged = new Set<string>()

  const logOnce = (key: string, message: string): void => {
    if (logged.has(key)) return
    logged.add(key)
    opts.log(message)
  }
  /** A successful list or mint clears the failure lines, so a later failure logs again. Uncovered-repo lines stay. */
  const clearFailureLog = (): void => {
    for (const key of logged) if (key.startsWith('failure:')) logged.delete(key)
  }
  const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const held = inflight.get(key)
    if (held) return held as Promise<T>
    const started = run().finally(() => inflight.delete(key))
    inflight.set(key, started)
    return started
  }
  const call = (method: string, path: string, bearer: string, body?: unknown): Promise<unknown> => callGithub(opts.fetch, method, path, bearer, body)
  const jwt = (): string => appJwt(opts.appId, opts.privateKey, Math.floor(opts.now() / 1000))

  const listInstallations = (): Promise<void> =>
    once('list', async () => {
      const parsed = InstallationsSchema.parse(await call('GET', '/app/installations?per_page=100', jwt()))
      installations.clear()
      for (const i of parsed) if (i.account) installations.set(i.account.login.toLowerCase(), { id: i.id, selected: i.repository_selection === 'selected', permissions: i.permissions ?? {} })
      listedAt = opts.now()
      clearFailureLog()
    })

  const liveToken = async (id: number): Promise<LiveToken> => {
    const held = tokens.get(id)
    if (held && held.expiresAt - opts.now() > REFRESH_MARGIN_MS) return held
    return once(`mint:${id}`, async () => {
      const minted = MintSchema.parse(await call('POST', `/app/installations/${id}/access_tokens`, jwt()))
      const fresh: LiveToken = { token: minted.token, expiresAt: Date.parse(minted.expires_at), repos: held?.repos ?? null }
      tokens.set(id, fresh)
      clearFailureLog()
      return fresh
    })
  }

  const coveredRepos = async (live: LiveToken): Promise<Set<string>> => {
    if (live.repos) return live.repos
    const parsed = ReposSchema.parse(await call('GET', '/installation/repositories?per_page=100', live.token))
    live.repos = new Set(parsed.repositories.map((r) => r.full_name.toLowerCase()))
    return live.repos
  }

  /** The held token covering `repo` while it has more than `marginMs` left, else `null`. Never calls GitHub. */
  const heldToken = (repo: string, marginMs: number): string | null => {
    const owner = repo.split('/')[0]?.toLowerCase()
    const inst = owner ? installations.get(owner) : undefined
    const live = inst ? tokens.get(inst.id) : undefined
    if (!inst || !live || live.expiresAt - opts.now() <= marginMs) return null
    if (inst.selected && !live.repos?.has(repo.toLowerCase())) return null
    return live.token
  }

  const uncovered = (repo: string): null => {
    logOnce(`uncovered:${repo}`, `github-app: no installation covers ${repo}; reading on the gh login`)
    return null
  }

  return {
    kind: 'app',
    async tokenFor(repo) {
      const owner = repo.split('/')[0]?.toLowerCase()
      if (!owner) return null
      // A held token that has not expired still serves while GitHub is failing; the cooldown only withholds calls.
      if (opts.now() < cooldownUntil) return heldToken(repo, 0)
      try {
        if (listedAt === null) await listInstallations()
        let inst = installations.get(owner)
        if (!inst && listedAt !== null && opts.now() - listedAt > RELIST_AFTER_MS) {
          await listInstallations()
          inst = installations.get(owner)
        }
        if (!inst) return uncovered(repo)
        const live = await liveToken(inst.id)
        if (inst.selected && !(await coveredRepos(live)).has(repo.toLowerCase())) return uncovered(repo)
        return live.token
      } catch (err) {
        const message = errorMessage(err)
        cooldownUntil = opts.now() + FAILURE_COOLDOWN_MS
        const status = err instanceof GithubHttpError ? String(err.status) : 'network'
        logOnce(`failure:${repo}:${status}`, `github-app: cannot read ${repo} with an installation token (${message}); reading on the gh login`)
        return heldToken(repo, 0)
      }
    },
    cachedTokenFor(repo) {
      return heldToken(repo, SYNC_MARGIN_MS)
    },
    async appSlug() {
      return AppSchema.parse(await call('GET', '/app', jwt())).slug
    },
    async installationFor(repo) {
      const [owner, name, ...rest] = repo.split('/')
      if (!owner || !name || rest.length > 0) return null
      // A readiness check reads the grants as they are now, so it never serves the cached list.
      await listInstallations()
      const inst = installations.get(owner.toLowerCase())
      if (!inst) return null
      if (inst.selected && !(await coveredRepos(await liveToken(inst.id))).has(repo.toLowerCase())) return null
      return { id: inst.id, permissions: inst.permissions }
    },
    async scopedTokenFor(repo) {
      const key = repo.toLowerCase()
      const held = scoped.get(key)
      if (held && held.expiresAt - opts.now() > REFRESH_MARGIN_MS) return { ...held, cached: true }
      const [owner, name, ...rest] = repo.split('/')
      if (!owner || !name || rest.length > 0) return null
      let inst: Installation | undefined
      try {
        if (listedAt === null) await listInstallations()
        inst = installations.get(owner.toLowerCase())
        if (!inst && listedAt !== null && opts.now() - listedAt > RELIST_AFTER_MS) {
          await listInstallations()
          inst = installations.get(owner.toLowerCase())
        }
        if (!inst) return null
        const instId = inst.id
        const fresh = await once(`scoped:${key}`, async () => {
          const mint = async (permissions: Record<string, string>) => MintSchema.parse(await call('POST', `/app/installations/${instId}/access_tokens`, jwt(), { repositories: [name], permissions }))
          // #46: an installation that does not grant `actions: write` answers 422; the token without it still serves every other write.
          const minted = await mint(SCOPED_PERMISSIONS).catch(async (err: unknown) => {
            if (!(err instanceof GithubHttpError && err.status === 422)) throw err
            const { actions: _actions, ...base } = SCOPED_PERMISSIONS
            return mint(base)
          })
          const live = { token: minted.token, expiresAt: Date.parse(minted.expires_at) }
          scoped.set(key, live)
          return live
        })
        return { ...fresh, cached: false }
      } catch (err) {
        logOnce(`failure:scoped:${repo}`, `github-app: cannot mint a scoped token for ${repo} (${errorMessage(err)})`)
        // GitHub answers 422 to a mint that names a repo a `selected` installation leaves out; the installation's own list confirms it.
        if (err instanceof GithubHttpError && err.status === 422 && inst?.selected && !(await coveredRepos(await liveToken(inst.id))).has(key)) return null
        throw err
      }
    },
  }
}

/** LIVE-159 (#159): the device-flow tokens a signed-in bridge holds. `expiresAt` is epoch milliseconds; absent means the token never expires. */
export interface UserTokenRecord {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
}

export interface UserTokenStore {
  /** The saved record, or `null` when there is none. */
  read(): UserTokenRecord | null
  /** Saves the record before the caller uses it; GitHub's refresh tokens are single-use. */
  write(record: UserTokenRecord): void
}

export interface UserTokenBrokerOptions {
  /** The shared App's client id. */
  clientId: string
  store: UserTokenStore
  fetch: typeof fetch
  /** Epoch milliseconds. */
  now: () => number
  log: (message: string) => void
}

const REFRESH_URL = 'https://github.com/login/oauth/access_token'
const RefreshReplySchema = z.object({
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
})

/**
 * LIVE-7 (#138): exchanges the bridge's single-use refresh token for a new record and saves it before the caller uses
 * it. Both the read broker and the relay session renewal refresh through this one function, so the bridge holds the
 * only copy of the token and never loses the chain to a second holder.
 */
export async function refreshUserTokenRecord(
  opts: Pick<UserTokenBrokerOptions, 'clientId' | 'store' | 'fetch' | 'now'> & { onSaveError?: (err: unknown) => void },
  rec: UserTokenRecord & { refreshToken: string },
): Promise<UserTokenRecord> {
  const res = await opts.fetch(REFRESH_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: opts.clientId, grant_type: 'refresh_token', refresh_token: rec.refreshToken }),
  })
  if (!res.ok) throw new Error(`POST ${REFRESH_URL} returned ${res.status}`)
  const reply = RefreshReplySchema.parse(await res.json())
  if (reply.access_token === undefined) {
    throw new Error(`GitHub answered ${reply.error ?? 'a reply with no token'}${reply.error_description === undefined ? '' : ` (${reply.error_description})`}`)
  }
  const next: UserTokenRecord = {
    accessToken: reply.access_token,
    refreshToken: reply.refresh_token ?? rec.refreshToken,
    ...(reply.expires_in === undefined ? {} : { expiresAt: opts.now() + reply.expires_in * 1000 }),
  }
  try {
    opts.store.write(next)
  } catch (err) {
    opts.onSaveError?.(err)
  }
  return next
}

