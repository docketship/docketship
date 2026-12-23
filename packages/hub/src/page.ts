// #2358: the hub serves the picker page and its assets same-origin with `/api`, and a browser authenticates with a session cookie instead of a token in the HTML.
// The bridge's page routes (`src/app/page-routes.ts`) stay until the bridges go; this is the same shell (`pageHtml`) and the same built files. Spec: reqts/hub-page.md.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { layoutCss } from '../../../src/page/layout-css.ts'
import { pageHtml } from '../../../src/page/html.ts'
import { brandFile } from './brand-files.ts'
import { themeCss } from '../../../src/page/theme-css.ts'
import { z } from 'zod'
import type { StateStore } from '../../../src/state/state-store.ts'
import { LOOPBACK_HOSTNAMES } from '../../../src/host/loopback-guard.ts'
import { hasToken } from './auth.ts'
import { AuthenticationResponseSchema, PASSWORD_MIN_LENGTH, RegistrationResponseSchema, type PageCredentials } from './page-credentials.ts'
import { accountHtml, loginHtml } from './page-credentials-html.ts'
import { docsResponse } from './docs-pages.ts'
import type { HubDocs } from './docs-source.ts'

/** The built page the hub serves. `script` and `style` read the files `vite build` wrote beside the bundle; `buildId` versions them. */
export interface HubPage {
  script(): Promise<string>
  style(): Promise<string>
  buildId: string
  /** The Sentry DSN the page starts with (the hub's `SENTRY_DSN`); the shell JSON carries it as `sentryDsn`. Absent: the page falls back to the DSN baked at build time. */
  sentryDsn?: string
  /** Milliseconds since the epoch, for cookie expiry and the login limit. Default `Date.now`. */
  now?: () => number
  /**
   * #2361: what the shell reads from the machine behind the hub (the agent): the Mac's appearance, for a loopback visit, and the saved T3 theme's CSS rule. Absent, the shell carries neither.
   * A reader that throws leaves the shell as if the fact were unknown.
   */
  facts?: PageFacts
  /** Sends a Sentry envelope to the upstream URL and answers Sentry's status. Absent: the global `fetch`. Tests inject a fake so none reaches the network. */
  forwardEnvelope?: (url: string, body: Buffer) => Promise<number>
  /** How long `/login` waits for a request body before answering 408. Default 5000. */
  bodyTimeoutMs?: number
  /** #3299: `hub.origin`, for example `https://hub-mac.tailnet-example.ts.net:8977`. A passkey registers and signs in only against this origin, and its host name is the relying-party ID. Absent: no passkey route answers. */
  origin?: string
  /** #3309: the bundled docs pages `GET /docs` serves with no session. Absent: `/docs` is not a route. */
  docs?: HubDocs
}

interface PageFacts {
  hostAppearance(): Promise<'light' | 'dark' | null>
  syncedThemeCss(): Promise<string>
}

/** The signed cookie of before #3298. It still verifies until it expires, and a login no longer issues it. */
const LEGACY_COOKIE = 'docketship_hub'
/** #3298: the cookie that holds a session id. Over HTTPS the `__Host-` name makes a browser refuse a copy set with a `Domain` or from another path. */
const SESSION_COOKIE_HOST = '__Host-docketship_session'
/** Over plain loopback http a browser drops a `__Host-` cookie (it needs `Secure`), so the hub names it without the prefix there and reads both. */
const SESSION_COOKIE_PLAIN = 'docketship_session'
/** The record set that holds one record per session, by the SHA-256 digest of the session id. */
const SESSIONS_SET = 'page-sessions'
/** A session's `lastSeenAt` is written at most this often, so a page load is not a store write. */
const LAST_SEEN_WRITE_MS = 60_000
const USER_AGENT_MAX = 300
const SESSION_DAYS = 90
const SESSION_MAX_AGE_S = SESSION_DAYS * 24 * 60 * 60
/** The store key holding the random secret every legacy cookie is signed with. Replacing it (`POST /api/system:revoke`) ends every legacy cookie. */
const SESSION_SECRET_KEY = 'page:session-secret'
const LOGIN_BODY_MAX_BYTES = 4096
/** A passkey registration or assertion carries a key or a signature and certificates; 4 KiB is too small for it. */
const PASSKEY_BODY_MAX_BYTES = 64 * 1024
const DEFAULT_BODY_TIMEOUT_MS = 5000
const LOGIN_MAX_FAILURES = 10
const LOGIN_WINDOW_MS = 60_000
const LOGIN_TRACKED_MAX = 1000
const TUNNEL_BODY_MAX_BYTES = 1024 * 1024
/** `POST /account/password`. The ceiling keeps a request from making the hub hash a huge string. */
const PasswordBodySchema = z.object({ password: z.string().min(PASSWORD_MIN_LENGTH).max(256) })
const SHELL_PATHS: ReadonlySet<string> = new Set(['/', '/rows', '/settings', '/setup', '/stats', '/priority', '/needs', '/lessons', '/scorecard', '/merge-lane', '/nightly', '/v2', '/v2/rows', '/v2/priority', '/v2/stats', '/v2/setup', '/v2/lessons', '/v2/merge-lane', '/v2/scorecard', '/v2/needs', '/v2/nightly', '/v2/settings'])

