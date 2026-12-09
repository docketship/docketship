// LIVE-7 (#138): a hosted relay that fans one shared GitHub App's webhooks out to every signed-in bridge.
// The Worker routes to one SQLite-backed Durable Object, `Relay`, which keeps a delivery log, the bridge
// sessions and the hibernating WebSockets. The design contract is reqts/live-7-relay.md.

import { DurableObject } from 'cloudflare:workers'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { deliveryFrame, type Delivery, type LoggedDelivery, type Sender } from './frame.js'
import { checkToken, listRepos, type GithubResult } from './github.js'
import {
  ADD_ISSUE_COLUMN,
  ADD_PR_COLUMN,
  ADD_UPDATED_AT_COLUMN,
  HAS_ISSUE_COLUMN,
  HAS_PR_COLUMN,
  HAS_STATE_COLUMN,
  HAS_UPDATED_AT_COLUMN,
  ADD_STATE_COLUMN,
  ADD_SENDER_COLUMN,
  HAS_SENDER_COLUMN,
  CLAIM_UNCOVERED,
  HEALTH_PROBE,
  PRUNE_DELIVERIES,
  PRUNE_UNCOVERED,
  PRUNE_SESSIONS,
  SCHEMA,
  SELECT_DELIVERIES_AFTER,
} from './schema.js'
import { sha256Hex, verifySignature } from './signature.js'
import { webhookState } from '../../src/github-mirror/webhook.js'

export interface Env {
  RELAY: DurableObjectNamespace<Relay>
  WEBHOOK_SECRET: string
  GITHUB_CLIENT_ID: string
  GITHUB_CLIENT_SECRET: string
  /** Milliseconds between repo-set alarms; unset means one hour. Tests set it low. */
  RESYNC_INTERVAL_MS?: string
}

// #5124: the version `GET /health` reports. scripts/check-relay-config.ts reads this line (a text match, because the
// file imports `cloudflare:workers` and does not load in Node), so keep one `const RELAY_VERSION = '<x>'` line. A deploy
// that changes a route or the `/health` body bumps it.
const RELAY_VERSION = '1.0.0'
const RELAY_NAME = 'docketship-relay'

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const RESYNC_MS = 60 * 60 * 1000
// #1345: one coverage line per repo per hour, so a busy App's untracked repos cannot flood Workers Logs.
const UNCOVERED_LOG_MS = 60 * 60 * 1000
// #1593: every bridge signed in as one user (Mini, Studio, a worktree bridge) shares these slots, and each renew
// takes one. The cap bounds the table; it sits far above the bridges one user runs, so a renew prunes the renewing
// bridge's own older sessions before another bridge's live one.
const SESSIONS_PER_USER = 25
const CLOSE_REAUTH = 4401
const CLOSE_RESYNC = 4000
const MIRROR_EVENTS = new Set(['issues', 'issue_comment', 'sub_issues', 'issue_dependencies', 'pull_request'])
const REPO_SET_EVENTS = new Set(['installation', 'installation_repositories'])

// LIVE-7 (#138): a bridge older than this one may send `refreshToken`; the relay ignores it and stores none, because the
// bridge holds the only copy of that single-use token.
const SessionBody = z.object({ githubToken: z.string().min(1), refreshToken: z.string().min(1).optional() })
// A malformed number must not drop the delivery, so it reads as absent.
const PrNumber = z.number().int().positive().optional().catch(undefined)
// A comment on a pull request carries the PR under `issue` with a `pull_request` key; that names no issue.
const IssueRef = z
  .object({ number: PrNumber, updated_at: z.string().optional().catch(undefined), pull_request: z.unknown().optional() })
  .optional()
  .catch(undefined)
const WebhookBody = z.object({
  repository: z.object({ full_name: z.string().min(1) }),
  number: PrNumber,
  pull_request: z.object({ number: PrNumber }).optional().catch(undefined),
  issue: IssueRef,
  // STL-11: a check run lists the PRs its commit belongs to; a malformed list reads as absent, and a malformed number is dropped.
  check_run: z.object({ pull_requests: z.array(z.object({ number: PrNumber })).optional().catch(undefined) }).optional().catch(undefined),
})
const Attachment = z.object({ repos: z.array(z.string()) })

interface SessionRow extends Record<string, SqlStorageValue> {
  token_hash: string
  github_token: string
  refresh_token: string | null
}

interface DeliveryRow extends LoggedDelivery, Record<string, SqlStorageValue> {
  seq: number
}

