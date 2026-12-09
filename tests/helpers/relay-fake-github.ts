// LIVE-7 (#138): a fake api.github.com and github.com for the relay's Miniflare tests. Like the real API it
// answers 403 to a request without a User-Agent, and a token endpoint failure arrives as a 200 with `error`.

import { Response, type Request } from 'miniflare'

export interface FakeInstallation {
  id: number
  repos: string[]
}

export interface GithubCall {
  method: string
  path: string
  search: string
  /** The bearer token on the request, or null. */
  token: string | null
  /** The `user:password` of a basic-auth header, or null. */
  basic: string | null
  body: string
}

interface Account {
  id: number
  login: string
  installations: FakeInstallation[]
}

interface RefreshGrant {
  accountId: number
  accessToken: string
  refreshToken: string
}

export interface CannedReply {
  status: number
  body: unknown
}

export interface FakeGithubOptions {
  clientId: string
  clientSecret: string
}

interface RefreshHold {
  count: number
  arrived: number
  open: () => void
  opened: Promise<void>
}

export class FakeGithub {
  readonly calls: GithubCall[] = []
  private readonly accounts = new Map<number, Account>()
  private readonly tokens = new Map<string, number>()
  private readonly foreignTokens = new Set<string>()
  private readonly grants = new Map<string, RefreshGrant>()
  private readonly canned = new Map<string, CannedReply[]>()
  private readonly tokenWaiters = new Map<string, Array<() => void>>()
  private refreshHold: RefreshHold | undefined
  private lastGrantedToken: string | undefined
  private stalled: Promise<void> | undefined
  private nextId = 1000

  constructor(private readonly app: FakeGithubOptions) {}

  /**
   * Adds a user with a live access token; `installations` lists the repos of each installation. A token with
   * `app: 'other'` works against /user but belongs to another GitHub App, so the check-a-token call answers 404.
   */
  addAccount(
    login: string,
    repoLists: string[][],
    options: { app?: 'this' | 'other' } = {},
  ): { id: number; login: string; token: string; installations: FakeInstallation[] } {
    const id = this.nextId++
    const token = `ghu_${login}_${id}`
    const installations = repoLists.map((repos) => ({ id: this.nextId++, repos }))
    this.accounts.set(id, { id, login, installations })
    this.tokens.set(token, id)
    if (options.app === 'other') this.foreignTokens.add(token)
    return { id, login, token, installations }
  }

  /** The token now answers 401, as an expired user-to-server token does. */
  expire(token: string): void {
    this.tokens.delete(token)
  }

  /** The user loses the installation: later listings omit it, as after an uninstall. */
  removeInstallation(accountId: number, installationId: number): void {
    const account = this.accounts.get(accountId)
    if (account !== undefined) account.installations = account.installations.filter(({ id }) => id !== installationId)
  }

  /** The refresh token trades for a new access token and refresh token for the account. */
  grantRefresh(refreshToken: string, grant: RefreshGrant): void {
    this.grants.set(refreshToken, grant)
  }

  /** The next requests to `path` (on either host) answer with `replies`, one each, before normal handling resumes. */
  answerNext(path: string, ...replies: CannedReply[]): void {
    this.canned.set(path, [...(this.canned.get(path) ?? []), ...replies])
  }

  /** Every request hangs, as when GitHub stops answering, until the returned function runs. Calls are still recorded. */
  stall(): () => void {
    let release = () => {}
    this.stalled = new Promise<void>((resolve) => {
      release = resolve
    })
    return () => {
      release()
      this.stalled = undefined
    }
  }

  /**
   * The next `count` refresh requests all arrive before any is answered. The first to arrive wins its grant; the others
   * answer `bad_refresh_token` only after a call carrying the winner's new access token, which means the winner has
   * stored it. This is two bridges racing one single-use refresh token.
   */
  holdRefreshes(count: number): void {
    let open = () => {}
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    this.refreshHold = { count, arrived: 0, open, opened }
  }

  callsTo(path: string): GithubCall[] {
    return this.calls.filter((call) => call.path === path)
  }