const sign = (secret: string, expiresAt: number): string => createHmac('sha256', secret).update(`docketship-hub-session-v2.${expiresAt}`).digest('hex')

/** Every value of the cookie `name` in a `Cookie` header, in order. A browser can hold two of one name (different paths or a planted one). */
const cookieValues = (header: string | undefined, name: string): string[] => {
  const values: string[] = []
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) values.push(part.slice(eq + 1).trim())
  }
  return values
}

const verifies = (value: string, secret: string, nowMs: number): boolean => {
  const dot = value.indexOf('.')
  const expiresAt = Number(value.slice(0, dot))
  if (dot < 1 || !Number.isInteger(expiresAt) || expiresAt * 1000 <= nowMs) return false
  const expected = Buffer.from(sign(secret, expiresAt))
  const given = Buffer.from(value.slice(dot + 1))
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** What a session record holds. The record id is the SHA-256 digest of the session id the cookie carries, so a copy of the store cannot sign in. */
interface SessionRecord {
  createdAt: string
  lastSeenAt: string
  /** Epoch seconds, as the legacy cookie's expiry. */
  expiresAt: number
  userAgent: string
  method: string
}

/** One session as `GET /api/sessions` lists it. `id` is the record id `POST /api/sessions/{id}:revoke` takes. */
export interface SessionView {
  id: string
  createdAt: string
  lastSeenAt: string
  userAgent: string
  method: string
  /** True for the session whose cookie made the request. */
  current: boolean
}

/** Who a `Cookie` header signs in as: a session record, or a legacy signed cookie (which has no record). */
export type SessionIdentity = { kind: 'session'; id: string } | { kind: 'legacy' }

const digestOf = (sessionId: string): string => createHash('sha256').update(sessionId).digest('hex')

const isSessionRecord = (value: unknown): value is SessionRecord =>
  typeof value === 'object' && value !== null && 'createdAt' in value && typeof value.createdAt === 'string' && 'lastSeenAt' in value && typeof value.lastSeenAt === 'string' && 'expiresAt' in value && typeof value.expiresAt === 'number' && 'userAgent' in value && typeof value.userAgent === 'string' && 'method' in value && typeof value.method === 'string'

type SessionStore = Pick<StateStore, 'get' | 'set' | 'setIfAbsent' | 'putRecords' | 'deleteRecords' | 'getAllRecords'>

/**
 * #3298: each sign-in is a record in the hub's store, so one browser can be listed and revoked. The legacy cookie (signed with one secret in the store, created on first use) still verifies until it expires;
 * `revokeAll` replaces that secret and deletes every record.
 */
export const createPageSessions = (store: SessionStore, now: () => number = Date.now) => {
  // docketship#2762: every `/api` request on a legacy cookie checks it against the secret, so the hub reads the store once and holds the secret until `rotate` replaces it (the hub is the only writer).
  let held: Promise<string> | undefined
  const load = async (): Promise<string> => {
    const stored = await store.get(SESSION_SECRET_KEY)
    if (typeof stored === 'string' && stored !== '') return stored
    await store.setIfAbsent(SESSION_SECRET_KEY, randomBytes(32).toString('hex'))
    const created = await store.get(SESSION_SECRET_KEY)
    if (typeof created !== 'string' || created === '') throw new Error('The hub could not store its session secret')
    return created
  }
  const secret = (): Promise<string> => {
    const reading = (held ??= load())
    // A failed read is not held, so the next request reads the store again.
    reading.catch(() => { if (held === reading) held = undefined })
    return reading
  }
  const nowSeconds = (): number => Math.floor(now() / 1000)
  // docketship#2762: every `/api` request on a cookie looks its session up, so the hub reads the record set once and holds it (the hub is the only writer, as for the secret). A request makes no store call;
  // `lastSeenAt` reaches the store in a write the request does not wait for.
  let heldRecords: Promise<Map<string, SessionRecord>> | undefined
  const loadRecords = async (): Promise<Map<string, SessionRecord>> => {
    const all = await store.getAllRecords(SESSIONS_SET)
    return new Map(Object.entries(all).flatMap(([id, record]) => (isSessionRecord(record) ? [[id, record] as const] : [])))
  }
  const records = (): Promise<Map<string, SessionRecord>> => {
    const reading = (heldRecords ??= loadRecords())
    // A failed read is not held, so the next request reads the store again.
    reading.catch(() => { if (heldRecords === reading) heldRecords = undefined })
    return reading
  }
  /** A write a request does not wait for: a failure leaves the store a minute behind the held record, which the next write after the throttle repairs. */
  const background = (write: Promise<unknown>): void => void write.catch(() => undefined)
  /** The record id a cookie value names when its record exists and has not expired; an expired record is deleted. */
  const lookup = async (sessionId: string): Promise<string | undefined> => {
    if (!/^[0-9a-f]{64}$/.test(sessionId)) return undefined
    const held = await records()
    const id = digestOf(sessionId)
    const record = held.get(id)
    if (record === undefined) return undefined
    if (record.expiresAt <= nowSeconds()) {
      held.delete(id)
      background(store.deleteRecords(SESSIONS_SET, [id]))
      return undefined
    }
    if (now() - Date.parse(record.lastSeenAt) >= LAST_SEEN_WRITE_MS) {
      const seen = { ...record, lastSeenAt: new Date(now()).toISOString() } satisfies SessionRecord
      held.set(id, seen)
      background(store.putRecords(SESSIONS_SET, { [id]: seen }))
    }
    return id
  }
  const rotate = async (): Promise<void> => {
    const next = randomBytes(32).toString('hex')
    await store.set(SESSION_SECRET_KEY, next)
    held = Promise.resolve(next)
  }
  const resolve = async (header: string | undefined): Promise<SessionIdentity | null> => {
    for (const name of [SESSION_COOKIE_HOST, SESSION_COOKIE_PLAIN]) {
      for (const value of cookieValues(header, name)) {
        const id = await lookup(value)
        if (id !== undefined) return { kind: 'session', id }
      }
    }
    const legacy = cookieValues(header, LEGACY_COOKIE)
    if (legacy.length === 0) return null
    const key = await secret()
    return legacy.some((value) => verifies(value, key, now())) ? { kind: 'legacy' } : null
  }
  return {
    now,
    /** Records a sign-in and answers the session id its cookie carries: 32 random bytes, hex. The store keeps only the id's digest. */
    async create(meta: { userAgent: string | undefined; method: string }): Promise<string> {
      const held = await records()
      const sessionId = randomBytes(32).toString('hex')
      const at = new Date(now()).toISOString()
      const record: SessionRecord = { createdAt: at, lastSeenAt: at, expiresAt: nowSeconds() + SESSION_MAX_AGE_S, userAgent: (meta.userAgent ?? '').slice(0, USER_AGENT_MAX), method: meta.method }
      const id = digestOf(sessionId)
      await store.putRecords(SESSIONS_SET, { [id]: record })
      held.set(id, record)
      return sessionId
    },
    resolve,
    /** True when the `Cookie` header carries a live session, or a legacy cookie with a valid, unexpired value. With a name repeated, one valid value is enough. */
    async valid(header: string | undefined): Promise<boolean> {
      return (await resolve(header)) !== null
    },
    /** Every unexpired session, newest first; `current` marks the one record id `currentId` names. Expired records are deleted on the way. */
    async list(currentId: string | undefined): Promise<SessionView[]> {
      const held = await records()
      const expired: string[] = []
      const views: SessionView[] = []
      for (const [id, record] of held) {
        if (record.expiresAt <= nowSeconds()) expired.push(id)
        else views.push({ id, createdAt: record.createdAt, lastSeenAt: record.lastSeenAt, userAgent: record.userAgent, method: record.method, current: id === currentId })
      }
      for (const id of expired) held.delete(id)
      if (expired.length > 0) background(store.deleteRecords(SESSIONS_SET, expired))
      return views.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
    },
    /** Deletes one session record; false when no such session exists. */
    async revoke(id: string): Promise<boolean> {
      const held = await records()
      if (!held.has(id)) return false
      held.delete(id)
      await store.deleteRecords(SESSIONS_SET, [id])
      return true
    },
    /** Ends every browser: deletes every session record and replaces the legacy secret. */
    async revokeAll(): Promise<void> {
      const held = await records()
      const ids = [...held.keys()]
      held.clear()
      if (ids.length > 0) await store.deleteRecords(SESSIONS_SET, ids)
      await rotate()
    },
  }
}

export type PageSessions = ReturnType<typeof createPageSessions>

/** True when `origin` is the origin of the host the request was addressed to (the page and `/api` share it). */
export const isSameOrigin = (origin: string | undefined, host: string | undefined): boolean => {
  if (origin === undefined || host === undefined) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}): void => {
  res.statusCode = status
  res.setHeader('Content-Type', type)
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
  res.end(body)
}