/** STL-10b: the payload's `sender` login and type; undefined when it has no string login; a missing type reads `unknown`. */
function senderOf(payload: unknown): Sender | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const sender = (payload as { sender?: unknown }).sender
  if (typeof sender !== 'object' || sender === null) return undefined
  const { login, type } = sender as { login?: unknown; type?: unknown }
  return typeof login === 'string' && login !== '' ? { login, type: typeof type === 'string' ? type : 'unknown' } : undefined
}

export class Relay extends DurableObject<Env> {
  private readonly app = new Hono()
    .post('/github/webhook', (c) => this.receiveWebhook(c))
    .post('/session', (c) => this.createSession(c))
    .get('/bridge', (c) => this.openBridge(c))
    .get('/health', (c) => this.health(c))

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    for (const statement of SCHEMA) ctx.storage.sql.exec(statement)
    if (ctx.storage.sql.exec(HAS_PR_COLUMN).toArray().length === 0) ctx.storage.sql.exec(ADD_PR_COLUMN)
    if (ctx.storage.sql.exec(HAS_ISSUE_COLUMN).toArray().length === 0) ctx.storage.sql.exec(ADD_ISSUE_COLUMN)
    if (ctx.storage.sql.exec(HAS_UPDATED_AT_COLUMN).toArray().length === 0) ctx.storage.sql.exec(ADD_UPDATED_AT_COLUMN)
    if (ctx.storage.sql.exec(HAS_STATE_COLUMN).toArray().length === 0) ctx.storage.sql.exec(ADD_STATE_COLUMN)
    if (ctx.storage.sql.exec(HAS_SENDER_COLUMN).toArray().length === 0) ctx.storage.sql.exec(ADD_SENDER_COLUMN)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  override fetch(request: Request): Response | Promise<Response> {
    return this.app.fetch(request)
  }

  /** Completes the close handshake; without it a bridge that closes first never sees its own close event. */
  override webSocketClose(socket: WebSocket): void {
    socket.close(1000, 'closing')
  }

  /** #5124: one trivial statement proves the Durable Object class and its sqlite storage answer. The failure text stays in Workers Logs only. */
  private health(c: Context): Response {
    try {
      this.ctx.storage.sql.exec(HEALTH_PROBE).toArray()
      return healthResponse(c, 'ok')
    } catch (error) {
      console.error(`health probe failed: ${String(error)}`)
      return healthResponse(c, 'error')
    }
  }

  /** The Worker has verified X-Hub-Signature-256 before this runs, so the body here is GitHub's. */
  private async receiveWebhook(c: Context): Promise<Response> {
    if (REPO_SET_EVENTS.has(c.req.header('x-github-event') ?? '')) {
      this.closeAll(CLOSE_RESYNC, 'the repo set may have changed')
      return c.body(null, 202)
    }
    const raw = parseJson(await c.req.arrayBuffer())
    const payload = WebhookBody.safeParse(raw)
    if (!payload.success) {
      console.warn(`webhook ${c.req.header('x-github-delivery') ?? '?'} (${c.req.header('x-github-event') ?? '?'}) dropped: the body has no repository.full_name`)
      return c.body(null, 202)
    }
    const id = c.req.header('x-github-delivery')
    if (id === undefined) return c.json({ error: 'missing X-GitHub-Delivery' }, 400)
    const event = c.req.header('x-github-event') ?? ''
    // #1124: capture the state the event carries, so a bridge updates its mirror without a `gh` read.
    const state = webhookState(event, raw)
    // A payload the mirror applies without a read but whose shape `webhookState` rejects reaches the bridge as a bare delivery; log it, because the bridge cannot name what it lost.
    if (state === null && MIRROR_EVENTS.has(event)) console.warn(`delivery ${id} (${event}) for ${payload.data.repository.full_name} carries no state patch: its payload lacks the keys the mirror reads`)
    // Only a `pull_request` event's own `number` is a PR number; on `issues` it would be an issue number.
    // STL-11: a check run names every PR of its commit; `pr` is set when it names one, and the state patch carries the whole list when it names several.
    const checkRunPrs = event === 'check_run' ? (payload.data.check_run?.pull_requests ?? []).flatMap((ref) => (ref.number === undefined ? [] : [ref.number])) : []
    const pr = (event === 'pull_request' ? payload.data.number : undefined) ?? payload.data.pull_request?.number ?? (checkRunPrs.length === 1 ? checkRunPrs[0] : undefined)
    // The issue object of a pull request's comment names the PR, so it names no issue.
    const issueRef = payload.data.issue?.pull_request === undefined ? payload.data.issue : undefined
    const sender = senderOf(raw)
    const delivery: Delivery = {
      id,
      repo: payload.data.repository.full_name,
      event,
      ...(pr === undefined ? {} : { pr }),
      ...(issueRef === undefined ? {} : { issue: issueRef.number }),
      ...(issueRef?.updated_at === undefined ? {} : { updatedAt: issueRef.updated_at }),
      ...(state === null ? {} : { state }),
      ...(sender === undefined ? {} : { sender }),
    }
    if (this.append(delivery)) {
      const { connected, covered } = this.fanOut(delivery)
      // With no bridge connected, the delivery waits in the log for a reconnecting bridge; nothing is lost yet.
      if (connected > 0 && covered === 0) this.logUncovered(delivery)
    }
    return c.body(null, 202)
  }