  readonly handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const header = request.headers.get('authorization')
    const call: GithubCall = {
      method: request.method,
      path: url.pathname,
      search: url.search,
      token: header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null,
      basic: header?.startsWith('Basic ') ? Buffer.from(header.slice('Basic '.length), 'base64').toString() : null,
      body: request.method === 'GET' ? '' : await request.text(),
    }
    this.calls.push(call)
    if (call.token !== null) for (const wake of this.tokenWaiters.get(call.token) ?? []) wake()
    if (this.stalled !== undefined) await this.stalled
    const canned = this.canned.get(url.pathname)?.shift()
    if (canned !== undefined) return json(canned.status, canned.body)
    if (!request.headers.get('user-agent')) return json(403, { message: 'Request forbidden: no User-Agent' })
    if (url.host === 'github.com' && url.pathname === '/login/oauth/access_token') return this.refresh(call)
    if (url.host !== 'api.github.com') return json(404, { message: `unexpected host ${url.host}` })
    if (url.pathname === `/applications/${this.app.clientId}/token`) return this.checkToken(call)
    return this.api(call, url)
  }

  private checkToken(call: GithubCall): Response {
    if (call.method !== 'POST') return json(404, { message: 'Not Found' })
    if (call.basic !== `${this.app.clientId}:${this.app.clientSecret}`) return json(401, { message: 'Bad credentials' })
    const fields: unknown = JSON.parse(call.body)
    const token = isRecord(fields) ? fields['access_token'] : undefined
    const accountId = typeof token === 'string' && !this.foreignTokens.has(token) ? this.tokens.get(token) : undefined
    const account = accountId === undefined ? undefined : this.accounts.get(accountId)
    if (account === undefined) return json(404, { message: 'Not Found' })
    return json(200, { id: 1, token, user: { id: account.id, login: account.login } })
  }

  private api(call: GithubCall, url: URL): Response {
    const accountId = call.token === null ? undefined : this.tokens.get(call.token)
    const account = accountId === undefined ? undefined : this.accounts.get(accountId)
    if (account === undefined) return json(401, { message: 'Bad credentials' })
    if (url.pathname === '/user') return json(200, { id: account.id, login: account.login })
    if (url.pathname === '/user/installations') {
      const installations = page(account.installations, url)
      return json(200, {
        total_count: account.installations.length,
        installations: installations.map(({ id }) => ({ id })),
      })
    }
    const match = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname)
    const installation = account.installations.find((candidate) => candidate.id === Number(match?.[1]))
    if (installation === undefined) return json(404, { message: 'Not Found' })
    return json(200, {
      total_count: installation.repos.length,
      repositories: page(installation.repos, url).map((full_name) => ({ full_name })),
    })
  }

  private async refresh(call: GithubCall): Promise<Response> {
    const hold = this.refreshHold
    if (hold !== undefined) {
      hold.arrived += 1
      if (hold.arrived >= hold.count) {
        hold.open()
        this.refreshHold = undefined
      }
      await hold.opened
    }
    const fields: unknown = JSON.parse(call.body)
    const refreshToken = isRecord(fields) ? fields['refresh_token'] : undefined
    const grant = typeof refreshToken === 'string' ? this.grants.get(refreshToken) : undefined
    if (grant === undefined) {
      if (hold !== undefined && this.lastGrantedToken !== undefined) await this.sawToken(this.lastGrantedToken)
      return json(200, { error: 'bad_refresh_token', error_description: 'The refresh token is invalid.' })
    }
    this.grants.delete(String(refreshToken))
    this.tokens.set(grant.accessToken, grant.accountId)
    this.lastGrantedToken = grant.accessToken
    return json(200, {
      access_token: grant.accessToken,
      refresh_token: grant.refreshToken,
      expires_in: 28800,
      token_type: 'bearer',
    })
  }

  /** Resolves once a request bears `token`, or after 2 seconds so a missing follow-up fails the test rather than hanging it. */
  private sawToken(token: string): Promise<void> {
    if (this.calls.some((call) => call.token === token)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000)
      const waiters = this.tokenWaiters.get(token) ?? []
      waiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
      this.tokenWaiters.set(token, waiters)
    })
  }
}

function page<T>(items: readonly T[], url: URL): T[] {
  const perPage = Math.min(Number(url.searchParams.get('per_page') ?? 30), 100)
  const number = Number(url.searchParams.get('page') ?? 1)
  return items.slice((number - 1) * perPage, number * perPage)
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