/** The request body, or why it could not be read: it ran past the cap, or did not finish inside `timeoutMs` (a slow-body client holds the socket otherwise). */
const readBody = (req: IncomingMessage, timeoutMs: number, maxBytes: number = LOGIN_BODY_MAX_BYTES): Promise<string | 'too-large' | 'timeout'> =>
  new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    const timer = setTimeout(() => resolve('timeout'), timeoutMs)
    const done = (value: string | 'too-large' | 'timeout'): void => {
      clearTimeout(timer)
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) done('too-large')
      else chunks.push(chunk)
    })
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => done('timeout'))
  })

/** The raw request body, or why it could not be read, as `readBody` but bytes (an envelope can carry binary attachments) and with its own cap. */
const readRawBody = (req: IncomingMessage, timeoutMs: number, maxBytes: number): Promise<Buffer | 'too-large' | 'timeout'> =>
  new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    const timer = setTimeout(() => resolve('timeout'), timeoutMs)
    const done = (value: Buffer | 'too-large' | 'timeout'): void => {
      clearTimeout(timer)
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) done('too-large')
      else chunks.push(chunk)
    })
    req.on('end', () => done(Buffer.concat(chunks)))
    req.on('error', () => done('timeout'))
  })

/** The host and project id of a Sentry DSN (`https://key@host/project`), or null when it does not parse. The key is not kept. */
const dsnTarget = (dsn: string): { host: string; project: string } | null => {
  try {
    const url = new URL(dsn)
    const project = url.pathname.split('/').filter((part) => part !== '').at(-1)
    return project === undefined || url.host === '' ? null : { host: url.host, project }
  } catch {
    return null
  }
}