  private async createSession(c: Context): Promise<Response> {
    const body = SessionBody.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'githubToken is required' }, 400)
    const user = await checkToken(
      { clientId: this.env.GITHUB_CLIENT_ID, clientSecret: this.env.GITHUB_CLIENT_SECRET },
      body.data.githubToken,
    )
    if (user.kind === 'unauthorized') return c.json({ error: 'GitHub does not know this token for this App' }, 401)
    if (user.kind === 'failed') {
      console.error(`POST /session: ${user.detail}`)
      return c.json({ error: 'GitHub is unavailable' }, 502)
    }
    const session = randomToken()
    this.ctx.storage.sql.exec(
      'INSERT INTO sessions (token_hash, user_id, login, github_token, refresh_token, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      await sha256Hex(session),
      user.value.id,
      user.value.login,
      body.data.githubToken,
      // LIVE-7 (#138): never stored; the bridge keeps the only copy of the single-use refresh token.
      null,
      Date.now(),
    )
    this.ctx.storage.sql.exec(PRUNE_SESSIONS, user.value.id, user.value.id, SESSIONS_PER_USER)
    return c.json({ session, login: user.value.login }, 201)
  }

  private async openBridge(c: Context): Promise<Response> {
    const bearer = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const row = bearer === undefined ? undefined : this.findSession(await sha256Hex(bearer))
    if (row === undefined) return c.json({ error: 'unauthorized' }, 401)
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.text('expected a websocket upgrade', 426)

    const repos = await this.visibleRepos(row)
    if (repos.kind === 'failed') {
      console.error(`GET /bridge: ${repos.detail}`)
      return c.json({ error: 'GitHub is unavailable' }, 502)
    }

    const [client, server] = Object.values(new WebSocketPair())
    if (client === undefined || server === undefined) return c.json({ error: 'no websocket pair' }, 500)
    if (repos.kind === 'unauthorized') {
      // A plain accept: a hibernatable socket closed by the object reaches the client only after about 10 seconds.
      server.accept()
      server.close(CLOSE_REAUTH, 'GitHub rejected the stored token; run relay-login again')
      return new Response(null, { status: 101, webSocket: client })
    }

    await this.ensureAlarm()
    this.ctx.acceptWebSocket(server)
    const visible = new Set(repos.value)
    const after = c.req.query('after')
    const afterSeq = after === undefined ? undefined : this.seqOf(after)
    server.serializeAttachment({ repos: repos.value })
    sendFrame(server, JSON.stringify({ type: 'ready', repos: repos.value, resumed: afterSeq !== undefined, head: this.newestId() }))
    if (afterSeq !== undefined) {
      for (const delivery of this.logAfter(afterSeq)) if (visible.has(delivery.repo)) sendFrame(server, deliveryFrame(delivery))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  /** Closes every socket at the next hour so each bridge reconnects and the relay lists its repos again. */
  override alarm(): void {
    this.closeAll(CLOSE_RESYNC, 'the repo set may have changed')
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) !== null) return
    const interval = Number(this.env.RESYNC_INTERVAL_MS)
    await this.ctx.storage.setAlarm(Date.now() + (Number.isFinite(interval) && interval > 0 ? interval : RESYNC_MS))
  }

  private closeAll(code: number, reason: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.close(code, reason)
      } catch (error) {
        console.error(`close ${code} failed: ${String(error)}`)
      }
    }
  }

  /**
   * The repos the session's user may see. LIVE-7 (#138): the relay never refreshes the session's token. A GitHub refresh
   * token is single-use, and the bridge keeps the only copy (`github-user-token.json`), so a refresh here would rotate
   * it and cut the bridge's own reads off. A 401 answers `unauthorized`, the socket closes 4401, and the bridge
   * refreshes its token and trades it for a new session.
   */
  private async visibleRepos(session: SessionRow): Promise<GithubResult<string[]>> {
    return listRepos(session.github_token)
  }

  private findSession(tokenHash: string): SessionRow | undefined {
    return this.ctx.storage.sql
      .exec<SessionRow>('SELECT token_hash, github_token, refresh_token FROM sessions WHERE token_hash = ?', tokenHash)
      .toArray()[0]
  }

  private seqOf(deliveryId: string): number | undefined {
    return this.ctx.storage.sql.exec<{ seq: number }>('SELECT seq FROM deliveries WHERE id = ?', deliveryId).toArray()[0]?.seq
  }

  private logAfter(seq: number): DeliveryRow[] {
    return this.ctx.storage.sql
      .exec<DeliveryRow>(SELECT_DELIVERIES_AFTER, seq)
      .toArray()
  }

  /** Logs the delivery once per id and drops rows older than the retention window; false when the id is already logged. */
  private append(delivery: Delivery): boolean {
    if (this.seqOf(delivery.id) !== undefined) return false
    const now = Date.now()
    const sql = this.ctx.storage.sql
    sql.exec(
      'INSERT INTO deliveries (id, repo, event, received_at, pr, issue, updated_at, state, sender) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      delivery.id,
      delivery.repo,
      delivery.event,
      now,
      delivery.pr ?? null,
      delivery.issue ?? null,
      delivery.updatedAt ?? null,
      delivery.state === undefined ? null : JSON.stringify(delivery.state),
      delivery.sender === undefined ? null : JSON.stringify(delivery.sender),
    )
    sql.exec(PRUNE_DELIVERIES, now - RETENTION_MS)
    return true
  }

  /** Sends the frame to every socket whose repos include the delivery's repo; counts the sockets it met and the ones it sent to. */
  private fanOut(delivery: Delivery): { connected: number; covered: number } {
    const frame = deliveryFrame(delivery)
    let connected = 0
    let covered = 0
    for (const socket of this.ctx.getWebSockets()) {
      connected += 1
      const attachment = Attachment.safeParse(socket.deserializeAttachment())
      if (attachment.success && attachment.data.repos.includes(delivery.repo)) {
        covered += 1
        sendFrame(socket, frame)
      }
    }
    return { connected, covered }
  }

  /**
   * #1345: a repo that moved to an org the App is not installed on drops out of every user's `/user/installations`, so
   * `fanOut` skips every socket while the webhook still answers 202. This line tells a reader the relay is alive and
   * the repo is the gap. It logs once per repo per hour.
   */
  private logUncovered(delivery: Delivery): void {
    const now = Date.now()
    const sql = this.ctx.storage.sql
    sql.exec(PRUNE_UNCOVERED, now - UNCOVERED_LOG_MS)
    if (sql.exec(CLAIM_UNCOVERED, delivery.repo, now).rowsWritten === 0) return
    console.warn(
      `no bridge covers ${delivery.repo}: delivery ${delivery.id} (${delivery.event}) reached no connected bridge; the App may not be installed on the repo's org`,
    )
  }

  private newestId(): string | null {
    return this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM deliveries ORDER BY seq DESC LIMIT 1').toArray()[0]?.id ?? null
  }
}