const defaultForward = async (url: string, body: Buffer): Promise<number> => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-sentry-envelope' }, body: new Uint8Array(body) })).status

/** True when the request reached the hub over HTTPS: `tailscale serve --https` sends `X-Forwarded-Proto: https`, and a `.ts.net` Host only answers over the tailnet's HTTPS. */
const overHttps = (req: IncomingMessage): boolean => req.headers['x-forwarded-proto'] === 'https' || (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase().endsWith('.ts.net')

/** True when the request carries no Origin (a non-browser client) or an Origin equal to the host it was addressed to. */
const sameOriginPost = (req: IncomingMessage): boolean => req.headers.origin === undefined || isSameOrigin(req.headers.origin, req.headers.host)

/** True for the socket peers a local reverse proxy (`tailscale serve`, a dev proxy) connects from. */
const isLoopbackPeer = (address: string | undefined): boolean => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'

/**
 * The address a login attempt counts against. A request from a loopback peer carries the proxy's own `X-Forwarded-For`, so its last hop (the one `tailscale serve` wrote) names the viewer.
 * A request from any other peer reached the hub directly and wrote that header itself, so the key is the socket peer.
 */
export const clientKey = (req: IncomingMessage): string => {
  const peer = req.socket.remoteAddress
  if (isLoopbackPeer(peer)) {
    const forwarded = req.headers['x-forwarded-for']
    const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').at(-1)?.trim()
    if (last !== undefined && last !== '') return last
  }
  return peer ?? 'unknown'
}

type Next = (error?: unknown) => void

/** True when the `Host` header names a loopback address or name. */
const isLoopbackHost = (host: string | undefined): boolean => {
  try {
    return host !== undefined && LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname)
  } catch {
    return false
  }
}

/** A fact the shell reads from the machine; a reader that is absent or throws answers `fallback`. */
const readFact = async <T>(read: () => Promise<T> | undefined, fallback: T): Promise<T> => {
  try {
    return (await read()) ?? fallback
  } catch {
    return fallback
  }
}

/**
 * The page routes: `/`, `/settings`, `/setup` (the shell; a browser with no session gets the login form), `/page.js`, `/page.css`, `/layout.css`, `/theme.css` (no secret in them),
 * `/api/build` (the build id the page polls for a reload) and `/login`. Anything else falls through to the hub. The shell carries `{"sameOrigin":true}`, never the token.
 */
export const pageMiddleware = (page: HubPage, token: string, sessions: PageSessions, credentials: PageCredentials) => {
  const now = page.now ?? Date.now
  const bodyTimeoutMs = page.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS
  // Failed login attempts per address, in a fixed window that starts at the first failure.
  const failures = new Map<string, { count: number; since: number }>()
  const blocked = (key: string): boolean => {
    const entry = failures.get(key)
    if (entry === undefined) return false
    if (now() - entry.since >= LOGIN_WINDOW_MS) {
      failures.delete(key)
      return false
    }
    return entry.count >= LOGIN_MAX_FAILURES
  }
  const fail = (key: string): void => {
    if (failures.size >= LOGIN_TRACKED_MAX) {
      for (const [other, entry] of failures) if (now() - entry.since >= LOGIN_WINDOW_MS) failures.delete(other)
      // Every entry left is inside its window. A Map iterates in insertion order, so the first keys are the oldest first failures: drop them until one slot is free.
      for (const oldest of failures.keys()) {
        if (failures.size < LOGIN_TRACKED_MAX) break
        failures.delete(oldest)
      }
    }
    const entry = failures.get(key)
    if (entry === undefined) failures.set(key, { count: 1, since: now() })
    else entry.count += 1
  }
  /** The address a sign-in counts against, or undefined after answering 403 (a foreign Origin) or 429 (ten failures inside the minute). */
  const loginGate = (req: IncomingMessage, res: ServerResponse): string | undefined => {
    if (!sameOriginPost(req)) return void send(res, 403, 'text/plain; charset=utf-8', 'Cross-origin login refused')
    const key = clientKey(req)
    if (blocked(key)) return void send(res, 429, 'text/plain; charset=utf-8', 'Too many failed logins; wait a minute', { 'Retry-After': String(LOGIN_WINDOW_MS / 1000) })
    return key
  }
  /** Reads a JSON body (the field `field` of it, when given) and parses it with `schema`; undefined after answering 400, 408 or 413. */
  const readJson = async <T>(req: IncomingMessage, res: ServerResponse, schema: z.ZodType<T>, field?: string): Promise<T | undefined> => {
    const body = await readBody(req, bodyTimeoutMs, PASSKEY_BODY_MAX_BYTES)
    if (body === 'timeout') return void send(res, 408, 'text/plain; charset=utf-8', 'The request body did not arrive in time', { Connection: 'close' })
    if (body === 'too-large') return void send(res, 413, 'text/plain; charset=utf-8', 'The request body is too large', { Connection: 'close' })
    let json: unknown
    try {
      json = JSON.parse(body)
    } catch {
      return void send(res, 400, 'text/plain; charset=utf-8', 'The body is not JSON')
    }
    const parsed = schema.safeParse(field === undefined ? json : typeof json === 'object' && json !== null && field in json ? (json as Record<string, unknown>)[field] : undefined)
    return parsed.success ? parsed.data : void send(res, 400, 'text/plain; charset=utf-8', 'The body does not have the expected shape')
  }
  /** True when the request is the owner's: the bearer token, or a live session on a request from the hub's own origin (so another site cannot ride the cookie). */
  const ownerRequest = async (req: IncomingMessage): Promise<boolean> => hasToken(req.headers.authorization, token) || (sameOriginPost(req) && req.headers.origin !== undefined && (await sessions.valid(req.headers.cookie)))
  /** True when a passkey can work for a request: `hub.origin` is set and the request reached the hub at its host. */
  const passkeyHere = (req: IncomingMessage): boolean => credentials.origin !== undefined && req.headers.host === new URL(credentials.origin).host
  /** The `Set-Cookie` values of a sign-in: a new session, and the end of any legacy cookie the browser held, so revoking this session ends this browser's access. */
  const signIn = async (req: IncomingMessage, method: 'password' | 'passkey'): Promise<string[]> => {
    const secure = overHttps(req) ? '; Secure' : ''
    // Lax, not Strict: WebKit (every iOS browser) withholds a Strict cookie from a page opened from another app or site, and from each reload of it, so the phone saw the login form on every refresh.
    // Cross-site writes stay refused by the Origin check on cookie requests (app.ts), and the live-events socket checks Origin too.
    const name = secure === '' ? SESSION_COOKIE_PLAIN : SESSION_COOKIE_HOST
    const sessionId = await sessions.create({ userAgent: req.headers['user-agent'], method })
    return [`${name}=${sessionId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_S}${secure}`, `${LEGACY_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`]
  }
  return async (req: IncomingMessage, res: ServerResponse, next: Next): Promise<void> => {
    const path = new URL(req.url ?? '/', 'http://hub.invalid').pathname
    const read = req.method === 'GET' || req.method === 'HEAD'
    try {
      if (path === '/login' && req.method === 'POST') {
        const key = loginGate(req, res)
        if (key === undefined) return
        const body = await readBody(req, bodyTimeoutMs)
        if (body === 'timeout') return send(res, 408, 'text/plain; charset=utf-8', 'The request body did not arrive in time', { Connection: 'close' })
        if (body === 'too-large') return send(res, 413, 'text/plain; charset=utf-8', 'The request body is too large', { Connection: 'close' })
        const form = new URLSearchParams(body)
        // #3371: the form carries a `password` (checked against the scrypt hash). A `token` field no longer signs in.
        const password = form.get('password')
        if (password === null || !(await credentials.checkPassword(password))) {
          fail(key)
          return send(res, 401, 'text/html; charset=utf-8', loginHtml({ failed: password !== null, passkey: passkeyHere(req), origin: page.origin }), { 'Cache-Control': 'no-store' })
        }
        res.setHeader('Set-Cookie', await signIn(req, 'password'))
        return send(res, 303, 'text/plain; charset=utf-8', '', { Location: '/', 'Cache-Control': 'no-store' })
      }
      if (path === '/login/passkey/options' && req.method === 'POST') {
        if (!sameOriginPost(req)) return send(res, 403, 'text/plain; charset=utf-8', 'Cross-origin login refused')
        const options = await credentials.authenticationOptions()
        if (options === undefined) return send(res, 404, 'text/plain; charset=utf-8', 'No passkey sign-in is set up on this hub')
        return send(res, 200, 'application/json', JSON.stringify(options), { 'Cache-Control': 'no-store' })
      }
      if (path === '/login/passkey' && req.method === 'POST') {
        const key = loginGate(req, res)
        if (key === undefined) return
        const parsed = await readJson(req, res, AuthenticationResponseSchema, 'response')
        if (parsed === undefined) return
        if (!(await credentials.verifyLogin(parsed))) {
          fail(key)
          return send(res, 401, 'text/plain; charset=utf-8', 'That passkey did not sign in', { 'Cache-Control': 'no-store' })
        }
        res.setHeader('Set-Cookie', await signIn(req, 'passkey'))
        return send(res, 200, 'application/json', '{"ok":true}', { 'Cache-Control': 'no-store' })
      }
      if (path === '/account/passkey/options' && req.method === 'POST') {
        if (!(await ownerRequest(req))) return send(res, 401, 'text/plain; charset=utf-8', 'Sign in or send the hub token first')
        const options = await credentials.registrationOptions()
        if (options === undefined) return send(res, 404, 'text/plain; charset=utf-8', 'hub.origin is not configured, so no passkey can be registered')
        return send(res, 200, 'application/json', JSON.stringify(options), { 'Cache-Control': 'no-store' })
      }
      if (path === '/account/passkey' && req.method === 'POST') {
        if (!(await ownerRequest(req))) return send(res, 401, 'text/plain; charset=utf-8', 'Sign in or send the hub token first')
        if (credentials.origin === undefined) return send(res, 404, 'text/plain; charset=utf-8', 'hub.origin is not configured, so no passkey can be registered')
        const parsed = await readJson(req, res, RegistrationResponseSchema, 'response')
        if (parsed === undefined) return
        if (!(await credentials.register(parsed))) return send(res, 400, 'text/plain; charset=utf-8', 'The passkey did not verify against hub.origin')
        return send(res, 201, 'application/json', '{"ok":true}', { 'Cache-Control': 'no-store' })
      }
      if (path === '/account/password' && req.method === 'POST') {
        if (!(await ownerRequest(req))) return send(res, 401, 'text/plain; charset=utf-8', 'Sign in or send the hub token first')
        const parsed = await readJson(req, res, PasswordBodySchema)
        if (parsed === undefined) return
        await credentials.setPassword(parsed.password)
        return send(res, 204, 'text/plain; charset=utf-8', '', { 'Cache-Control': 'no-store' })
      }
      if (path === '/sentry-tunnel' && req.method === 'POST') {
        // The relay spends the hub's Sentry quota, so it is not open to the internet: the bearer, or a live session on a request from the hub's own origin (so another site cannot ride the cookie).
        const allowed = hasToken(req.headers.authorization, token) || (sameOriginPost(req) && (await sessions.valid(req.headers.cookie)))
        if (!allowed) return send(res, 401, 'text/plain; charset=utf-8', 'Sign in or send the hub token first')
        // The page's browser blocks sends to Sentry's own host (content blockers), so it posts envelopes here and the hub relays them. Only the hub's own DSN's project is relayed.
        const target = dsnTarget(page.sentryDsn ?? '')
        if (target === null) return send(res, 403, 'text/plain; charset=utf-8', 'No Sentry DSN is configured')
        const body = await readRawBody(req, bodyTimeoutMs, TUNNEL_BODY_MAX_BYTES)
        if (body === 'timeout') return send(res, 408, 'text/plain; charset=utf-8', 'The request body did not arrive in time', { Connection: 'close' })
        if (body === 'too-large') return send(res, 413, 'text/plain; charset=utf-8', 'The request body is too large', { Connection: 'close' })
        const newline = body.indexOf(0x0a)
        let header: unknown
        try {
          header = JSON.parse((newline < 0 ? body : body.subarray(0, newline)).toString('utf8'))
        } catch {
          return send(res, 400, 'text/plain; charset=utf-8', 'The envelope header is not JSON')
        }
        const given = typeof header === 'object' && header !== null && 'dsn' in header && typeof header.dsn === 'string' ? dsnTarget(header.dsn) : null
        if (given === null || given.host !== target.host || given.project !== target.project) return send(res, 403, 'text/plain; charset=utf-8', 'The envelope names another DSN')
        let status: number
        try {
          status = await (page.forwardEnvelope ?? defaultForward)(`https://${target.host}/api/${target.project}/envelope/`, body)
        } catch {
          return send(res, 502, 'text/plain; charset=utf-8', 'Sentry did not answer')
        }
        return send(res, status, 'text/plain; charset=utf-8', '')
      }
      if (!read) return next()
      // Icons, the manifest and the preview image hold no data, and a browser reads the manifest without cookies, so no session is checked.
      const brand = brandFile(path)
      if (brand !== undefined) return send(res, 200, brand.type, req.method === 'HEAD' ? '' : brand.body, { 'Cache-Control': 'public, max-age=86400' })
      if (page.docs !== undefined) {
        // #3309: the docs hold no data, so no session is checked; the response carries no build id.
        const docsAnswer = await docsResponse(page.docs, path, page.origin ?? null)
        if (docsAnswer !== undefined) return send(res, docsAnswer.status, 'text/html; charset=utf-8', req.method === 'HEAD' ? '' : docsAnswer.html, { 'Cache-Control': 'no-cache' })
      }
      if (path === '/account/passkey') {
        // #3370: the Passkeys card on Settings and Setup reads the registered count here; registration stays on the two POST routes above.
        if (!hasToken(req.headers.authorization, token) && !(await sessions.valid(req.headers.cookie))) return send(res, 401, 'text/plain; charset=utf-8', 'Sign in or send the hub token first')
        return send(res, 200, 'application/json', JSON.stringify({ count: await credentials.passkeyCount(), configured: credentials.origin !== undefined }), { 'Cache-Control': 'no-store' })
      }
      if (path === '/account') {
        if (!(await sessions.valid(req.headers.cookie))) return send(res, 401, 'text/html; charset=utf-8', loginHtml({ failed: false, passkey: passkeyHere(req), origin: page.origin }), { 'Cache-Control': 'no-store' })
        return send(res, 200, 'text/html; charset=utf-8', accountHtml({ passkey: passkeyHere(req), passkeyCount: await credentials.passkeyCount(), passwordSet: await credentials.hasPassword(), origin: page.origin }), { 'Cache-Control': 'no-store' })
      }
      if (SHELL_PATHS.has(path)) {
        if (!(await sessions.valid(req.headers.cookie))) return send(res, 401, 'text/html; charset=utf-8', loginHtml({ failed: false, passkey: passkeyHere(req), origin: page.origin }), { 'Cache-Control': 'no-store' })
        // As the bridge's shell: the Mac's appearance only for a visit that reached the hub by a loopback name (T3's preview pane on this Mac); a tailnet visit's own device knows its scheme.
        const appearance = isLoopbackHost(req.headers.host) ? await readFact(() => page.facts?.hostAppearance(), null) : null
        const synced = (await readFact(() => page.facts?.syncedThemeCss(), '')) !== ''
        return send(res, 200, 'text/html; charset=utf-8', pageHtml(null, appearance, page.buildId, undefined, null, synced, 'same-origin', page.sentryDsn ?? null, page.origin ?? null), { 'Cache-Control': 'no-store' })
      }
      if (path === '/page.js') return send(res, 200, 'text/javascript; charset=utf-8', await page.script(), { 'Cache-Control': 'no-cache' })
      if (path === '/page.css') return send(res, 200, 'text/css; charset=utf-8', await page.style(), { 'Cache-Control': 'no-cache' })
      if (path === '/layout.css') return send(res, 200, 'text/css; charset=utf-8', layoutCss())
      if (path === '/theme.css') return send(res, 200, 'text/css; charset=utf-8', [themeCss(), await readFact(() => page.facts?.syncedThemeCss(), '')].filter((part) => part !== '').join('\n'))
      if (path === '/api/build') return send(res, 200, 'application/json', JSON.stringify({ build: page.buildId }), { 'Cache-Control': 'no-store' })
      return next()
    } catch (error) {
      next(error)
    }
  }
}