/** One dead socket must not stop the frames to the others, nor fail the webhook. */
function sendFrame(socket: WebSocket, frame: string): void {
  try {
    socket.send(frame)
  } catch (error) {
    console.error(`send failed: ${String(error)}`)
  }
}

/** #5124: the whole `/health` body. It carries no repo, login, user id, session count or address, and no error text. */
function healthResponse(c: Context, storage: 'ok' | 'error'): Response {
  const body = { ok: storage === 'ok', name: RELAY_NAME, version: RELAY_VERSION, now: new Date().toISOString(), storage }
  return c.json(body, storage === 'ok' ? 200 : 503, { 'cache-control': 'no-store' })
}

function parseJson(body: ArrayBuffer): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body))
  } catch {
    return null
  }
}

function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

const worker = new Hono<{ Bindings: Env }>()
const toRelay = (c: Context<{ Bindings: Env }>) => c.env.RELAY.getByName('app').fetch(c.req.raw)
// The signature is checked here so a forged delivery never wakes the Durable Object; the verified body goes on.
worker.post('/github/webhook', async (c) => {
  const body = await c.req.arrayBuffer()
  if (!(await verifySignature(c.env.WEBHOOK_SECRET, body, c.req.header('x-hub-signature-256')))) {
    return c.json({ error: 'bad signature' }, 401)
  }
  return c.env.RELAY.getByName('app').fetch(c.req.url, { method: 'POST', headers: c.req.raw.headers, body })
})
worker.post('/session', toRelay)
// #5124: an uptime checker holds no secret, so this route has no auth. It wakes the `health` object, never the `app` one.
worker.get('/health', async (c) => {
  try {
    return await c.env.RELAY.getByName('health').fetch(c.req.raw)
  } catch (error) {
    console.error(`health route failed: ${String(error)}`)
    return healthResponse(c, 'error')
  }
})
worker.get('/bridge', toRelay)

export default worker
